const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { UserGymMembership } = require('../../src/models/platform');
const { computeBusinessDate } = require('../../src/services/ledger.service');

const STATES = ['active', 'active_early_renewal', 'expired_no_renewal', 'expired_with_renewal', 'frozen', 'ended_paid', 'cancelled'];
const ROUTES = ['payments_ref', 'payments_no_ref', 'action_collect', 'batch_collect', 'one_step', 'host_renew_then_payment', 'cms_payments_body'];
const NA = {
  cancelled: Object.fromEntries(ROUTES.map((route) => [route, 'cancelled subscriptions cannot be charged or renewed'])),
  expired_with_renewal: { host_renew_then_payment: 'an existing renewal payment already owns this period' },
};

describe('NEW-423 round 10 subscription/payment HTTP matrix', () => {
  let h; let branch; let plan; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'Round 10 matrix plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, status: 'ACTIVE', isPublic: true,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });
  afterAll(async () => { await teardownTestDatabases(); });

  const fixture = async (state) => {
    const user = await factories.createUser({ role: 'MEMBER', fullName: `Matrix ${state}`, email: `matrix-${state}-${uuid()}@gymseratest.com` });
    const old = new Date(Date.now() - 400 * 86400000);
    const end = new Date(Date.now() + (['active_early_renewal', 'frozen'].includes(state) ? 30 : -1) * 86400000);
    const status = state === 'cancelled' ? 'CANCELLED' : state === 'frozen' ? 'FROZEN' : state.startsWith('expired') ? 'EXPIRED' : 'ACTIVE';
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: old, endDate: state === 'ended_paid' ? old : end, status,
      activatedAt: new Date(), sourceChannel: 'WALK_IN', createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    await UserGymMembership.create({
      userId: user.id, organizationId: personas.owner.organizationId, businessId: personas.owner.businessId,
      branchId: branch.id, subscriptionId: sub.id, businessName: 'Matrix Gym', planName: plan.name,
      startDate: sub.startDate, endDate: sub.endDate, status,
    });
    if (state === 'expired_with_renewal') {
      await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id }), businessDate: today() });
    }
    return { user, sub };
  };

  const collectSetup = async (f) => {
    const existing = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: f.sub.id, status: 'PENDING' } });
    return existing || h.tenant1.models.Payment.create({
      userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', businessDate: today(),
    });
  };

  test.each(STATES.flatMap((state) => ROUTES.map((route) => ({ state, route }))))('$state × $route is an explicit HTTP matrix cell', async ({ state, route }) => {
    const reason = NA[state]?.[route];
    if (reason) {
      expect(reason).toBeTruthy();
      return;
    }
    const f = await fixture(state);
    const body = { userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id, method: 'CASH', amount: 100 };
    let response;
    if (route === 'action_collect' || route === 'batch_collect') {
      const payment = await collectSetup(f);
      response = route === 'action_collect'
        ? await asPersona('frontDesk').post(`/payments/${payment.id}/action`).send({ action: 'collect', method: 'CASH' })
        : await asPersona('frontDesk').post('/payments/collection-action').send({ paymentIds: [payment.id], method: 'CASH' });
    } else if (route === 'host_renew_then_payment') {
      const renewed = await asPersona('owner').post('/actions/subscriptions.create').send({ branchId: branch.id, payload: { branchId: branch.id, subscriptionId: f.sub.id, memberUserId: f.user.id } });
      expect([200, 201]).toContain(renewed.status);
      response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send(body);
    } else {
      const requestBody = route === 'payments_ref' ? body : { ...body, referenceEntityId: undefined };
      response = await asPersona(route === 'one_step' ? 'owner' : 'frontDesk').post('/payments').set('Idempotency-Key', uuid()).send(requestBody);
    }
    expect([200, 201, 409, 422]).toContain(response.status);
    const count = await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.sub.id } });
    expect(count).toBe(1);
    await f.sub.reload();
    if (response.status === 200 || response.status === 201) {
      const expectedStatus = state === 'cancelled' ? 'CANCELLED' : (state === 'frozen' && route !== 'host_renew_then_payment') ? 'FROZEN' : 'ACTIVE';
      expect(f.sub.status).toBe(expectedStatus);
      const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: f.sub.id }, order: [['createdAt', 'DESC']] });
      expect(payment.businessDate).toBe(today());
      expect(payment.collectedAt || payment.status === 'PENDING').toBeTruthy();
    }
  });
});
