const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { User, Notification } = require('../../src/models/platform');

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
  });

  afterAll(async () => { await teardownTestDatabases(); });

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
    expect(payment.notes).toBe(`approval_request:${requestId}`);
    expect(await h.tenant1.models.MemberSubscription.count({ where: { userId: personas.frontDesk.user.id } })).toBe(0);
    expect(await h.tenant1.models.AuditLog.count({ where: { action: 'payments.request_rejected', targetId: payment.id } })).toBe(1);
    expect(await Notification.count({ where: { userId: personas.owner.user.id, type: 'approval_payment_rejected' } })).toBeGreaterThan(0);
  });

  test('Add Member legacy uncollected request cancelled: terminal record has no collector', async () => {
    const email = `cancelled-never-created-${uuid()}@gymseratest.com`;
    const requested = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, fullName: 'Cancelled Never Created', email, planId: plan.id, paymentMethod: 'CASH', amount: 100 },
    });
    expect(requested.status).toBe(202);
    const cancelled = await asPersona('frontDesk').post(`/approvals/${requested.body.data.requestId}/cancel`).send({});
    expect(cancelled.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toMatchObject({ status: 'CANCELLED', collectedBy: null, collectedAt: null, rejectedReason: 'Request cancelled' });
    expect(await User.findOne({ where: { email } })).toBeNull();
  });

  test('assign-plan request rejected: request-linked terminal record and existing subscription unchanged', async () => {
    const requested = await asPersona('frontDesk').post('/actions/subscriptions.plan.change').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: subscription.id, newPlanId: plan.id, paymentMethod: 'BANK_TRANSFER', paymentCollected: true, amount: 100 },
    });
    expect(requested.status).toBe(202);
    const rejected = await asPersona('owner').post(`/approvals/${requested.body.data.requestId}/reject`).send({ reason: 'Plan not available' });
    expect(rejected.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment).toMatchObject({ status: 'FAILED', method: 'BANK_TRANSFER', collectedBy: personas.frontDesk.user.id, rejectedReason: 'Plan not available' });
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
    expect(payment).toMatchObject({ status: 'CANCELLED', collectedBy: null, collectedAt: null, rejectedReason: 'Request cancelled' });
  });
});
