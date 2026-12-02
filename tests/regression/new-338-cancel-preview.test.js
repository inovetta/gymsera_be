/**
 * NEW-338 (owner 2026-12-02): GET /subscriptions/:id/cancel-preview shows a member what cancelling now would lose.
 * Same ownership lookup as POST /:id/cancel (another user's subscription is 404); figures from
 * subscription-refund.service#quote; changes nothing.
 *
 * Before: the route did not exist.
 */
const request = require('supertest');
const { signToken } = require('../../src/utils/jwt.utils');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');
const { UserGymMembership, GymListing, Notification } = require('../../src/models/platform');
const refundService = require('../../src/services/subscription-refund.service');
const spec = require('../../src/config/swagger.config');

let app; let personas; let ctx; let db1; let plan; let gym;
let seq = 0;
const T1 = () => personas.owner.organizationId;
const KEYS = ['canCancel', 'daysLeft', 'endDate', 'message', 'refundWindowDays', 'refundsAllowed', 'status', 'suggestedRefund', 'windowEndsAt'];

beforeAll(async () => {
  const h = await setupTestDatabases();
  personas = await setupPersonas(h);
  ctx = personaManager.context;
  db1 = ctx.tenant1Db;
  app = await startTestServer();
  plan = await db1.models.MembershipPlan.create({
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 338', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  gym = await db1.models.Branch.findByPk(ctx.branch1.id);
});
afterAll(async () => {
  await require('../../src/services/devices/device-triggers').settled();
  await stopTestServer();
  await teardownTestDatabases();
});

const setPolicy = (refundsAllowed, refundWindowDays = null) => gym.update({ refundsAllowed, refundWindowDays });

const makeSub = async ({ status = 'ACTIVE', pay = '3000.00', paidDaysAgo = 0, startDate = daysFromToday(-1), endDate = daysFromToday(29) } = {}) => {
  const member = await factories.createUser({ email: `n338-${++seq}@new338.test`, fullName: `N338 Member ${seq}`, role: 'MEMBER' });
  member.token = signToken({ sub: member.id, id: member.id, email: member.email, role: 'MEMBER', isVerified: true });
  const sub = await db1.models.MemberSubscription.create({
    userId: member.id, membershipPlanId: plan.id, branchId: ctx.branch1.id, status, startDate, endDate,
  });
  const listing = await GymListing.findOne({ where: { organizationId: T1() } });
  await UserGymMembership.create({
    userId: member.id, organizationId: T1(), businessId: listing.id, subscriptionId: sub.id,
    businessName: listing.name, planName: plan.name, startDate, endDate, status,
  });
  const payment = pay ? await db1.models.Payment.create({
    userId: member.id, branchId: ctx.branch1.id, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id,
    amount: pay, currency: 'PKR', method: 'CASH', status: 'COMPLETED',
    paidAt: new Date(Date.now() - paidDaysAgo * 86400000), businessDate: daysFromToday(-paidDaysAgo),
  }) : null;
  return { member, sub, payment };
};
const preview = (user, subId) => request(app).get(`/api/v1/subscriptions/${subId}/cancel-preview`).set('Authorization', `Bearer ${user.token}`);

test('refunds on: days left, window end and the quote\'s suggested refund; nothing changes', async () => {
  await setPolicy(true, 30);
  const { member, sub, payment } = await makeSub();
  await payment.reload(); // DATETIME keeps whole seconds
  const q = await refundService.quote(db1, sub);
  const res = await preview(member, sub.id);
  expect(res.status).toBe(200);
  const p = res.body.data;
  expect(Object.keys(p).sort()).toEqual(KEYS);
  expect(p).toMatchObject({
    canCancel: true, status: 'ACTIVE', endDate: sub.endDate, refundsAllowed: true, refundWindowDays: 30,
    suggestedRefund: { amount: q.suggestedAmount, currency: 'PKR' },
  });
  // 29 days ahead of today; one day either side for the branch's timezone.
  expect(p.daysLeft).toBeGreaterThanOrEqual(28);
  expect(p.daysLeft).toBeLessThanOrEqual(30);
  expect(p.daysLeft).toBe(q.unusedDays);
  expect(new Date(p.windowEndsAt).getTime()).toBe(new Date(payment.paidAt).getTime() + 30 * 86400000);
  expect(p.message).toContain(`PKR ${q.suggestedAmount}`);

  await sub.reload();
  expect(sub.status).toBe('ACTIVE');
  expect(sub.cancelledAt).toBeNull();
  expect(await db1.models.RefundRequest.count({ where: { subscriptionId: sub.id } })).toBe(0);
  expect(await Notification.count({ where: { type: 'subscription_cancelled_by_member' } })).toBe(0);
});

test.each([
  ['refunds off', [false, null], {}, /does not give refunds/],
  ['window closed', [true, 7], { paidDaysAgo: 10 }, /refund period .* has ended/],
  ['no completed payment', [true, null], { pay: null }, /no completed payment/],
])('%s: no suggested refund and the message says why', async (_name, policy, subOpts, why) => {
  await setPolicy(...policy);
  const { member, sub } = await makeSub(subOpts);
  const res = await preview(member, sub.id);
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ canCancel: true, suggestedRefund: null, refundsAllowed: policy[0] });
  expect(res.body.data.message).toMatch(why);
});

test('already cancelled: canCancel false, nothing left to lose', async () => {
  await setPolicy(true);
  const { member, sub } = await makeSub({ status: 'CANCELLED' });
  const res = await preview(member, sub.id);
  expect(res.status).toBe(200);
  expect(res.body.data).toMatchObject({ canCancel: false, status: 'CANCELLED', daysLeft: 0, suggestedRefund: null });
  expect(res.body.data.message).toMatch(/already cancelled/);
});

test('another user\'s subscription is 404 (member, and the gym owner), as is an unknown id; no token is 401', async () => {
  const { sub } = await makeSub();
  const other = await makeSub();
  expect((await preview(other.member, sub.id)).status).toBe(404);
  expect((await preview(personas.owner, sub.id)).status).toBe(404);
  expect((await preview(other.member, '11111111-1111-4111-8111-111111111111')).status).toBe(404);
  expect((await request(app).get(`/api/v1/subscriptions/${sub.id}/cancel-preview`)).status).toBe(401);
});

test('swagger documents the route', () => {
  expect(spec.paths['/subscriptions/{id}/cancel-preview'].get.responses['404']).toBeDefined();
});
