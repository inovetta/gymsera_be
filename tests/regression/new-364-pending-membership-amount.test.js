/**
 * NEW-364 (R-127) — POST /payments may not activate a pending membership for less
 * than the preview total. Old code stored any amount the client sent.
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
let waiver;
let plan;
let seq = 0;

// price 2000 + joining 500 + security 100
const FULL = 2600;
const WAIVED = 2100;

const record = (token, body) => request(app).post('/api/v1/payments')
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Idempotency-Key', `new364-${seq += 1}`)
  .send({ method: 'CASH', paymentFor: 'MEMBERSHIP', ...body });

const subscription = async (status = 'PENDING') => {
  seq += 1;
  const user = await createUser({ email: `m${seq}@new364.test`, fullName: 'Member' });
  const sub = await h.tenant1.models.MemberSubscription.create({
    userId: user.id, branchId: team.branchA.id, membershipPlanId: plan.id,
    startDate: daysFromToday(-1), endDate: daysFromToday(400), status,
  });
  return sub;
};

const pay = (member, sub, amount, extra = {}) => record(member.token, {
  userId: sub.userId, referenceEntityId: sub.id, amount, ...extra,
});

const state = async (sub) => ({
  status: (await sub.reload()).status,
  payments: await h.tenant1.models.Payment.findAll({ where: { referenceEntityId: sub.id } }),
  invoice: await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: sub.id } }),
});

const waiveAudits = (paymentId) => h.tenant1.models.AuditLog.findAll({
  where: { action: 'payments.waive_joining_fee', targetId: paymentId },
});

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  team = await buildTwoBranchTeam(h, personas);
  const make = (email, roleKey, allow = []) => teamMember({
    tenantDb: h.tenant1, organizationId: team.organizationId, email, roleKey,
    scopeType: 'BRANCH', branchIds: [team.branchA.id], allow,
  });
  brAdmin = await make('br@new364.test', 'BR_ADMIN');
  desk = await make('desk@new364.test', 'DESK');
  waiver = await make('waiver@new364.test', 'BR_ADMIN', ['payments.waive_joining_fee']);
  plan = await h.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId, branchId: team.branchA.id, name: 'NEW-364',
    price: '2000.00', joiningFee: '500.00', securityFee: '100.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  app = await startTestServer();
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-364: payment on a pending membership', () => {
  test.each([['a direct payment', () => brAdmin], ['a request-tier payment', () => desk]])(
    '%s below the total is refused and nothing is written', async (_l, who) => {
      const sub = await subscription();
      const res = await pay(who(), sub, 1);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('amount_below_expected');
      expect(res.body.error.details).toMatchObject({ expectedAmount: FULL, joiningFee: 500 });
      const after = await state(sub);
      expect(after.status).toBe('PENDING');
      expect(after.payments).toHaveLength(0);
    }
  );

  test('leaving paymentFor out does not skip the check', async () => {
    const sub = await subscription();
    const res = await record(brAdmin.token, { paymentFor: undefined, branchId: team.branchA.id, userId: sub.userId, referenceEntityId: sub.id, amount: 1 });
    expect(res.status).toBe(422);
  });

  test('the full total is accepted and awaits verification without payments.verify', async () => {
    const sub = await subscription();
    const res = await pay(brAdmin, sub, FULL);
    expect(res.status).toBe(201);
    const after = await state(sub);
    expect(after.status).toBe('PENDING');
    expect(String(after.payments[0].amount)).toBe('2600.00');
    expect(await waiveAudits(after.payments[0].id)).toHaveLength(0);
  });

  test('a permitted waiver is accepted, audited, and stored at the actual amount while awaiting verification', async () => {
    const sub = await subscription();
    const res = await pay(waiver, sub, WAIVED, { waiveJoiningFee: true });
    expect(res.status).toBe(201);
    const after = await state(sub);
    expect(after.status).toBe('PENDING');
    expect(String(after.payments[0].amount)).toBe('2100.00');
    expect(String(after.invoice.totalAmount)).toBe('2100.00');
    expect(String(after.invoice.discountAmount)).toBe('500.00');
    const audits = await waiveAudits(after.payments[0].id);
    expect(audits).toHaveLength(1);
    expect(audits[0].afterState).toMatchObject({ waivedAmount: '500.00', paymentAmount: '2100.00' });
  });

  test('a waiver does not lower the amount below total minus the joining fee', async () => {
    const sub = await subscription();
    const res = await pay(waiver, sub, WAIVED - 1, { waiveJoiningFee: true });
    expect(res.status).toBe(422);
    expect(res.body.error.details.expectedAmount).toBe(WAIVED);
  });

  test('a waiver without the permission is 403', async () => {
    const sub = await subscription();
    const res = await pay(brAdmin, sub, WAIVED, { waiveJoiningFee: true });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('permission_denied');
    expect((await state(sub)).payments).toHaveLength(0);
  });

  test('a payment on an active membership (renewal) is not checked', async () => {
    const sub = await subscription('ACTIVE');
    const res = await pay(brAdmin, sub, 2000);
    expect(res.status).toBe(201);
    expect(String((await state(sub)).payments[0].amount)).toBe('2000.00');
  });
});
