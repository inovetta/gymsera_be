/**
 * NEW-368 (R-130) — activating a membership with no payment needs payments.verify
 * at its branch. Old code accepted anyone who could view subscriptions.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { createUser } = require('../harness/factories');
const { daysFromToday } = require('../harness/dates');

let app;
let h;
let team;
let plan;
let seq = 0;

const staff = (roleKey, { allow = [], branch = 'branchA' } = {}) => teamMember({
  tenantDb: h.tenant1, organizationId: team.organizationId, email: `s${seq += 1}@new368.test`, roleKey,
  scopeType: 'BRANCH', branchIds: [team[branch].id], allow,
});

const pending = async () => {
  const user = await createUser({ email: `m${seq += 1}@new368.test`, fullName: 'Member' });
  return h.tenant1.models.MemberSubscription.create({
    userId: user.id, branchId: team.branchA.id, membershipPlanId: plan.id,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status: 'PENDING', createdByRole: 'STAFF',
  });
};

const activate = (token, sub) => request(app).post(`/api/v1/subscriptions/staff/${sub.id}/activate`)
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .send({});

const audits = (sub) => h.tenant1.models.AuditLog.count({
  where: { action: 'subscriptions.activate_without_payment', targetId: sub.id },
});

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  plan = await h.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId, branchId: team.branchA.id, name: 'NEW-368', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test.each(['BR_ADMIN', 'DESK'])('%s can view but gets 403 and nothing changes', async (roleKey) => {
  const sub = await pending();
  const res = await activate((await staff(roleKey)).token, sub);
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({
    message: 'You do not have permission to activate a membership without payment here',
    error: { code: 'permission_denied' },
  });
  expect((await sub.reload()).status).toBe('PENDING');
});

test.each([
  ['a Manager', () => team.managerA],
  ['a Branch Admin granted payments.verify', () => staff('BR_ADMIN', { allow: ['payments.verify'] })],
  ['the owner', () => ({ token: team.ownerToken })],
])('%s activates, and it is audited', async (_label, who) => {
  const sub = await pending();
  const res = await activate((await who()).token, sub);
  expect(res.status).toBe(200);
  expect((await sub.reload()).status).toBe('ACTIVE');
  expect(await audits(sub)).toBe(1);
});

test('a Manager of another branch gets 404', async () => {
  const sub = await pending();
  const res = await activate((await staff('MANAGER', { branch: 'branchB' })).token, sub);
  expect(res.status).toBe(404);
  expect((await sub.reload()).status).toBe('PENDING');
});
