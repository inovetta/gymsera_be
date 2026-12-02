/**
 * NEW-350: POST and DELETE /admin/businesses/:businessId/verify tell the host on the same three channels as
 * `business_approved` (notification row, socket `new_notification`, push), as `business_verified` /
 * `business_unverified`. Only a change of the badge notifies, and a failure to notify never undoes the decision.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { firstBranchInput } = require('../harness/first-branch-input');
const { GymListing, Notification, TenantSubscription } = require('../../src/models/platform');
const socketGateway = require('../../src/socket');
const pushService = require('../../src/services/push.service');
const notificationsService = require('../../src/services/notifications.service');

let emit;
let push;
beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  await TenantSubscription.update({ branchCount: 20 }, { where: { organizationId: personaManager.context.tenant1.id } });
});
beforeEach(() => {
  emit = jest.spyOn(socketGateway, 'emitToUser').mockImplementation(() => {});
  push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const pdf = () => Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');

/** A business with an uploaded registration document, ready to verify. */
const addBusiness = async (name) => {
  await GymListing.update({ status: 'REJECTED' }, { where: { organizationId: personaManager.context.tenant1.id, status: 'PENDING' } });
  const res = await asPersona('owner').post('/host/businesses').send({ businessName: name, firstBranch: await firstBranchInput({ branchName: `${name} Site` }) });
  expect(res.status).toBe(201);
  const id = res.body.data.business.id;
  const up = await asPersona('owner').post(`/host/businesses/${id}/kyc-documents`)
    .field('type', 'BUSINESS_REGISTRATION').attach('documents', pdf(), { filename: 'doc.pdf', contentType: 'application/pdf' });
  expect(up.status).toBe(201);
  return GymListing.findByPk(id);
};

const verify = (id) => asPersona('platformAdmin').post(`/admin/businesses/${id}/verify`).send({});
const unverify = (id) => asPersona('platformAdmin').delete(`/admin/businesses/${id}/verify`).send({});
const hostOf = (listing) => listing.hostId || personaManager.context.tenant1.ownerUserId;
const rowsOf = (listing, type) => Notification.findAll({ where: { userId: hostOf(listing), type } })
  .then((rows) => rows.filter((r) => r.metadataJson?.businessId === listing.id));

const waitFor = async (check) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for the notification');
};

const expectDelivered = async (listing, type) => {
  const metadata = { event: 'business_updated', organizationId: listing.organizationId, businessId: listing.id, status: listing.status };
  await waitFor(async () => (await rowsOf(listing, type)).length > 0);
  const rows = await rowsOf(listing, type);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  expect(row.role).toBe('host');
  expect(row.priority).toBe('high');
  expect(row.deepLink).toBe(`/host/businesses/${listing.id}`);
  expect(row.message).toContain(listing.name);
  expect(row.metadataJson).toEqual(metadata);

  const live = emit.mock.calls.filter(([u, event, p]) => u === hostOf(listing) && event === 'new_notification' && p.type === type);
  expect(live).toHaveLength(1);
  expect(live[0][2]).toMatchObject({ notificationId: String(row.id), event: 'business_updated', metadataJson: metadata });

  await waitFor(async () => push.mock.calls.some(([, p]) => p.data.type === type));
  const sent = push.mock.calls.filter(([u, p]) => u === hostOf(listing) && p.data.type === type);
  expect(sent).toHaveLength(1);
  expect(sent[0][1].data).toMatchObject({ notificationId: String(row.id), ...metadata });
};

test('verify then revoke: one business_verified and one business_unverified on all three channels', async () => {
  const listing = await addBusiness('Badge Gym');

  expect((await verify(listing.id)).status).toBe(200);
  await expectDelivered(listing, 'business_verified');

  // A repeated verify changes nothing and says nothing.
  expect((await verify(listing.id)).status).toBe(200);
  expect(await rowsOf(listing, 'business_verified')).toHaveLength(1);

  expect((await unverify(listing.id)).status).toBe(200);
  await expectDelivered(listing, 'business_unverified');

  // Revoking a business that has no badge says nothing.
  expect((await unverify(listing.id)).status).toBe(200);
  expect(await rowsOf(listing, 'business_unverified')).toHaveLength(1);
});

test('a refused verify (no registration document) notifies nobody', async () => {
  const listing = await addBusiness('No Registration');
  await listing.update({ kycDocumentsJson: [] });
  const res = await verify(listing.id);
  expect(res.status).toBe(422);
  expect(await rowsOf(listing, 'business_verified')).toHaveLength(0);
});

test('a notification failure never undoes verify or revoke', async () => {
  const listing = await addBusiness('Notify Down');
  const failing = jest.spyOn(notificationsService, 'createNotification').mockRejectedValue(new Error('notifications down'));
  const logged = jest.spyOn(console, 'error').mockImplementation(() => {});

  expect((await verify(listing.id)).status).toBe(200);
  expect(failing).toHaveBeenCalledWith(expect.objectContaining({ type: 'business_verified' }));
  expect((await GymListing.findByPk(listing.id)).verifiedAt).not.toBeNull();

  expect((await unverify(listing.id)).status).toBe(200);
  expect(failing).toHaveBeenCalledWith(expect.objectContaining({ type: 'business_unverified' }));
  expect((await GymListing.findByPk(listing.id)).verifiedAt).toBeNull();
  expect(logged).toHaveBeenCalled();
});
