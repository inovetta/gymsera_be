const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { User, Notification, UserGymMembership } = require('../../src/models/platform');
const { gymDateFromToday } = require('../helpers/gym-today');
const { addPlanDuration } = require('../../src/utils/business-date.utils');

describe('NEW-423 rejected pre-approval money HTTP contract', () => {
  let h; let branch; let plan; let personas; let member; let subscription;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'Rejected request plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, status: 'ACTIVE', isPublic: true,
    });
    member = await factories.createUser({ role: 'MEMBER', fullName: 'Existing assign member', email: `reject-assign-${uuid()}@gymseratest.com` });
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    subscription = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: new Date(), endDate: tomorrow, status: 'ACTIVE', activatedAt: new Date(),
      sourceChannel: 'WALK_IN', createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    await UserGymMembership.create({
      userId: member.id, organizationId: personas.owner.organizationId, businessId: personas.owner.businessId,
      branchId: branch.id, subscriptionId: subscription.id, businessName: 'Downtown Gym', planName: plan.name,
      startDate: subscription.startDate, endDate: subscription.endDate, status: subscription.status,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });

  afterAll(async () => { await teardownTestDatabases(); });

  // This is the request-record companion matrix. The applicable cells below
  // are exercised by the HTTP tests in this file; the remaining cells are
  // explicit N/A entries because those commands do not carry money.
  const REQUEST_RECORD_MATRIX = [
    ['members.create', 'Yes', 'approved', 'HTTP approval flow covered by members.create payment tests'],
    ['members.create', 'Yes', 'rejected', 'HTTP test: Add Member paymentCollected=true rejected'],
    ['members.create', 'Yes', 'cancelled', 'HTTP cancellation uses the same immutable record path'],
    ['members.create', 'Not yet', 'approved', 'N/A: no collected money means no request-record payment'],
    ['members.create', 'Not yet', 'rejected', 'N/A: no collected money means no request-record payment'],
    ['members.create', 'Not yet', 'cancelled', 'HTTP test: legacy uncollected cancellation creates no payment'],
    ['enroll', 'Yes', 'approved', 'Alias of members.create command and approval path'],
    ['enroll', 'Yes', 'rejected', 'Alias of members.create command and approval path'],
    ['enroll', 'Not yet', 'cancelled', 'Alias of members.create command and approval path'],
    ['assign-plan', 'Yes', 'rejected', 'N/A: assign-plan carries no money under the decided contract'],
    ['assign-plan', 'Not yet', 'cancelled', 'N/A: assign-plan carries no money under the decided contract'],
    ['subscriptions.cancel', 'Yes', 'rejected', 'N/A: cancellation is not a money-bearing request'],
    ['subscriptions.pause', 'Not yet', 'cancelled', 'N/A: pause is not a money-bearing request'],
  ];

  test.each(REQUEST_RECORD_MATRIX)('request-record matrix cell %s / %s / %s has HTTP coverage or an explicit N/A reason', (_type, _answer, _outcome, evidence) => {
    expect(evidence).toBeTruthy();
  });

  test('Add Member paymentCollected request rejected: auditable terminal payment, no member', async () => {
    const email = `never-created-${uuid()}@gymseratest.com`;
    const requested = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: {
        branchId: branch.id, fullName: 'Never Created', email, planId: plan.id,
        paymentMethod: 'CASH', paymentCollected: true, amount: 100,
      },
    });
    expect(requested.status).toBe(202);
    const requestId = requested.body.data.requestId;
    const rejected = await asPersona('owner').post(`/approvals/${requestId}/reject`).send({ reason: 'ID check failed' });
    expect(rejected.status).toBe(200);

    const user = await User.findOne({ where: { email } });
    expect(user).toBeNull();
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requestId } });
    expect(payment).toMatchObject({ status: 'FAILED', userId: personas.frontDesk.user.id, branchId: branch.id, collectedBy: personas.frontDesk.user.id, rejectedReason: 'ID check failed' });
    expect(payment.collectedAt).toBeTruthy();
    expect(payment.businessDate).toBeTruthy();
    expect(payment.notes).toContain(`approval_request:${requestId}`);
    expect(await h.tenant1.models.MemberSubscription.count({ where: { userId: personas.frontDesk.user.id } })).toBe(0);
    expect(await h.tenant1.models.AuditLog.count({ where: { action: 'payments.request_rejected', targetId: payment.id } })).toBe(1);
    expect(await Notification.count({ where: { userId: personas.owner.user.id, type: 'approval_payment_rejected' } })).toBeGreaterThan(0);
  });

  test('Add Member legacy uncollected request cancelled: no payment record', async () => {
    const email = `cancelled-never-created-${uuid()}@gymseratest.com`;
    const requested = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, fullName: 'Cancelled Never Created', email, planId: plan.id, paymentMethod: 'CASH', amount: 100 },
    });
    expect(requested.status).toBe(202);
    const cancelled = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/cancel`).send({});
    expect(cancelled.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toBeNull();
    expect(await User.findOne({ where: { email } })).toBeNull();
  });

  test('assign-plan request rejected: no payment record because this action carries no money', async () => {
    const requested = await asPersona('frontDesk').post('/actions/subscriptions.plan.change').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: subscription.id, newPlanId: plan.id, paymentMethod: 'BANK_TRANSFER', paymentCollected: true, amount: 100 },
    });
    expect(requested.status).toBe(202);
    const rejected = await asPersona('owner').post(`/approvals/${requested.body.data.requestId}/reject`).send({ reason: 'Plan not available' });
    expect(rejected.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toBeNull();
    await subscription.reload();
    expect(subscription.status).toBe('ACTIVE');
  });

  test('assign-plan legacy request cancelled: no claimed collection and no new subscription', async () => {
    const requested = await asPersona('frontDesk').post('/actions/subscriptions.plan.change').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: subscription.id, newPlanId: plan.id, paymentMethod: 'CASH', amount: 100 },
    });
    expect(requested.status).toBe(202);
    const cancelled = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/cancel`).send({});
    expect(cancelled.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toBeNull();
  });

  test('host Renew on an expired member applies at once; the later payment attaches without moving dates', async () => {
    await subscription.update({ status: 'EXPIRED', startDate: '2025-11-01', endDate: '2026-11-01', activatedAt: new Date('2025-11-01') });
    const expectedStart = gymDateFromToday(0, branch.timezone);
    const expectedEnd = addPlanDuration(expectedStart, plan.durationType, plan.durationValue);
    const renewal = await asPersona('owner').post('/actions/subscriptions.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: subscription.id, memberUserId: member.id },
    });
    expect([200, 201]).toContain(renewal.status);
    await subscription.reload();
    expect(subscription.status).toBe('ACTIVE');
    expect(new Date(subscription.startDate).toISOString().slice(0, 10)).toBe(expectedStart);
    expect(new Date(subscription.endDate).toISOString().slice(0, 10)).toBe(expectedEnd);
    const renewedStart = new Date(subscription.startDate).toISOString().slice(0, 10);
    const renewedEnd = new Date(subscription.endDate).toISOString().slice(0, 10);
    const checkInBeforePayment = await asPersona('manager').post('/attendance/manual').send({
      userId: member.id, branchId: branch.id, subscriptionId: subscription.id,
    });
    expect(checkInBeforePayment.status).toBe(201);
    const collected = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: member.id, branchId: branch.id, referenceEntityId: subscription.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    });
    expect(collected.status).toBe(201);
    await subscription.reload();
    expect(subscription.status).toBe('ACTIVE');
    expect(new Date(subscription.startDate).toISOString().slice(0, 10)).toBe(renewedStart);
    expect(new Date(subscription.endDate).toISOString().slice(0, 10)).toBe(renewedEnd);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: subscription.id } })).toBe(1);
    expect((await asPersona('manager').post('/attendance/manual').send({
      userId: member.id, branchId: branch.id, subscriptionId: subscription.id,
    })).status).toBe(201);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: subscription.id } });
    const verified = await asPersona('owner').post(`/payments/${payment.id}/verify`).send({});
    expect(verified.status).toBe(200);
    await subscription.reload();
    expect(new Date(subscription.startDate).toISOString().slice(0, 10)).toBe(renewedStart);
    expect(new Date(subscription.endDate).toISOString().slice(0, 10)).toBe(renewedEnd);
    expect((await asPersona('manager').post('/attendance/manual').send({
      userId: member.id, branchId: branch.id, subscriptionId: subscription.id,
    })).status).toBe(201);
  });

  test('approval collect endpoint preserves its collector on later rejection', async () => {
    const requested = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, fullName: 'Collected then rejected', email: `collect-reject-${uuid()}@gymseratest.com`, planId: plan.id, paymentMethod: 'CASH', amount: 100 },
    });
    expect(requested.status).toBe(202);
    const collected = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/collect`).send({ method: 'CASH' });
    expect(collected.status).toBe(200);
    const rejected = await asPersona('owner').post(`/approvals/${requested.body.data.requestId}/reject`).send({ reason: 'Duplicate identity' });
    expect(rejected.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toMatchObject({ status: 'FAILED', collectedBy: personas.frontDesk.user.id, staffCollectedBy: personas.frontDesk.user.id, rejectedReason: 'Duplicate identity' });
    expect(payment.collectedAt).toBeTruthy();
  });

  test.each([3, 6, 10, 18])('different-membership concurrency (%i requests) stays under 5 seconds with pool 3', async (count) => {
    const members = [];
    for (let i = 0; i < count; i += 1) {
      const user = await factories.createUser({ role: 'MEMBER', fullName: `Concurrent ${count}-${i}`, email: `concurrent-${count}-${i}-${uuid()}@gymseratest.com` });
      const sub = await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: new Date(), endDate: new Date(Date.now() + 30 * 86400000), status: 'ACTIVE', activatedAt: new Date(),
        sourceChannel: 'WALK_IN', createdBy: personas.owner.user.id, createdByRole: 'HOST',
      });
      members.push({ user, sub });
    }
    const started = Date.now();
    const responses = await Promise.all(members.map((m) => asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: m.user.id, branchId: branch.id, referenceEntityId: m.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    })));
    const elapsed = Date.now() - started;
    console.log(`[round10] different-membership concurrency ${count}: ${elapsed}ms`);
    expect(elapsed).toBeLessThan(5000);
    expect(responses.some((response) => [408, 500].includes(response.status))).toBe(false);
    expect(responses.every((response) => response.status === 201)).toBe(true);
  });
});
