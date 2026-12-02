/**
 * NEW-365 (R-128) — a permission held at one branch does nothing at another.
 * The team member here is a Branch Admin of branch A only.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { createUser, createPayment } = require('../harness/factories');
const { daysFromToday } = require('../harness/dates');

let app;
let h;
let team;
let staff;
let planA;
let planB;
let seq = 0;

const auth = (call, token) => call
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Idempotency-Key', `new365-${seq += 1}`);
const post = (url, body, token = staff.token) => auth(request(app).post(`/api/v1${url}`), token).send(body);

const subscriptionAt = async (branch, plan, status = 'PENDING') => {
  seq += 1;
  const user = await createUser({ email: `m${seq}@new365.test`, fullName: 'Member' });
  const sub = await h.tenant1.models.MemberSubscription.create({
    userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status,
  });
  const { UserGymMembership } = require('../../src/models/platform');
  await UserGymMembership.create({
    userId: user.id, organizationId: team.organizationId, businessId: branch.businessId, branchId: branch.id,
    subscriptionId: sub.id, businessName: 'Gym', planName: plan.name,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status,
  });
  return sub;
};

const countAt = (branch) => h.tenant1.models.MemberSubscription.count({ where: { branchId: branch.id } });
const newMember = () => ({ email: `n${seq += 1}@new365.test`, fullName: 'New', planId: planB.id });

const refused = (res) => {
  expect(res.status).toBe(403);
  expect(res.body.error.code).toBe('permission_denied');
};

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  staff = await teamMember({
    tenantDb: h.tenant1, organizationId: team.organizationId, email: 'br@new365.test', roleKey: 'BR_ADMIN',
    scopeType: 'BRANCH', branchIds: [team.branchA.id],
  });
  await h.tenant1.models.GymStaff.create({ branchId: team.branchA.id, userId: staff.user.id, status: 'active' });
  const mk = (b) => h.tenant1.models.MembershipPlan.create({
    businessId: b.businessId, branchId: b.id, name: 'NEW-365', price: '1000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  planA = await mk(team.branchA);
  planB = await mk(team.branchB);
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-365: POST /actions/:actionKey', () => {
  test('members.create cannot enrol at another branch named in the payload', async () => {
    const before = await countAt(team.branchB);
    refused(await post('/actions/members.create', { branchId: team.branchA.id, payload: { ...newMember(), branchId: team.branchB.id } }));
    expect(await countAt(team.branchB)).toBe(before);
  });

  test('members.create at the caller\'s own branch still works', async () => {
    const res = await post('/actions/members.create', { branchId: team.branchA.id, payload: { ...newMember(), planId: planA.id } });
    expect(res.status).toBe(200);
  });

  test('a stored request with a mismatched branch cannot be approved', async () => {
    const row = await h.tenant1.models.ApprovalRequest.create({
      branchId: team.branchA.id, actionKey: 'members.create', payload: { ...newMember(), branchId: team.branchB.id },
      requestedBy: staff.user.id, status: 'PENDING',
    });
    const before = await countAt(team.branchB);
    refused(await post(`/approvals/${row.id}/approve`, {}, team.ownerToken));
    expect(await countAt(team.branchB)).toBe(before);
    expect((await row.reload()).status).toBe('PENDING');
  });

  test.each([
    ['subscriptions.create', () => ({})],
    ['subscriptions.plan.change', () => ({ newPlanId: planB.id, isUpgrade: false })],
  ])('%s cannot touch a membership of another branch', async (key, extra) => {
    const sub = await subscriptionAt(team.branchB, planB);
    refused(await post(`/actions/${key}`, {
      branchId: team.branchA.id, payload: { subscriptionId: sub.id, memberUserId: sub.userId, ...extra() },
    }));
    expect((await sub.reload()).status).toBe('PENDING');
    expect(sub.pendingPlanId).toBeFalsy();
  });

  test('payments.refund cannot refund another branch\'s payment', async () => {
    const payment = await createPayment(h.tenant1, team.branchB.id, { amount: 500, paidAt: new Date() });
    const before = await h.tenant1.models.ApprovalRequest.count();
    // A Manager of A: a Branch Admin holds no refund permission at all.
    refused(await post('/actions/payments.refund', { branchId: team.branchA.id, payload: { paymentId: payment.id } }, team.managerA.token));
    expect(await h.tenant1.models.ApprovalRequest.count()).toBe(before);
  });
});

describe('NEW-365: payments', () => {
  const body = (sub, extra) => ({ userId: sub.userId, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id, method: 'CASH', amount: 1000, ...extra });

  test('POST /payments with the caller\'s own branchId cannot activate another branch\'s membership', async () => {
    const sub = await subscriptionAt(team.branchB, planB);
    refused(await post('/payments', body(sub, { branchId: team.branchA.id })));
    expect((await sub.reload()).status).toBe('PENDING');
  });

  test('without a branchId the membership\'s branch decides', async () => {
    const sub = await subscriptionAt(team.branchB, planB);
    const res = await post('/payments', body(sub));
    expect(res.status).toBe(403);
  });

  test('a stored payment filed under another branch cannot be verified there', async () => {
    const sub = await subscriptionAt(team.branchB, planB);
    const payment = await createPayment(h.tenant1, team.branchA.id, {
      amount: 1000, status: 'PENDING', userId: sub.userId, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP',
    });
    refused(await post(`/payments/${payment.id}/action`, { action: 'verify' }, team.managerA.token));
    refused(await post(`/payments/${payment.id}/verify`, {}, team.managerA.token));
    expect((await sub.reload()).status).toBe('PENDING');
  });
});

describe('NEW-365: staff action requests', () => {
  const send = (actionType, payload) => post(`/staff/branches/${team.branchA.id}/action-requests`, { actionType, payload });

  test('add_member naming another branch is refused', async () => {
    refused(await send('add_member', { ...newMember(), branchId: team.branchB.id }));
  });

  test.each(['renew', 'change_plan', 'upgrade'])('%s for another branch\'s membership is refused', async (type) => {
    const sub = await subscriptionAt(team.branchB, planB, 'ACTIVE');
    refused(await send(type, { subscriptionId: sub.id, memberUserId: sub.userId, newPlanId: planB.id }));
  });

  test('renew for a membership of this branch is accepted', async () => {
    const sub = await subscriptionAt(team.branchA, planA, 'ACTIVE');
    const res = await send('renew', { subscriptionId: sub.id, memberUserId: sub.userId });
    expect(res.status).toBe(201);
  });

  test('a stored request for another branch cannot be approved', async () => {
    const gymStaff = await h.tenant1.models.GymStaff.findOne({ where: { userId: staff.user.id } });
    const row = await h.tenant1.models.StaffActionRequest.create({
      staffId: gymStaff.id, branchId: team.branchA.id, actionType: 'add_member',
      payloadJson: { ...newMember(), branchId: team.branchB.id }, status: 'pending',
    });
    const before = await countAt(team.branchB);
    refused(await post(`/staff/host/action-requests/${row.id}/approve`, {}, team.ownerToken));
    expect(await countAt(team.branchB)).toBe(before);
  });
});
