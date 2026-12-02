/**
 * NEW-339 (owner 2026-12-02): staff see the `role: 'host'` notifications addressed to them, in the list, the unread
 * count, mark-read and mark-all-read. An invited team member's account role is MEMBER, the same as a traveller.
 *
 * Before: those four read only the account role's rows, so staff never saw host notifications.
 *
 * Staff here are invited through POST /team/invites, not taken from the personas (which carry BRANCH_MANAGER).
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { installMailFake } = require('../harness/mail-fake');
const { daysFromToday } = require('../harness/dates');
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

const bearer = (user) => `Bearer ${signToken({ sub: user.id, id: user.id, email: user.email, role: user.role, isVerified: true })}`;
const api = (user, method, path) => request(app)[method](`/api/v1/notifications${path}`).set('Authorization', bearer(user));

const invite = async (roleKey, email = `${roleKey.toLowerCase()}-${++seq}@new339.test`) => {
  const res = await asPersona('owner').post('/team/invites', { email, fullName: `N339 ${roleKey}`, roleKey, branchIds: [ctx.branch1.id] });
  expect(res.status).toBe(201);
  const user = await User.findOne({ where: { email } });
  const assignment = await ctx.tenant1Db.models.RoleAssignment.findOne({ where: { userId: user.id } });
  return { user, assignment };
};

/** One unread host row and one unread traveler row for the user, replacing whatever they had. */
const seed = async (user) => {
  await Notification.destroy({ where: { userId: user.id } });
  const make = (role) => Notification.create({ userId: user.id, role, type: `n339_${role}`, title: 't', message: 'm' });
  return { host: await make('host'), traveler: await make('traveler') };
};
const listedRoles = async (user) => {
  const res = await api(user, 'get', '');
  expect(res.status).toBe(200);
  return res.body.data.notifications.map((n) => n.role).sort();
};
const unread = async (user) => (await api(user, 'get', '/unread-count')).body.data.unreadCount;
const isRead = async (row) => (await row.reload()).isRead;

/** All four reads for someone who must see both kinds of row. */
const expectSeesBoth = async (user) => {
  const rows = await seed(user);
  expect(await listedRoles(user)).toEqual(['host', 'traveler']);
  expect(await unread(user)).toBe(2);

  const one = await api(user, 'patch', `/${rows.host.id}/read`);
  expect(one.status).toBe(200);
  expect(one.body.data.unreadCount).toBe(1);
  expect(await isRead(rows.host)).toBe(true);

  await rows.host.update({ isRead: false });
  const all = await api(user, 'post', '/read-all');
  expect(all.status).toBe(200);
  expect(all.body.data.unreadCount).toBe(0);
  expect(await isRead(rows.host)).toBe(true);
  expect(await isRead(rows.traveler)).toBe(true);
};

/** All four reads for someone who must not see host rows. */
const expectNoHostRows = async (user) => {
  const rows = await seed(user);
  expect(await listedRoles(user)).toEqual(['traveler']);
  expect(await unread(user)).toBe(1);
  expect((await api(user, 'patch', `/${rows.host.id}/read`)).status).toBe(404);
  expect((await api(user, 'post', '/read-all')).status).toBe(200);
  expect(await isRead(rows.traveler)).toBe(true);
  expect(await isRead(rows.host)).toBe(false);
};

test('the owner reads host rows as before, and not traveler rows', async () => {
  const owner = await User.findByPk(personaManager.personas.owner.user.id);
  const rows = await seed(owner);
  expect(await listedRoles(owner)).toEqual(['host']);
  expect(await unread(owner)).toBe(1);
  expect((await api(owner, 'patch', `/${rows.traveler.id}/read`)).status).toBe(404);
  expect((await api(owner, 'patch', `/${rows.host.id}/read`)).status).toBe(200);
});

test.each(['MANAGER', 'DESK'])('a really invited %s (account role MEMBER) reads host rows', async (roleKey) => {
  const { user } = await invite(roleKey);
  expect(user.role).toBe('MEMBER');
  await expectSeesBoth(user);
});

test('a traveller never sees host rows, even ones addressed to them', async () => {
  const traveller = await factories.createUser({ email: `traveller-${++seq}@new339.test`, role: 'MEMBER' });
  await expectNoHostRows(traveller);
});

test('removed staff stop seeing host rows', async () => {
  const { user, assignment } = await invite('DESK');
  await seed(user);
  expect(await listedRoles(user)).toEqual(['host', 'traveler']);

  const res = await asPersona('owner').delete(`/team/${assignment.id}`);
  expect(res.status).toBe(200);
  await user.reload(); // the removal bumps the permission version, not the account role
  await expectNoHostRows(user);
});

test('an existing traveller who becomes staff sees both', async () => {
  const email = `both-${++seq}@new339.test`;
  const traveller = await factories.createUser({ email, role: 'MEMBER' });
  await expectNoHostRows(traveller);
  const { user } = await invite('MANAGER', email);
  expect(user.id).toBe(traveller.id);
  await expectSeesBoth(user);
});

test('the member-cancel notice (NEW-336) reaches an invited front desk\'s list', async () => {
  const { user } = await invite('DESK');
  const member = await factories.createUser({ email: `member-${++seq}@new339.test`, role: 'MEMBER' });
  const sub = await ctx.tenant1Db.models.MemberSubscription.create({
    userId: member.id, membershipPlanId: (await ctx.tenant1Db.models.MembershipPlan.create({
      businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 339', price: 3000,
      durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
    })).id,
    branchId: ctx.branch1.id, status: 'CANCELLED', cancelledAt: new Date(), startDate: daysFromToday(-1), endDate: daysFromToday(29),
  });
  await require('../../src/services/member-cancel-notice.service').notifyHostOfMemberCancel({
    tenantDb: ctx.tenant1Db, organizationId: ctx.tenant1.id, subscription: sub,
  });
  const res = await api(user, 'get', '');
  expect(res.body.data.notifications.map((n) => n.type)).toContain('subscription_cancelled_by_member');
});
