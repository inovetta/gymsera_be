/**
 * NEW-319 (owner 2026-11-30): when an admin approves or rejects a BUSINESS or one of its DOCUMENTS, the host gets a
 * push notification, an in-app notification and a realtime event, as for "Organization Approved"
 * (notifications.service#createNotification: Notification row, socket `new_notification` + `notification` to
 * `user:<id>`, push.service#sendToUser), and a rejection carries the reason.
 *
 * Before: a document decision sent nothing (business-kyc.service#reviewDocument); a business rejection used the old
 * type `listing_rejected` with `listingId` and deep link `/host/branches` (contract A2 H1 says `business_rejected`).
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { firstBranchInput } = require('../harness/first-branch-input');
const { GymListing, Notification, TenantSubscription } = require('../../src/models/platform');
const socketGateway = require('../../src/socket');
const pushService = require('../../src/services/push.service');

let hostUserId;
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
const upload = (businessId, type) => asPersona('owner').post(`/host/businesses/${businessId}/kyc-documents`)
  .field('type', type).attach('documents', pdf(), { filename: 'doc.pdf', contentType: 'application/pdf' });

const addBusiness = async (name) => {
  await GymListing.update({ status: 'REJECTED' }, { where: { organizationId: personaManager.context.tenant1.id, status: 'PENDING' } });
  const res = await asPersona('owner').post('/host/businesses').send({ businessName: name, firstBranch: await firstBranchInput({ branchName: `${name} Site` }) });
  expect(res.status).toBe(201);
  const listing = await GymListing.findByPk(res.body.data.business.id);
  hostUserId = listing.hostId || personaManager.context.tenant1.ownerUserId;
  return listing.id;
};

const waitFor = async (check) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting for the notification');
};

/** The three channels of one notification of `type` to the host. */
const expectDelivered = async (type, metadata) => {
  await waitFor(async () => push.mock.calls.some(([, p]) => p.data.type === type));
  const row = await Notification.findOne({ where: { userId: hostUserId, type }, order: [['createdAt', 'DESC']] });
  expect(row).not.toBeNull();
  expect(row.role).toBe('host');
  expect(row.metadataJson).toMatchObject(metadata);

  const live = emit.mock.calls.filter(([userId, event, payload]) => userId === hostUserId && event === 'new_notification' && payload.type === type);
  expect(live).toHaveLength(1);
  expect(live[0][2]).toMatchObject({ notificationId: String(row.id), event: 'business_updated', metadataJson: expect.objectContaining(metadata) });

  const sent = push.mock.calls.filter(([userId, p]) => userId === hostUserId && p.data.type === type);
  expect(sent).toHaveLength(1);
  expect(sent[0][1].data).toMatchObject({ notificationId: String(row.id), event: 'business_updated', ...metadata });
  return row;
};

test('approve a document: business_document_approved to the host on all three channels', async () => {
  const id = await addBusiness('Doc Approve');
  const docId = (await upload(id, 'PROOF_OF_PREMISES')).body.data.documents[0].id;
  const res = await asPersona('platformAdmin').post(`/admin/businesses/${id}/documents/${docId}/approve`).send({});
  expect(res.status).toBe(200);
  const row = await expectDelivered('business_document_approved', {
    businessId: id, documentId: docId, documentType: 'PROOF_OF_PREMISES', status: 'APPROVED',
  });
  expect(row.deepLink).toBe(`/host/businesses/${id}/documents`);
  expect(row.metadataJson.reason).toBeUndefined();
});

test('reject a document: business_document_rejected with the reason', async () => {
  const id = await addBusiness('Doc Reject');
  const docId = (await upload(id, 'BUSINESS_REGISTRATION')).body.data.documents[0].id;
  const res = await asPersona('platformAdmin').post(`/admin/businesses/${id}/documents/${docId}/reject`).send({ reason: 'The page is blurry' });
  expect(res.status).toBe(200);
  const row = await expectDelivered('business_document_rejected', {
    businessId: id, documentId: docId, documentType: 'BUSINESS_REGISTRATION', status: 'REJECTED', reason: 'The page is blurry',
  });
  expect(row.message).toContain('The page is blurry');
});

test('approve a business: business_approved to the host on all three channels', async () => {
  const id = await addBusiness('Biz Approve');
  expect((await upload(id, 'PROOF_OF_PREMISES')).status).toBe(201);
  push.mockClear();
  emit.mockClear();
  const res = await asPersona('platformAdmin').post(`/admin/businesses/${id}/approve`).send({});
  expect(res.status).toBe(200);
  const row = await expectDelivered('business_approved', { businessId: id, status: 'ACTIVE' });
  expect(row.deepLink).toBe(`/host/businesses/${id}`);
});

test('reject a business: business_rejected (contract type) with the reason and business keys', async () => {
  const id = await addBusiness('Biz Reject');
  const res = await asPersona('platformAdmin').post(`/admin/businesses/${id}/reject`).send({ reason: 'Not a gym' });
  expect(res.status).toBe(200);
  const row = await expectDelivered('business_rejected', { businessId: id, status: 'REJECTED', reason: 'Not a gym' });
  expect(row.message).toContain('Not a gym');
  expect(row.deepLink).toBe(`/host/businesses/${id}`);
  expect(row.metadataJson.listingId).toBeUndefined();
  expect(await Notification.count({ where: { type: 'listing_rejected' } })).toBe(0);
});
