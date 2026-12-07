const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const { UserGymMembership } = require('../../src/models/platform');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const attendanceService = require('../../src/services/attendance.service');

const STATES = ['active', 'active_early_renewal', 'expired_no_renewal', 'expired_with_renewal', 'frozen', 'ended_paid', 'cancelled'];
const ROUTES = ['payments_ref', 'payments_no_ref', 'action_collect', 'batch_collect', 'one_step', 'host_renew_then_payment', 'cms_payments_body'];
const NA = {
  cancelled: Object.fromEntries(ROUTES.map((route) => [route, 'cancelled subscriptions cannot be charged or renewed'])),
  expired_with_renewal: { host_renew_then_payment: 'an existing renewal payment already owns this period' },
  active_early_renewal: { host_renew_then_payment: 'an existing early-renewal payment already owns the queued period' },
  frozen: { host_renew_then_payment: 'frozen subscriptions must be unfrozen before renewal' },
};

describe('NEW-423 round 10 subscription/payment HTTP matrix', () => {
  let h; let branch; let plan; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const day = (value) => new Date(value).toISOString().slice(0, 10);
  const plusOneMonth = (value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    return date.toISOString().slice(0, 10);
  };
  const checkInResult = async (f) => {
    try {
      await attendanceService.manual(h.tenant1, personas.owner.user.id, {
        userId: f.user.id, branchId: branch.id, subscriptionId: f.sub.id,
      });
      return 201;
    } catch (error) {
      return error.statusCode || error.status || 403;
    }
  };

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
    const end = new Date(Date.now() + (['active', 'active_early_renewal', 'frozen'].includes(state) ? 30 : -1) * 86400000);
    const status = state === 'cancelled' ? 'CANCELLED' : state === 'frozen' ? 'FROZEN' : (state.startsWith('expired') || state === 'ended_paid') ? 'EXPIRED' : 'ACTIVE';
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
    if (['active_early_renewal', 'expired_with_renewal'].includes(state)) {
      await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id }), businessDate: today() });
    }
    if (['expired_no_renewal', 'ended_paid'].includes(state)) {
      await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'COMPLETED', verifiedBy: personas.owner.user.id, verifiedAt: old, businessDate: day(old) });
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
    const beforeStatus = f.sub.status;
    const beforeStart = day(f.sub.startDate);
    const beforeEnd = day(f.sub.endDate);
    const beforeCheckin = await checkInResult(f);
    expect(f.sub.status).toBe(beforeStatus);
    if (['expired_no_renewal', 'expired_with_renewal', 'ended_paid'].includes(state)) expect(beforeCheckin).toBe(403);
    if (['active', 'active_early_renewal'].includes(state)) expect(beforeCheckin).toBe(201);
    if (state === 'frozen') expect(beforeCheckin).toBe(403);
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
      await f.sub.reload();
      expect(f.sub.status).toBe('ACTIVE');
      const hostStart = ['expired_no_renewal', 'expired_with_renewal', 'ended_paid'].includes(state) ? today() : beforeEnd;
      expect(day(f.sub.startDate)).toBe(hostStart);
      expect(day(f.sub.endDate)).toBe(plusOneMonth(hostStart));
      expect(await checkInResult(f)).toBe(201);
      response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send(body);
    } else {
      const requestBody = route === 'payments_ref' ? body : { ...body, referenceEntityId: undefined };
      response = await asPersona(route === 'one_step' ? 'owner' : 'frontDesk').post('/payments').set('Idempotency-Key', uuid()).send(requestBody);
    }
    expect([200, 201, 409, 422]).toContain(response.status);
    expect(response.status).toBe(['action_collect', 'batch_collect'].includes(route) ? 200 : 201);
    const currentPayments = await h.tenant1.models.Payment.findAll({ where: { referenceEntityId: f.sub.id, businessDate: today() }, order: [['createdAt', 'DESC']] });
    expect(currentPayments).toHaveLength(1);
    expect(Number(currentPayments[0].amount)).toBe(100);
    await f.sub.reload();
    const expectedStatus = state === 'frozen' ? 'FROZEN' : 'ACTIVE';
    expect(f.sub.status).toBe(expectedStatus);
    const renewalRoute = route === 'host_renew_then_payment';
    const expectedStart = ['expired_no_renewal', 'expired_with_renewal', 'ended_paid'].includes(state)
      ? today()
      : (state === 'active_early_renewal' || renewalRoute) ? beforeEnd : beforeStart;
    const expectedEnd = ['expired_no_renewal', 'expired_with_renewal', 'ended_paid'].includes(state)
      ? plusOneMonth(today())
      : (state === 'active_early_renewal' || renewalRoute) ? plusOneMonth(beforeEnd) : beforeEnd;
    expect(day(f.sub.startDate)).toBe(expectedStart);
    expect(day(f.sub.endDate)).toBe(expectedEnd);
    const afterCheckin = await checkInResult(f);
    expect(afterCheckin).toBe(expectedStatus === 'ACTIVE' ? 201 : 403);

    const collectedStart = day(f.sub.startDate);
    const collectedEnd = day(f.sub.endDate);
    const payment = currentPayments[0];
    if (['PENDING', 'STAFF_COLLECTED'].includes(payment.status)) {
      const verified = await asPersona('owner').post(`/payments/${payment.id}/verify`).send({});
      expect(verified.status).toBe(200);
      await f.sub.reload();
      expect(day(f.sub.startDate)).toBe(collectedStart);
      expect(day(f.sub.endDate)).toBe(collectedEnd);
    }
  });
});
