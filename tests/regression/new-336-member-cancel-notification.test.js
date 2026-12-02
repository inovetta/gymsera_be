/**
 * NEW-336 (owner 2026-12-02): a traveller cancels their own subscription (POST /subscriptions/:id/cancel) and the
 * host side is told: owner and staff with `subscriptions.view` at that branch, on the three channels of
 * notifications.service#createNotification (row, socket `new_notification`, push). A staff cancel tells nobody, and
 * a failing notification never undoes the cancel.
 *
 * Before: the cancel sent nothing.
 */
const request = require('supertest');
const { signToken } = require('../../src/utils/jwt.utils');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { personaManager } = require('../harness/personas');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');
const { Notification, UserGymMembership, GymListing } = require('../../src/models/platform');
const socketGateway = require('../../src/socket');
const pushService = require('../../src/services/push.service');
const notificationsService = require('../../src/services/notifications.service');

const TYPE = 'subscription_cancelled_by_member';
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
    businessId: ctx.branch1.businessId, branchId: ctx.branch1.id, name: 'Standard 336', price: 3000,
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE',
  });
});
beforeEach(async () => {
  emit = jest.spyOn(socketGateway, 'emitToUser').mockImplementation(() => {});
  push = jest.spyOn(pushService, 'sendToUser').mockResolvedValue({ sent: 1 });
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
const idsOf = (names) => names.map((n) => personas[n].user.id);

test('a member cancel notifies the owner and the staff with subscriptions.view at the branch, once each', async () => {
  const { member, sub } = await makeSub();
  const res = await memberCancel(member, sub);
  expect(res.status).toBe(200);

  const sent = await rows();
  const recipients = sent.map((r) => r.userId);
  expect(new Set(recipients).size).toBe(recipients.length);
  expect(recipients).toEqual(expect.arrayContaining(idsOf(['owner', 'manager', 'frontDesk'])));
  expect(recipients).not.toContain(member.id);
  expect(recipients).not.toContain(personas.trainer.user.id); // no subscriptions.view

  await sub.reload();
  const metadata = {
    event: 'subscription_updated',
    organizationId: T1(),
    businessId: ctx.branch1.businessId,
    branchId: ctx.branch1.id,
    subscriptionId: sub.id,
    planName: 'Standard 336',
    memberName: 'Ayesha K.',
    endDate: sub.endDate,
    refundRequestable: false,
    cancelledAt: sub.cancelledAt.toISOString(),
  };
  const ownerId = personas.owner.user.id;
  const row = sent.find((r) => r.userId === ownerId);
  expect(row).toMatchObject({ role: 'host', deepLink: '/host/subscriptions' });
  expect(row.metadataJson).toEqual(metadata);
  expect(`${row.title} ${row.message}`).not.toMatch(/Noor|Khan/);

  const live = emit.mock.calls.filter(([id, event, p]) => id === ownerId && event === 'new_notification' && p.type === TYPE);
  expect(live).toHaveLength(1);
  expect(live[0][2]).toMatchObject({ event: 'subscription_updated', metadataJson: metadata });
  const pushed = push.mock.calls.filter(([id, p]) => id === ownerId && p.data.type === TYPE);
  expect(pushed).toHaveLength(1);
  expect(pushed[0][1].data).toMatchObject({ event: 'subscription_updated', subscriptionId: sub.id, refundRequestable: false });

  // A repeat is 409 and tells nobody again.
  expect((await memberCancel(member, sub)).status).toBe(409);
  expect(await rows()).toHaveLength(sent.length);
});

test('refundRequestable is true when the branch refunds and there is a refundable payment', async () => {
  const gym = await db1.models.Branch.findByPk(ctx.branch1.id);
  await gym.update({ refundsAllowed: true, refundWindowDays: null });
  try {
    const { member, sub } = await makeSub();
    await db1.models.Payment.create({
      userId: member.id, branchId: ctx.branch1.id, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id,
      amount: '3000.00', currency: 'PKR', method: 'CASH', status: 'COMPLETED', paidAt: new Date(), businessDate: daysFromToday(0),
    });
    expect((await memberCancel(member, sub)).status).toBe(200);
    const sent = await rows();
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0].metadataJson.refundRequestable).toBe(true);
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

test('a failing notification does not undo or fail the cancel', async () => {
  const spy = jest.spyOn(notificationsService, 'createNotification').mockRejectedValue(new Error('notifications down'));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  const { member, sub } = await makeSub({ fullName: 'Bilal' });
  const res = await memberCancel(member, sub);
  expect(res.status).toBe(200);
  expect(res.body.data.subscription.status).toBe('CANCELLED');
  await sub.reload();
  expect(sub.status).toBe('CANCELLED');
  expect((await UserGymMembership.findOne({ where: { subscriptionId: sub.id } })).status).toBe('CANCELLED');
  // One failure does not stop the other recipients being tried.
  expect(spy.mock.calls.length).toBeGreaterThan(1);
  expect(spy.mock.calls[0][0].metadataJson.memberName).toBe('Bilal');
});
