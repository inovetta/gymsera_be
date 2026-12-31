/**
 * NEW-355 — manual enrolment uses the traveller's one-time joining-fee rule.
 *
 * Old code charged plan.joiningFee on every gymService.enrollMember call and in
 * the staff preview. It also accepted waiveJoiningFee only on payment action
 * without the dedicated permission or an audit trail.
 */
const request = require('supertest');
const { Op } = require('sequelize');
const { setupTestDatabases, teardownTestDatabases, setupPersonas } = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { createUser } = require('../harness/factories');
const { buildTwoBranchTeam } = require('../harness/two-branch-team');
const gymService = require('../../src/services/gym.service');
const revenueService = require('../../src/services/revenue.service');
const { PaymentStatus } = require('../../src/constants/payment-status');

let app;
let dbHarness;
let personas;
let team;
let plan;
let seq = 0;

const auth = (call, token) => call
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId)
  .set('Accept', 'application/json');

const directEnroll = async (over = {}) => {
  seq += 1;
  return gymService.enrollMember(
    dbHarness.tenant1,
    team.organizationId,
    {
      email: `new355-${seq}@example.test`,
      fullName: `NEW-355 Member ${seq}`,
      branchId: team.branchA.id,
      planId: plan.id,
      paymentMethod: 'CASH',
      ...over,
    },
    { role: 'GYM_HOST', id: personas.owner.user.id }
  );
};

beforeAll(async () => {
  dbHarness = await setupTestDatabases();
  personas = await setupPersonas(dbHarness);
  team = await buildTwoBranchTeam(dbHarness, personas);
  app = await startTestServer();
  plan = await dbHarness.tenant1.models.MembershipPlan.create({
    businessId: team.branchA.businessId,
    branchId: team.branchA.id,
    name: 'NEW-355 Monthly',
    price: '2500.00',
    joiningFee: '1500.00',
    securityFee: '250.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
  });
});

afterAll(async () => {
  await stopTestServer();
  await teardownTestDatabases();
});

describe('NEW-355: one-time / permissioned joining fee on manual add', () => {
  test('a new member is charged price + joining + security', async () => {
    const result = await directEnroll();
    expect(String(result.payment.amount)).toBe('4250.00');
    expect(String(result.invoice.totalAmount)).toBe('4250.00');
    expect(result).toMatchObject({
      price: 2500,
      joiningFee: 1500,
      securityFee: 250,
      total: 4250,
      isNewMember: true,
      joiningFeeWaived: false,
    });
  });

  test('a returning member with an earlier non-pending subscription is not charged again', async () => {
    const email = `new355-returning-${++seq}@example.test`;
    const first = await directEnroll({ email });
    await first.subscription.update({ status: 'CANCELLED', cancelledAt: new Date() });

    const again = await directEnroll({ email });
    expect(String(again.payment.amount)).toBe('2750.00');
    expect(String(again.invoice.totalAmount)).toBe('2750.00');
    expect(again).toMatchObject({
      price: 2500,
      joiningFee: 0,
      securityFee: 250,
      total: 2750,
      isNewMember: false,
      joiningFeeWaived: false,
    });
  });

  test('owner may waive; payment, invoice, revenue and audit all use the reduced amount', async () => {
    const member = await createUser({ role: 'MEMBER', email: `new355-waive-${++seq}@example.test`, phone: `+92300${String(Date.now()).slice(-7)}` });
    const res = await auth(request(app).post('/api/v1/subscriptions/staff'), team.ownerToken).send({
      userId: member.id,
      planId: plan.id,
      branchId: team.branchA.id,
      paymentMethod: 'CASH',
      waiveJoiningFee: true,
      reason: 'Owner approved the joining fee waiver.',
    });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      price: 2500,
      joiningFee: 0,
      securityFee: 250,
      total: 2750,
      isNewMember: true,
      joiningFeeWaived: true,
    });
    expect(String(res.body.data.payment.amount)).toBe('2750.00');
    expect(String(res.body.data.invoice.totalAmount)).toBe('2750.00');
    expect(String(res.body.data.invoice.discountAmount)).toBe('1500.00');
    expect(res.body.data.invoice.lineItems).toContainEqual({
      type: 'DISCOUNT', label: 'Joining fee waived', amount: '1500.00',
    });

    const audit = await dbHarness.tenant1.models.AuditLog.findOne({
      where: { action: 'payments.waive_joining_fee', targetId: res.body.data.payment.id },
      order: [['createdAt', 'DESC']],
    });
    expect(audit).toBeTruthy();
    expect(audit.actorUserId).toBe(personas.owner.user.id);
    expect(audit.afterState).toMatchObject({ waivedAmount: '1500.00' });

    const net = await revenueService.netRevenue(dbHarness.tenant1, { branchIds: [team.branchA.id] });
    const completed = await dbHarness.tenant1.models.Payment.sum('amount', {
      where: { branchId: team.branchA.id, status: PaymentStatus.COMPLETED },
    });
    expect(net).toBe(Number(completed));
  });

  test('manager without payments.waive_joining_fee gets permission_denied and no member is created', async () => {
    const email = `new355-denied-${++seq}@example.test`;
    const res = await auth(request(app).post('/api/v1/organizations/me/members/enroll'), team.managerA.token).send({
      email,
      fullName: 'Must Not Exist',
      planId: plan.id,
      branchId: team.branchA.id,
      paymentMethod: 'CASH',
      waiveJoiningFee: true,
    });
    expect(res.status).toBe(403);
    expect(res.body.code || res.body.error?.code).toBe('permission_denied');
    const { User } = require('../../src/models/platform');
    expect(await User.findOne({ where: { email } })).toBeNull();
  });

  test('staff preview uses the same rule and exposes the six money decision fields', async () => {
    const returning = await directEnroll();
    await returning.subscription.update({ status: 'CANCELLED', cancelledAt: new Date() });

    const res = await auth(request(app).post('/api/v1/subscriptions/preview'), team.ownerToken).send({
      userId: returning.user.id,
      planId: plan.id,
      branchId: team.branchA.id,
      waiveJoiningFee: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      price: 2500,
      joiningFee: 0,
      securityFee: 250,
      total: 2750,
      isNewMember: false,
      joiningFeeWaived: false,
    });
  });

  test('branch dashboard revenue equals the sum of completed payments in its month', async () => {
    const res = await auth(request(app).get(`/api/v1/host/branches/${team.branchA.id}/dashboard`), team.ownerToken);
    expect(res.status).toBe(200);
    const now = new Date();
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    const completed = await dbHarness.tenant1.models.Payment.sum('amount', {
      where: {
        branchId: team.branchA.id,
        status: PaymentStatus.COMPLETED,
        paidAt: { [Op.gte]: monthStart, [Op.lt]: nextMonth },
      },
    });
    expect(res.body.data.monthlyRevenue).toBe(Number(completed || 0));
  });
});
