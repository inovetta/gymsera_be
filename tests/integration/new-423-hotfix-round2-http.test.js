const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { computeBusinessDate } = require('../../src/services/ledger.service');

const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');

describe('NEW-423 round 2 HTTP payment and ledger safety', () => {
  let h;
  let branch;
  let plan;
  let personas;
  let n = 0;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id,
      name: 'Round 2 Plan', durationType: 'MONTHLY', durationValue: 1, price: 100,
      status: 'ACTIVE', isPublic: true,
    });
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const membership = async (status = 'PENDING') => {
    const user = await factories.createUser({
      role: 'MEMBER', fullName: `Round 2 Member ${++n}`, email: `round2-${n}@gymseratest.com`,
    });
    const subscription = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: today(), status, sourceChannel: 'WALK_IN',
      newMemberRequest: true, createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    return { user, subscription };
  };

  const payment = async (subscription, status, extra = {}) => h.tenant1.models.Payment.create({
    id: uuid(), userId: subscription.userId, branchId: branch.id,
    referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100,
    currency: 'PKR', status, businessDate: today(), createdBy: personas.owner.user.id,
    createdByRole: 'HOST', ...extra,
  });

  const postPayment = (persona, member, idempotencyKey = uuid(), extra = {}) => asPersona(persona)
    .post('/payments')
    .set('Idempotency-Key', idempotencyKey)
    .send({
      branchId: branch.id, userId: member.user.id, paymentFor: 'MEMBERSHIP',
      referenceEntityId: extra.referenceEntityId, method: 'CASH', amount: 100,
      idempotencyKey, ...extra,
    });

  test('front desk recording cash is collected, visible, and blocks close', async () => {
    const member = await membership();
    const recorded = await postPayment('frontDesk', member);
    expect(recorded.status).toBe(201);
    expect(recorded.body.data.payment.status).toBe('STAFF_COLLECTED');
    expect(recorded.body.data.payment.collectedBy).toBe(personas.frontDesk.user.id);
    expect(recorded.body.data.payment.collectedAt).toBeTruthy();

    const ledger = await asPersona('manager').get(`/ledger/day/${today()}?branchId=${branch.id}`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.data.totals.total).toBe(100);
    expect(ledger.body.data.totals.awaitingVerification.count).toBe(1);

    const close = await asPersona('owner').post('/actions/ledger.close', {
      branchId: branch.id, businessDate: today(),
    });
    expect(close.status).toBe(409);
    expect(close.body.code).toBe('unverified_payments_block_close');
  });

  test('owner payment is completed, while verification of legacy uncollected money collects it', async () => {
    const ownerMember = await membership('PENDING');
    const recorded = await postPayment('owner', ownerMember);
    expect(recorded.status).toBe(201);
    expect(recorded.body.data.payment.status).toBe('COMPLETED');
    expect(recorded.body.data.payment.collectedBy).toBe(personas.owner.user.id);
    expect(recorded.body.data.payment.verifiedBy).toBe(personas.owner.user.id);
    await ownerMember.subscription.reload();
    expect(ownerMember.subscription.status).toBe('ACTIVE');
    expect(ownerMember.subscription.activatedAt).toBeTruthy();

    const legacyMember = await membership('PENDING');
    const legacy = await payment(legacyMember.subscription, 'PENDING');
    const verified = await asPersona('owner').post(`/payments/${legacy.id}/action`, { action: 'verify' });
    expect(verified.status).toBe(200);
    expect(verified.body.data.payment.status).toBe('COMPLETED');
    expect(verified.body.data.payment.collectedBy).toBe(personas.owner.user.id);
    expect(verified.body.data.payment.collectedAt).toBeTruthy();
  });

  test('verify and reject require payments.verify, while collection remains record-only', async () => {
    const verifyMember = await membership();
    const verifyPaymentRow = await payment(verifyMember.subscription, 'PENDING');
    const deskVerify = await asPersona('frontDesk').post(`/payments/${verifyPaymentRow.id}/action`, { action: 'verify' });
    expect(deskVerify.status).toBe(403);

    const rejectMember = await membership();
    const rejectPayment = await payment(rejectMember.subscription, 'PENDING');
    const deskReject = await asPersona('frontDesk').post(`/payments/${rejectPayment.id}/action`, { action: 'reject' });
    expect(deskReject.status).toBe(403);

    const collected = await asPersona('frontDesk').post(`/payments/${verifyPaymentRow.id}/action`, { action: 'collect' });
    expect(collected.status).toBe(200);
  });

  test('duplicate membership requests refuse pending, collected, and already-verified payments', async () => {
    const pending = await membership();
    await payment(pending.subscription, 'PENDING');
    const pendingAgain = await postPayment('owner', pending, uuid(), { referenceEntityId: undefined });
    expect(pendingAgain.status).toBe(201);
    expect(pendingAgain.body.data.reused).toBe(true);
    expect(pendingAgain.body.data.payment.status).toBe('COMPLETED');

    const collected = await membership();
    const collectedRow = await payment(collected.subscription, 'STAFF_COLLECTED', {
      collectedAt: new Date(), collectedBy: personas.frontDesk.user.id, staffCollectedBy: personas.frontDesk.user.id,
    });
    const collectedAgain = await postPayment('owner', collected, uuid(), { referenceEntityId: collected.subscription.id });
    expect(collectedAgain.status).toBe(409);
    expect(collectedAgain.body.error?.details?.paymentId || collectedAgain.body.details?.paymentId).toBe(collectedRow.id);

    const active = await membership('ACTIVE');
    const verified = await payment(active.subscription, 'COMPLETED', {
      collectedAt: new Date(), collectedBy: personas.owner.user.id, verifiedAt: new Date(), verifiedBy: personas.owner.user.id,
    });
    const activeAgain = await postPayment('owner', active, uuid(), { referenceEntityId: active.subscription.id });
    expect(activeAgain.status).toBe(409);
    expect(activeAgain.body.error?.details?.paymentId || activeAgain.body.details?.paymentId).toBe(verified.id);
  });

  test('two simultaneous records create one payment and old no-open-payment flow still succeeds', async () => {
    const member = await membership();
    const responses = await Promise.all([
      postPayment('owner', member, uuid(), { referenceEntityId: member.subscription.id }),
      postPayment('owner', member, uuid(), { referenceEntityId: member.subscription.id }),
    ]);
    expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
    expect(responses.filter((response) => response.status === 409)).toHaveLength(1);
    expect(responses.find((response) => response.status === 409).body.error?.details?.paymentId
      || responses.find((response) => response.status === 409).body.details?.paymentId).toBeTruthy();
    expect(await h.tenant1.models.Payment.count({ where: { userId: member.user.id } })).toBe(1);

    const clean = await membership();
    const oldFlow = await postPayment('owner', clean, uuid(), { referenceEntityId: clean.subscription.id });
    expect(oldFlow.status).toBe(201);
  });
});
