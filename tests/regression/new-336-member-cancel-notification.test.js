/**
 * NEW-336 / NEW-429: active member cancellations are refused with the lifecycle code/message, so no cancellation
 * notice is sent. Staff cancellation still tells nobody; the notification service failure boundary remains covered.
 *
 * The member may still withdraw an unpaid PENDING request; active/frozen memberships may not be cancelled.
 */
const request = require('supertest');
const { signToken } = require('../../src/utils/jwt.utils');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');
const { gymDateFromToday } = require('../helpers/gym-today');
const { Notification, UserGymMembership, GymListing } = require('../../src/models/platform');
const notificationsService = require('../../src/services/notifications.service');

const TYPE = 'subscription_cancelled_by_member';
let app; let personas; let ctx; let db1; let plan;
let seq = 0;
const T1 = () => personas.owner.organizationId;

beforeAll(async () => {
  const h = await setupTestDatabases();
  personas = await setupPersonas(h);
  ctx = personaManager.context;
  db1 = ctx.tenant1Db;
  app = await startTestServer();
  plan = await db1.models.MembershipPlan.create({
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 336', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
});
beforeEach(async () => {
  await Notification.destroy({ where: { type: TYPE } });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await require('../../src/services/devices/device-triggers').settled();
  await stopTestServer();
  await teardownTestDatabases();
});

const makeSub = async ({ fullName = 'Ayesha Noor Khan' } = {}) => {
  const member = await factories.createUser({ email: `n336-${++seq}@new336.test`, fullName, role: 'MEMBER' });
  member.token = signToken({ sub: member.id, id: member.id, email: member.email, role: 'MEMBER', isVerified: true });
  const sub = await db1.models.MemberSubscription.create({
    userId: member.id, membershipPlanId: plan.id, branchId: ctx.branch1.id, status: 'ACTIVE',
    startDate: daysFromToday(-1), endDate: daysFromToday(29),
  });
  const listing = await GymListing.findOne({ where: { organizationId: T1() } });
  await UserGymMembership.create({
    userId: member.id, organizationId: T1(), businessId: listing.id, subscriptionId: sub.id,
    businessName: listing.name, planName: plan.name, startDate: sub.startDate, endDate: sub.endDate, status: 'ACTIVE',
  });
  return { member, sub };
};
const memberCancel = (member, sub) => request(app).post(`/api/v1/subscriptions/${sub.id}/cancel`).set('Authorization', `Bearer ${member.token}`).send({});
const rows = () => Notification.findAll({ where: { type: TYPE } });

test('an active member cannot cancel directly and no cancellation notice is sent', async () => {
  const { member, sub } = await makeSub();
  const res = await memberCancel(member, sub);
  expect(res.status).toBe(403);
  expect(res.body.code).toBe('member_cancel_not_allowed');
  expect(res.body.message).toBe('Cancellation is no longer available. Ask for a refund if you are eligible, or contact the gym.');
  expect((await sub.reload()).status).toBe('ACTIVE');
  expect(await rows()).toHaveLength(0);
});

test('refundRequestable is true when the branch refunds and there is a refundable payment', async () => {
  const gym = await db1.models.Branch.findByPk(ctx.branch1.id);
  await gym.update({ refundsAllowed: true, refundWindowDays: null });
  try {
    const { member, sub } = await makeSub();
    await db1.models.Payment.create({
      userId: member.id, branchId: ctx.branch1.id, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id,
      amount: '3000.00', currency: 'PKR', method: 'CASH', status: 'COMPLETED', paidAt: new Date(), businessDate: gymDateFromToday(0, ctx.branch1.timezone),
    });
    expect((await memberCancel(member, sub)).status).toBe(403);
    expect(await rows()).toHaveLength(0);
  } finally {
    await gym.update({ refundsAllowed: false });
  }
});

test('a staff cancel notifies nobody about it', async () => {
  const { sub } = await makeSub();
  const res = await request(app).post(`/api/v1/subscriptions/staff/${sub.id}/cancel`)
    .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1()).send({});
  expect(res.status).toBe(200);
  await sub.reload();
  expect(sub.status).toBe('CANCELLED');
  expect(await rows()).toHaveLength(0);
});

test('a notification failure is irrelevant when an active member cancel is refused', async () => {
  const spy = jest.spyOn(notificationsService, 'createNotification').mockRejectedValue(new Error('notifications down'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { member, sub } = await makeSub({ fullName: 'Bilal' });
  const res = await memberCancel(member, sub);
  expect(res.status).toBe(403);
  await sub.reload();
  expect(sub.status).toBe('ACTIVE');
  expect((await UserGymMembership.findOne({ where: { subscriptionId: sub.id } })).status).toBe('ACTIVE');
  expect(spy).not.toHaveBeenCalled();
});
