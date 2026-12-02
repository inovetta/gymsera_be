/**
 * NEW-351: the `team_invite` notification keeps its metadata. notifyInvitee passed it as `data`, which
 * createNotification does not read, so the row, the socket event and the push all arrived without ids.
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { Notification } = require('../../src/models/platform');
const pushService = require('../../src/services/push.service');
const notificationsService = require('../../src/services/notifications.service');

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('a team invite carries assignmentId, organizationId and roleKey on the row and the push', async () => {
  const push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
  const { tenant1, branch1 } = personaManager.context;
  const res = await asPersona('owner').post('/team/invites', { email: 'new351@example.test', fullName: 'Invitee', roleKey: 'DESK', branchIds: [branch1.id] });
  expect(res.status).toBe(201);

  const row = await Notification.findOne({ where: { type: 'team_invite' }, order: [['createdAt', 'DESC']] });
  expect(row.role).toBe('host');
  const metadata = { assignmentId: expect.anything(), organizationId: tenant1.id, roleKey: 'DESK' };
  expect(row.metadataJson).toEqual(metadata);
  const sent = push.mock.calls.filter(([userId, p]) => userId === row.userId && p.data.type === 'team_invite');
  expect(sent).toHaveLength(1);
  expect(sent[0][1].data).toMatchObject(metadata);
  const listed = await notificationsService.listNotifications(row.userId, 'MEMBER');
  expect(listed.notifications.map((n) => n.id)).toContain(row.id);
});
