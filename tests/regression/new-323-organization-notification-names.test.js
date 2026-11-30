/**
 * NEW-323 (found with NEW-319, 2026-11-30): organization notifications still used the names from before contract v2
 * (A2 H1, A3 J1): `tenant_rejected` / `tenant_suspended` / `tenant_reactivated` with `event: tenant_status_updated`,
 * and `tenant_submitted_review` to admins. The app listens for `organization_status_updated`
 * (gyms_era notification_service.dart), so a rejected or suspended host's screens did not refresh, and the
 * rejection reason was only in the message text.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { signToken } = require('../../src/utils/jwt.utils');
const { Notification } = require('../../src/models/platform');
const { Op } = require('sequelize');
const pushService = require('../../src/services/push.service');

let push;
beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
});
beforeEach(() => { push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 }); });
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const waitFor = async (check) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
};

test('finalize tells admins organization_submitted_review; rejection tells the host organization_rejected with the reason', async () => {
  const user = await factories.createUser({ email: 'n323@new323.test', role: 'GYM_HOST', isHost: true });
  const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'GYM_HOST', isVerified: true });
  const tenant = await factories.createTenant({
    ownerUserId: user.id, status: 'DRAFT', connectionStringEncrypted: 'PENDING_PROVISIONING',
    firstBranchDraft: { branchName: 'Main', packages: [{ name: 'Monthly', price: 100, isPublic: true }] },
  });
  const fin = await asPersona('anonymous', { Authorization: `Bearer ${token}` }).post(`/organizations/${tenant.id}/finalize`).send({ paymentMethod: 'PAY_LATER' });
  expect(fin.status).toBe(200);
  const toAdmin = await Notification.findOne({ where: { type: 'organization_submitted_review' }, order: [['createdAt', 'DESC']] });
  expect(toAdmin).not.toBeNull();
  expect(toAdmin.metadataJson).toMatchObject({ event: 'organization_status_updated', organizationId: tenant.id, status: 'PENDING_REVIEW' });

  const res = await asPersona('platformAdmin').post(`/admin/organizations/${tenant.id}/reject`).send({ reason: 'Owner ID is unreadable' });
  expect(res.status).toBe(200);
  await waitFor(async () => (await Notification.count({ where: { userId: user.id, type: 'organization_rejected' } })) === 1);
  const row = await Notification.findOne({ where: { userId: user.id, type: 'organization_rejected' } });
  expect(row.metadataJson).toEqual({ event: 'organization_status_updated', organizationId: tenant.id, status: 'REJECTED', reason: 'Owner ID is unreadable' });
  await waitFor(() => push.mock.calls.some(([id, p]) => id === user.id && p.data.type === 'organization_rejected'));
  expect(push.mock.calls.find(([id]) => id === user.id)[1].data).toMatchObject({ event: 'organization_status_updated', reason: 'Owner ID is unreadable' });

  expect(await Notification.count({ where: { type: { [Op.like]: 'tenant\\_%' } } })).toBe(0);
});
