const request = require('supertest');
const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { makeBranchLive } = require('../harness/factories');
const { signToken } = require('../../src/utils/jwt.utils');
const { personaManager } = require('../harness/personas');
const { computeBusinessDate } = require('../../src/services/ledger.service');

describe('NEW-423 round 12 exact Helper A+B HTTP reproductions', () => {
  let h; let branch; let plan; let personas;
  const api = () => personaManager.server;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const day = (v) => new Date(v).toISOString().slice(0, 10);
  const plusMonth = (v) => {
    const d = new Date(`${v}T00:00:00.000Z`);
    d.setUTCMonth(d.getUTCMonth() + 1);
    return d.toISOString().slice(0, 10);
  };
  const memberAuth = (user) => signToken({ sub: user.id, id: user.id, email: user.email, role: 'MEMBER', isVerified: true });

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    await makeBranchLive(h.tenant1, branch.id);
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'Round 12 Monthly',
      price: 3000, joiningFee: 0, securityFee: 0, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });
  afterAll(async () => { await teardownTestDatabases(); });

  const helperAB = async (endDate) => {
    const user = await factories.createUser({ role: 'MEMBER', fullName: `Exact Helper ${uuid()}`, email: `r12-helper-${uuid()}@gymseratest.com` });
    const memberToken = memberAuth(user);
    const subscribed = await request(api()).post('/api/v1/subscriptions').set('Authorization', `Bearer ${memberToken}`).send({
      planId: plan.id, businessId: branch.businessId, branchId: branch.id,
    });
    if (subscribed.status !== 201) throw new Error(`subscription response ${subscribed.status}: ${JSON.stringify(subscribed.body)}`);
    const subscriptionId = subscribed.body.data.subscription.id;
    const originalPaymentId = subscribed.body.data.payment.id;
    expect(subscribed.body.data.payment.status).toBe('PENDING');

    const collected = await asPersona('frontDesk').post(`/payments/${originalPaymentId}/action`).send({ action: 'collect', method: 'CASH' });
    expect(collected.status).toBe(200);
    const verified = await asPersona('owner').post(`/payments/${originalPaymentId}/action`).send({ action: 'verify' });
    expect(verified.status).toBe(200);

    await h.tenant1.sequelize.query(
      'UPDATE payments SET created_at=DATE_SUB(created_at, INTERVAL 400 DAY), business_date=DATE_SUB(business_date, INTERVAL 400 DAY) WHERE id=?',
      { replacements: [originalPaymentId] },
    );
    await h.tenant1.sequelize.query(
      'UPDATE member_subscriptions SET status=\'EXPIRED\', start_date=\'2025-11-01\', end_date=? WHERE id=?',
      { replacements: [endDate, subscriptionId] },
    );
    const sub = await h.tenant1.models.MemberSubscription.findByPk(subscriptionId);
    const oldPayment = await h.tenant1.models.Payment.findByPk(originalPaymentId);
    expect(sub.status).toBe('EXPIRED');
    expect(day(sub.endDate)).toBe(endDate);
    expect(oldPayment.status).toBe('COMPLETED');
    expect(oldPayment.pendingChangeJson).toBeNull();
    return { user, memberToken, subscriptionId, originalPaymentId };
  };

  const assertNewPeriod = async (subscriptionId, paymentId = null) => {
    const sub = await h.tenant1.models.MemberSubscription.findByPk(subscriptionId);
    expect(sub.status).toBe('ACTIVE');
    expect(day(sub.startDate)).toBe(today());
    expect(day(sub.endDate)).toBe(plusMonth(today()));
    if (paymentId) {
      const payment = await h.tenant1.models.Payment.findByPk(paymentId);
      expect(payment.pendingChangeJson).toBeNull();
    }
    return sub;
  };

  test.each(['2025-12-01', '2026-02-01'])('bug 1 direct payment exact Helper A+B, end %s', async (endDate) => {
    const f = await helperAB(endDate);
    const recorded = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.subscriptionId, method: 'CASH', amount: 3000,
    });
    expect(recorded.status).toBe(201);
    const newPaymentId = recorded.body.data.payment.id;
    await assertNewPeriod(f.subscriptionId, newPaymentId);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.subscriptionId } })).toBe(2);
    expect((await asPersona('owner').post(`/payments/${newPaymentId}/action`).send({ action: 'verify' })).status).toBe(200);
    await assertNewPeriod(f.subscriptionId, newPaymentId);
    expect((await asPersona('frontDesk').post('/attendance/manual').send({ userId: f.user.id, branchId: branch.id, subscriptionId: f.subscriptionId })).status).toBe(201);
  });

  test('bug 1 CMS body without referenceEntityId exact Helper A+B', async () => {
    const f = await helperAB('2025-12-01');
    const recorded = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 3000,
    });
    expect(recorded.status).toBe(201);
    await assertNewPeriod(f.subscriptionId, recorded.body.data.payment.id);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.subscriptionId } })).toBe(2);
  });

  test('bug 2 member renewal then action collect exact Helper A+B', async () => {
    const f = await helperAB('2025-12-01');
    const renewal = await request(api()).post(`/api/v1/subscriptions/${f.subscriptionId}/renew`).set('Authorization', `Bearer ${f.memberToken}`).send({});
    expect(renewal.status).toBe(200);
    const renewalPayment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: f.subscriptionId, status: 'PENDING' }, order: [['createdAt', 'DESC']] });
    expect(renewalPayment).toBeTruthy();
    expect(JSON.parse(renewalPayment.pendingChangeJson)).toEqual(expect.objectContaining({ type: 'RENEW' }));
    expect((await asPersona('frontDesk').post(`/payments/${renewalPayment.id}/action`).send({ action: 'collect', method: 'CASH' })).status).toBe(200);
    await assertNewPeriod(f.subscriptionId, renewalPayment.id);
    expect((await asPersona('owner').post(`/payments/${renewalPayment.id}/action`).send({ action: 'verify' })).status).toBe(200);
    expect((await asPersona('owner').post(`/payments/${renewalPayment.id}/action`).send({ action: 'verify' })).status).toBe(409);
    await assertNewPeriod(f.subscriptionId, renewalPayment.id);
  });
});
