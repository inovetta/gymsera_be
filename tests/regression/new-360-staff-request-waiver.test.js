/**
 * NEW-360 — a staff add_member request cannot carry a joining-fee waiver past R-125.
 *
 * Old code stored any payload and, when the owner approved it, passed
 * `waiveJoiningFee: true` straight to enrollMember. The approvals engine had the
 * same hole: the permission was re-checked against the approver, not the requester.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');

let app;
let dbHarness;
let personas;
let team;
let allowed;
let planA;
let planB;
let seq = 0;

const auth = (call, token) => call
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Accept', 'application/json');

const addMemberPayload = (over = {}) => {
  seq += 1;
  return {
    email: `new360-${seq}@example.test`,
    fullName: `NEW-360 Member ${seq}`,
    branchId: team.branchA.id,
    planId: planA.id,
    paymentMethod: 'CASH',
    waiveJoiningFee: true,
    reason: 'Approved waiver after reviewing the member request',
    ...over,
  };
};

const staffRow = (userId) => dbHarness.tenant1.models.GymStaff.findOne({ where: { userId, branchId: team.branchA.id } });

const submit = (member, payload) => auth(request(app).post(`/api/v1/staff/branches/${team.branchA.id}/action-requests`), member.token)
  .send({ actionType: 'add_member', payload });

const approveLegacy = (id) => auth(request(app).post(`/api/v1/staff/host/action-requests/${id}/approve`), team.ownerToken).send({});

// A request already stored (sent before this fix, or before the permission was taken away).
const storedRequest = async (member, payload) => dbHarness.tenant1.models.StaffActionRequest.create({
  staffId: (await staffRow(member.user.id)).id,
  branchId: team.branchA.id,
  actionType: 'add_member',
  payloadJson: payload,
  status: 'pending',
});

const engineRequest = (member, payload) => dbHarness.tenant1.models.ApprovalRequest.create({
  branchId: team.branchA.id,
  actionKey: 'members.create',
  payload,
  requestedBy: member.user.id,
  status: 'PENDING',
});

const paymentOf = async (email) => {
  const { User } = require('../../src/models/platform');
  const user = await User.findOne({ where: { email } });
  return dbHarness.tenant1.models.Payment.findOne({ where: { userId: user.id } });
};

const waiveAudits = (paymentId) => dbHarness.tenant1.models.AuditLog.count({
  where: { action: 'payments.waive_joining_fee', targetId: paymentId },
});

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  allowed = await teamMember({
    tenantDb: dbHarness.tenant1,
    organizationId: team.organizationId,
    email: 'waiver-desk@new360.test',
    roleKey: 'DESK',
    scopeType: 'BRANCH',
    branchIds: [team.branchA.id],
    allow: ['payments.waive_joining_fee'],
  });
  for (const member of [team.frontDeskOff, allowed]) {
    await dbHarness.tenant1.models.GymStaff.create({
      branchId: team.branchA.id,
      userId: member.user.id,
      status: 'active',
    });
  }
  const makePlan = (branch) => dbHarness.tenant1.models.MembershipPlan.create({
    businessId: branch.businessId,
    branchId: branch.id,
    name: 'NEW-360 Monthly',
    price: '2000.00',
    joiningFee: '500.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
  planA = await makePlan(team.branchA);
  planB = await makePlan(team.branchB);
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-360: staff add_member action request', () => {
  test('a waiver without payments.waive_joining_fee is refused when the request is sent', async () => {
    const before = await dbHarness.tenant1.models.StaffActionRequest.count();
    const res = await submit(team.frontDeskOff, addMemberPayload());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('permission_denied');
    expect(await dbHarness.tenant1.models.StaffActionRequest.count()).toBe(before);
  });

  test('the same waiver sent as a JSON string is refused too', async () => {
    const res = await submit(team.frontDeskOff, JSON.stringify(addMemberPayload()));
    expect(res.status).toBe(403);
  });

  test('a permission at one branch does not waive at another branch named in the payload', async () => {
    const res = await submit(allowed, addMemberPayload({ branchId: team.branchB.id, planId: planB.id }));
    expect(res.status).toBe(403);
  });

  test('the same request without a waiver is still accepted', async () => {
    const res = await submit(team.frontDeskOff, addMemberPayload({ waiveJoiningFee: false }));
    expect(res.status).toBe(201);
  });

  test('approval ignores a stored waiver whose requester lacks the permission', async () => {
    const payload = addMemberPayload();
    const row = await storedRequest(team.frontDeskOff, payload);
    const res = await approveLegacy(row.id);
    expect(res.status).toBe(200);
    const payment = await paymentOf(payload.email);
    expect(String(payment.amount)).toBe('2500.00');
    expect(await waiveAudits(payment.id)).toBe(0);
  });

  test('a permitted requester keeps the waiver through approval', async () => {
    const payload = addMemberPayload();
    const sent = await submit(allowed, payload);
    expect(sent.status).toBe(201);
    const res = await approveLegacy(sent.body.data.id);
    expect(res.status).toBe(200);
    const payment = await paymentOf(payload.email);
    expect(String(payment.amount)).toBe('2000.00');
    expect(await waiveAudits(payment.id)).toBe(1);
  });
});

describe('NEW-360: members.create approval request', () => {
  const approve = (id) => auth(request(app).post(`/api/v1/approvals/${id}/approve`), team.ownerToken).send({});

  test('approval ignores a stored waiver whose requester lacks the permission', async () => {
    const payload = addMemberPayload();
    const row = await engineRequest(team.frontDeskOff, payload);
    const res = await approve(row.id);
    expect(res.status).toBe(200);
    const payment = await paymentOf(payload.email);
    expect(String(payment.amount)).toBe('2500.00');
    expect(await waiveAudits(payment.id)).toBe(0);
  });

  test('approval keeps a permitted requester\'s waiver', async () => {
    const payload = addMemberPayload();
    const row = await engineRequest(allowed, payload);
    const res = await approve(row.id);
    expect(res.status).toBe(200);
    const payment = await paymentOf(payload.email);
    expect(String(payment.amount)).toBe('2000.00');
  });
});
