/**
 * NEW-345: staff also read the `role: 'staff'` notifications addressed to them ("Request Approved" / "Request
 * Rejected", payment.service), in the list, the unread count, mark-read and mark-all-read.
 *
 * Before: an invited team member (account role MEMBER) never saw them; NEW-339 added `host` only.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { installMailFake } = require('../harness/mail-fake');
const { signToken } = require('../../src/utils/jwt.utils');
const { Notification, User } = require('../../src/models/platform');

let app; let ctx;
let seq = 0;

beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  ctx = personaManager.context;
  app = await startTestServer();
});
beforeEach(() => installMailFake());
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

const api = (user, method, path) => request(app)[method](`/api/v1/notifications${path}`)
  .set('Authorization', `Bearer ${signToken({ sub: user.id, id: user.id, email: user.email, role: user.role, isVerified: true })}`);

const invite = async (roleKey, email = `${roleKey.toLowerCase()}-${++seq}@new345.test`) => {
  const res = await asPersona('owner').post('/team/invites', { email, fullName: `N345 ${roleKey}`, roleKey, branchIds: [ctx.branch1.id] });
  expect(res.status).toBe(201);
  const user = await User.findOne({ where: { email } });
  const assignment = await ctx.tenant1Db.models.RoleAssignment.findOne({ where: { userId: user.id } });
  return { user, assignment };
};

/** One unread row of each recipient role for the user, replacing whatever they had. */
const seed = async (user) => {
  await Notification.destroy({ where: { userId: user.id } });
  const rows = {};
  for (const role of ['host', 'staff', 'traveler']) {
    rows[role] = await Notification.create({ userId: user.id, role, type: `n345_${role}`, title: 't', message: 'm' });
  }
  return rows;
};
const listedRoles = async (user) => (await api(user, 'get', '')).body.data.notifications.map((n) => n.role).sort();
const unread = async (user) => (await api(user, 'get', '/unread-count')).body.data.unreadCount;

const expectReadsStaffRows = async (user) => {
  const rows = await seed(user);
  expect(await listedRoles(user)).toEqual(['host', 'staff', 'traveler'].filter((r) => r !== 'traveler' || user.role === 'MEMBER'));
  const before = await unread(user);
  const one = await api(user, 'patch', `/${rows.staff.id}/read`);
  expect(one.status).toBe(200);
  expect(one.body.data.unreadCount).toBe(before - 1);
  await rows.staff.update({ isRead: false });
  expect((await api(user, 'post', '/read-all')).body.data.unreadCount).toBe(0);
  expect((await rows.staff.reload()).isRead).toBe(true);
};

const expectNeitherHostNorStaff = async (user) => {
  const rows = await seed(user);
  expect(await listedRoles(user)).toEqual(['traveler']);
  expect(await unread(user)).toBe(1);
  expect((await api(user, 'patch', `/${rows.staff.id}/read`)).status).toBe(404);
  expect((await api(user, 'patch', `/${rows.host.id}/read`)).status).toBe(404);
  await api(user, 'post', '/read-all');
  expect((await rows.staff.reload()).isRead).toBe(false);
  expect((await rows.host.reload()).isRead).toBe(false);
};

test.each(['MANAGER', 'DESK'])('a really invited %s reads staff rows', async (roleKey) => {
  const { user } = await invite(roleKey);
  expect(user.role).toBe('MEMBER');
  await expectReadsStaffRows(user);
});

test('a gym host who is invited staff elsewhere reads staff rows too', async () => {
  const email = `host-${++seq}@new345.test`;
  await factories.createUser({ email, role: 'GYM_HOST' });
  const { user } = await invite('MANAGER', email);
  expect(user.role).toBe('GYM_HOST');
  await expectReadsStaffRows(user);
});

test('a traveller reads neither host nor staff rows', async () => {
  const traveller = await factories.createUser({ email: `traveller-${++seq}@new345.test`, role: 'MEMBER' });
  await expectNeitherHostNorStaff(traveller);
});

test('removed staff read neither', async () => {
  const { user, assignment } = await invite('DESK');
  expect((await asPersona('owner').delete(`/team/${assignment.id}`)).status).toBe(200);
  await expectNeitherHostNorStaff(user);
});

test('an owner with no staff assignment still reads host rows only', async () => {
  const owner = await User.findByPk(personaManager.personas.owner.user.id);
  await seed(owner);
  expect(await listedRoles(owner)).toEqual(['host']);
});
