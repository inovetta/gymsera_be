/**
 * NEW-344: `refund_approved` / `refund_rejected` carry `subscriptionId` and `refundRequestId` on all three channels
 * of notifications.service#createNotification (in-app row, socket `new_notification` + `notification`, push).
 *
 * Before: subscription-refund.service#notifyMember passed `data:`, which createNotification does not take, so the
 * row, the socket payload and the push had neither id.
 */
const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');
const { gymDateFromToday } = require('../helpers/gym-today');
const { signToken } = require('../../src/utils/jwt.utils');
const { Notification, UserGymMembership, GymListing } = require('../../src/models/platform');
const socketGateway = require('../../src/socket');
const pushService = require('../../src/services/push.service');

let app; let personas; let ctx; let db1; let plan; let emit; let push;
let seq = 0;
const T1 = () => personas.owner.organizationId;

beforeAll(async () => {
  const h = await setupTestDatabases();
  personas = await setupPersonas(h);
  ctx = personaManager.context;
  db1 = ctx.tenant1Db;
  app = await startTestServer();
  plan = await db1.models.MembershipPlan.create({
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 344', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
  await (await db1.models.Branch.findByPk(ctx.branch1.id)).update({ refundsAllowed: true, refundWindowDays: null });
});
beforeEach(() => {
  emit = jest.spyOn(socketGateway, 'emitToUser').mockImplementation(() => {});
  push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => {
  await require('../../src/services/devices/device-triggers').settled();
  await stopTestServer();
  await teardownTestDatabases();
});

/** A cancelled, paid subscription with the member's pending refund request. */
const makeRequest = async () => {
  const member = await factories.createUser({ email: `n344-${++seq}@new344.test`, fullName: `N344 Member ${seq}`, role: 'MEMBER' });
  const token = signToken({ sub: member.id, id: member.id, email: member.email, role: 'MEMBER', isVerified: true });
  const sub = await db1.models.MemberSubscription.create({
    userId: member.id, membershipPlanId: plan.id, branchId: ctx.branch1.id, status: 'CANCELLED', cancelledAt: new Date(),
    startDate: daysFromToday(-1), endDate: daysFromToday(29),
  });
  const listing = await GymListing.findOne({ where: { organizationId: T1() } });
  await UserGymMembership.create({
    userId: member.id, organizationId: T1(), businessId: listing.id, subscriptionId: sub.id,
    businessName: listing.name, planName: plan.name, startDate: sub.startDate, endDate: sub.endDate, status: 'CANCELLED',
  });
  await db1.models.Payment.create({
    userId: member.id, branchId: ctx.branch1.id, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id,
    amount: '3000.00', currency: 'PKR', method: 'CASH', status: 'COMPLETED', paidAt: new Date(), businessDate: gymDateFromToday(0, ctx.branch1.timezone),
  });
  const res = await request(app).post(`/api/v1/subscriptions/${sub.id}/refund-request`).set('Authorization', `Bearer ${token}`).send({});
  expect(res.status).toBe(201);
  return { member, sub, requestId: res.body.data.request.id };
};

test.each([
  ['APPROVE', 'refund_approved'],
  ['REJECT', 'refund_rejected'],
])('%s: %s carries both ids on the row, the socket and the push', async (decision, type) => {
  const { member, sub, requestId } = await makeRequest();
  const res = await request(app).post(`/api/v1/subscriptions/staff/refund-requests/${requestId}/decide`)
    .set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', T1()).send({ decision });
  expect(res.status).toBe(200);

  const ids = {
    refundRequestId: requestId,
    subscriptionId: sub.id,
    event: type,
    type,
    route: `/traveler/subscriptions/${sub.id}`,
  };
  const rows = await Notification.findAll({ where: { userId: member.id, type } });
  expect(rows).toHaveLength(1);
  expect(rows[0].role).toBe('traveler');
  expect(rows[0].metadataJson).toEqual(ids);

  for (const channel of ['new_notification', 'notification']) {
    const live = emit.mock.calls.filter(([id, event, p]) => id === member.id && event === channel && p.type === type);
    expect(live).toHaveLength(1);
    expect(live[0][2].metadataJson).toEqual(ids);
  }
  const sent = push.mock.calls.filter(([id, p]) => id === member.id && p.data.type === type);
  expect(sent).toHaveLength(1);
  expect(sent[0][1].data).toMatchObject({ ...ids, notificationId: String(rows[0].id) });
});
