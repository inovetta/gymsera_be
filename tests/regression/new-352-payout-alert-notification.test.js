/**
 * NEW-352 (SEC-13): the "payout account changed" alert keeps its metadata and pushes once, with a title and body.
 * It passed the metadata as `data` (not read by createNotification) and then called
 * push.service#sendToUser(userId, title, body, data); the function takes (userId, { title, body, data }), so the
 * owner got a second, empty push.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { personaManager } = require('../harness/personas');
const { Notification, Tenant } = require('../../src/models/platform');
const pushService = require('../../src/services/push.service');
const notificationsService = require('../../src/services/notifications.service');
const payoutAccounts = require('../../src/services/payout-account.service');

let organizationId;
let ownerUserId;
beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  organizationId = personaManager.context.tenant1.id;
  ({ ownerUserId } = await Tenant.findByPk(organizationId));
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => { await teardownTestDatabases(); });

const details = { bankName: 'Test Bank', accountTitle: 'Test Account', accountNumber: '0000000000' };
const settle = () => new Promise((r) => setTimeout(r, 200));

test('one push to the owner, with title, body and the metadata; the row keeps the metadata', async () => {
  const push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
  await payoutAccounts.saveTenantDefault(organizationId, details);
  await settle();

  const metadata = { event: 'payout_details_changed', organizationId };
  const row = await Notification.findOne({ where: { userId: ownerUserId, type: 'SECURITY_ALERT' } });
  expect(row.role).toBe('host');
  expect(row.metadataJson).toEqual(metadata);
  const listed = await notificationsService.listNotifications(ownerUserId, 'GYM_HOST');
  expect(listed.notifications.map((n) => n.id)).toContain(row.id);

  const calls = push.mock.calls.filter(([userId]) => userId === ownerUserId);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toHaveLength(2);
  expect(calls[0][1]).toMatchObject({
    title: 'Security Alert: Payout Account Changed',
    body: expect.stringContaining('payout details'),
    data: { type: 'SECURITY_ALERT', ...metadata },
  });
});

test('when the notification row cannot be written, the owner is still pushed', async () => {
  const push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
  jest.spyOn(notificationsService, 'createNotification').mockRejectedValue(new Error('notifications down'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(payoutAccounts.saveTenantDefault(organizationId, details)).resolves.toBeTruthy();

  expect(push).toHaveBeenCalledTimes(1);
  expect(push).toHaveBeenCalledWith(ownerUserId, {
    title: 'Security Alert: Payout Account Changed',
    body: expect.stringContaining('payout details'),
    data: { type: 'SECURITY_ALERT', event: 'payout_details_changed', organizationId },
  });
});
