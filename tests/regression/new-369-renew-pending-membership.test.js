/**
 * NEW-369 (R-131) — a PENDING membership cannot be renewed by staff either. Old code applied the
 * renewal before the "waiting for its first payment" check, which activated it with no payment.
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
let brAdmin;
let desk;
let plan;
let seq = 0;

const post = (token, url, body) => request(app).post(`/api/v1${url}`)
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .send(body);

const subscription = async (status) => {
  const user = await createUser({ email: `m${seq += 1}@new369.test`, fullName: 'Member' });
  const sub = await h.tenant1.models.MemberSubscription.create({
    userId: user.id, branchId: team.branchA.id, membershipPlanId: plan.id,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status,
  });
  const { UserGymMembership } = require('../../src/models/platform');
  await UserGymMembership.create({
    userId: user.id, organizationId: team.organizationId, businessId: team.branchA.businessId,
    branchId: team.branchA.id, subscriptionId: sub.id, businessName: 'Gym', planName: plan.name,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status,
  });
  return sub;
};

const renew = (token, sub) => post(token, '/actions/subscriptions.create', {
  branchId: team.branchA.id, payload: { subscriptionId: sub.id, memberUserId: sub.userId },
});

const refused = async (res, sub) => {
  expect(res.status).toBe(409);
  expect(res.body.message).toBe('This membership is still waiting for its first payment');
  expect((await sub.reload()).status).toBe('PENDING');
};

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  const make = (email, roleKey) => teamMember({
    tenantDb: h.tenant1, organizationId: team.organizationId, email, roleKey,
    scopeType: 'BRANCH', branchIds: [team.branchA.id],
  });
  brAdmin = await make('br@new369.test', 'BR_ADMIN');
  desk = await make('desk@new369.test', 'DESK');
  await h.tenant1.models.GymStaff.create({ branchId: team.branchA.id, userId: desk.user.id, status: 'active' });
  plan = await h.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId, branchId: team.branchA.id, name: 'NEW-369', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

test('a direct renewal of a pending membership is 409 and it stays pending', async () => {
  const sub = await subscription('PENDING');
  await refused(await renew(brAdmin.token, sub), sub);
});

test('a request-tier renewal of a pending membership is 409, with nothing queued', async () => {
  const sub = await subscription('PENDING');
  const before = await h.tenant1.models.ApprovalRequest.count();
  await refused(await renew(desk.token, sub), sub);
  expect(await h.tenant1.models.ApprovalRequest.count()).toBe(before);
});

test('approving a staff renew request for a pending membership is 409', async () => {
  const sub = await subscription('PENDING');
  const sent = await post(desk.token, `/staff/branches/${team.branchA.id}/action-requests`, {
    actionType: 'renew', payload: { subscriptionId: sub.id, memberUserId: sub.userId },
  });
  expect(sent.status).toBe(201);
  await refused(await post(team.ownerToken, `/staff/host/action-requests/${sent.body.data.id}/approve`, {}), sub);
});

test('an active membership still renews', async () => {
  const sub = await subscription('ACTIVE');
  const res = await renew(brAdmin.token, sub);
  expect(res.status).toBe(200);
});
