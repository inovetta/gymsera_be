const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { UserGymMembership } = require('../../src/models/platform');
const { computeBusinessDate } = require('../../src/services/ledger.service');

describe('NEW-423 round 11 period identity HTTP matrix', () => {
  let h; let branch; let monthly; let longer; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const date = (value) => new Date(value).toISOString().slice(0, 10);
  const add = (value, months) => {
    const d = new Date(`${value}T00:00:00.000Z`);
    d.setUTCMonth(d.getUTCMonth() + months);
    return date(d);
  };
  const createExpired = async ({ days, prior, plan }) => {
    const user = await factories.createUser({ role: 'MEMBER', fullName: `R11 ${days} ${prior}`, email: `r11-${days}-${prior}-${uuid()}@gymseratest.com` });
    const end = new Date(Date.now() - days * 86400000);
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: new Date(end.getTime() - 30 * 86400000), endDate: end, status: 'EXPIRED', activatedAt: end,
      sourceChannel: 'WALK_IN', createdBy: personas.owner.user.id, createdByRole: 'HOST',
    });
    await UserGymMembership.create({ userId: user.id, organizationId: personas.owner.organizationId, businessId: branch.businessId, branchId: branch.id, subscriptionId: sub.id, businessName: 'R11 Gym', planName: plan.name, startDate: sub.startDate, endDate: sub.endDate, status: sub.status });
    if (prior) await h.tenant1.models.Payment.create({
      userId: user.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: plan.price,
      status: 'COMPLETED', verifiedBy: personas.owner.user.id, verifiedAt: end, collectedAt: end, collectedBy: personas.owner.user.id, businessDate: date(end),
    });
    return { user, sub };
  };
  const assertOnePeriod = async (f, response, months = 1, expectedStatus = 201) => {
    expect(response.status).toBe(expectedStatus);
    await f.sub.reload();
    const start = today();
    expect(f.sub.status).toBe('ACTIVE');
    expect(date(f.sub.startDate)).toBe(start);
    expect(date(f.sub.endDate)).toBe(add(start, months));
    const payments = await h.tenant1.models.Payment.findAll({ where: { referenceEntityId: f.sub.id, businessDate: start } });
    expect(payments).toHaveLength(1);
    const beforeVerify = [date(f.sub.startDate), date(f.sub.endDate)];
    const payment = payments[0];
    const verified = await asPersona('owner').post(`/payments/${payment.id}/verify`).send({});
    expect(verified.status).toBe(200);
    await f.sub.reload();
    expect([date(f.sub.startDate), date(f.sub.endDate)]).toEqual(beforeVerify);
  };

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    monthly = await h.tenant1.models.MembershipPlan.create({ id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'R11 Monthly', durationType: 'MONTHLY', durationValue: 1, price: 100, status: 'ACTIVE', isPublic: true });
    longer = await h.tenant1.models.MembershipPlan.create({ id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'R11 Quarterly', durationType: 'MONTHLY', durationValue: 3, price: 250, status: 'ACTIVE', isPublic: true });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });
  afterAll(async () => { await teardownTestDatabases(); });

  test.each([1, 35, 400])('expired %i days, prior verified payment: POST /payments with reference starts one monthly period', async (days) => {
    const f = await createExpired({ days, prior: true, plan: monthly });
    const response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100 });
    await assertOnePeriod(f, response);
  });

  test.each([1, 35, 400])('expired %i days, no prior payment: POST /payments without reference resolves one monthly period', async (days) => {
    const f = await createExpired({ days, prior: false, plan: monthly });
    const response = await asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({ userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100 });
    await assertOnePeriod(f, response);
  });

  const expandedCases = [1, 35, 400].flatMap((days) => [false, true].flatMap((prior) => [
      ['payments_ref', 'monthly', 1], ['payments_no_ref', 'monthly', 1], ['cms_body', 'monthly', 1],
      ['action_collect', 'monthly', 1], ['batch_collect', 'monthly', 1], ['payments_ref_longer', 'longer', 3],
    ].map(([route, planKey, months]) => ({ days, prior, route, planKey, months }))));

  test.each(expandedCases)('expired $days days / prior=$prior / $route uses exactly one current period', async ({ days, prior, route, planKey, months }) => {
    const plan = planKey === 'longer' ? longer : monthly;
    const f = await createExpired({ days, prior, plan });
    let response;
    if (route === 'action_collect' || route === 'batch_collect') {
      const pending = await h.tenant1.models.Payment.create({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: plan.price, status: 'PENDING', businessDate: today() });
      response = route === 'action_collect'
        ? await asPersona('frontDesk').post(`/payments/${pending.id}/action`).send({ action: 'collect', method: 'CASH' })
        : await asPersona('frontDesk').post('/payments/collection-action').send({ paymentIds: [pending.id], method: 'CASH' });
    } else {
      response = await asPersona(route === 'payments_ref' || route === 'payments_ref_longer' ? 'frontDesk' : 'frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
        userId: f.user.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: plan.price,
        ...(route === 'payments_ref' || route === 'payments_ref_longer' ? { referenceEntityId: f.sub.id } : {}),
      });
    }
    await assertOnePeriod(f, response, months, route === 'action_collect' || route === 'batch_collect' ? 200 : 201);
  });

  test('expired member action collect applies its own renewal exactly once', async () => {
    const f = await createExpired({ days: 35, prior: true, plan: monthly });
    const pending = await h.tenant1.models.Payment.create({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: monthly.id }), businessDate: today() });
    const response = await asPersona('frontDesk').post(`/payments/${pending.id}/action`).send({ action: 'collect', method: 'CASH' });
    await assertOnePeriod(f, { ...response, status: 201 });
  });

  test('early renewal accepts one payment for the queued period only', async () => {
    const user = await factories.createUser({ role: 'MEMBER', fullName: 'R11 Early', email: `r11-early-${uuid()}@gymseratest.com` });
    const end = new Date(Date.now() + 30 * 86400000);
    const sub = await h.tenant1.models.MemberSubscription.create({ id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: monthly.id, startDate: new Date(), endDate: end, status: 'ACTIVE', activatedAt: new Date(), sourceChannel: 'WALK_IN', createdBy: personas.owner.user.id, createdByRole: 'HOST' });
    await UserGymMembership.create({ userId: user.id, organizationId: personas.owner.organizationId, businessId: branch.businessId, branchId: branch.id, subscriptionId: sub.id, businessName: 'R11 Gym', planName: monthly.name, startDate: sub.startDate, endDate: sub.endDate, status: sub.status });
    const renewed = await asPersona('owner').post('/actions/subscriptions.create').send({ branchId: branch.id, payload: { branchId: branch.id, subscriptionId: sub.id, memberUserId: user.id } });
    expect([200, 201]).toContain(renewed.status);
    await sub.reload();
    const expected = [date(sub.startDate), date(sub.endDate)];
    const responses = [];
    for (let i = 0; i < 3; i += 1) responses.push(await asPersona(i === 0 ? 'owner' : 'frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({ userId: user.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100 }));
    expect(responses[0].status).toBe(201);
    expect(responses[1].status).toBe(409);
    expect(responses[2].status).toBe(409);
    expect(responses[1].body.error?.details?.paymentId || responses[1].body.details?.paymentId).toBeTruthy();
    await sub.reload();
    expect([date(sub.startDate), date(sub.endDate)]).toEqual(expected);
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: sub.id } })).toBe(1);
  });

  test.each([6, 18])('pool-3 open-payment burst: %i memberships finish without timeout or partial writes', async (count) => {
    const members = [];
    for (let i = 0; i < count; i += 1) {
      const f = await createExpired({ days: 1, prior: false, plan: monthly });
      await f.sub.update({ status: 'PENDING', startDate: today(), endDate: add(today(), 1) });
      await h.tenant1.models.Payment.create({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: monthly.price, status: 'PENDING', businessDate: today() });
      members.push(f);
    }
    const started = Date.now();
    const responses = await Promise.all(members.flatMap((f) => [0, 1, 2].map(() => asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: monthly.price }))));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(responses.some((response) => [408, 500].includes(response.status))).toBe(false);
    for (const f of members) {
      const payments = await h.tenant1.models.Payment.findAll({ where: { referenceEntityId: f.sub.id } });
      expect(payments).toHaveLength(1);
      expect(payments[0].status).toBe('STAFF_COLLECTED');
      await f.sub.reload();
      expect(f.sub.status).toBe('ACTIVE');
      expect(date(f.sub.startDate)).toBe(today());
      expect(date(f.sub.endDate)).toBe(add(today(), 1));
      const index = await UserGymMembership.findOne({ where: { subscriptionId: f.sub.id } });
      expect(index.status).toBe('ACTIVE');
      expect(date(index.startDate)).toBe(today());
      expect(date(index.endDate)).toBe(add(today(), 1));
    }
  });

  test.each([6, 18])('pool-3 expired no-renewal burst: %i members start one period today', async (count) => {
    const members = [];
    for (let i = 0; i < count; i += 1) members.push(await createExpired({ days: 371, prior: true, plan: monthly }));
    const started = Date.now();
    const responses = await Promise.all(members.map((f) => asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({ userId: f.user.id, branchId: branch.id, referenceEntityId: f.sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: monthly.price })));
    expect(Date.now() - started).toBeLessThan(5000);
    expect(responses.every((response) => response.status === 201)).toBe(true);
    for (const f of members) {
      const payments = await h.tenant1.models.Payment.findAll({ where: { referenceEntityId: f.sub.id } });
      expect(payments).toHaveLength(2);
      await f.sub.reload();
      expect(date(f.sub.startDate)).toBe(today());
      expect(date(f.sub.endDate)).toBe(add(today(), 1));
      const index = await UserGymMembership.findOne({ where: { subscriptionId: f.sub.id } });
      expect(date(index.startDate)).toBe(today());
      expect(date(index.endDate)).toBe(add(today(), 1));
    }
  });

  test('rejected renewal request keeps requested member name and notifies the requester and manager', async () => {
    const f = await createExpired({ days: 35, prior: false, plan: monthly });
    const requested = await asPersona('frontDesk').post('/actions/subscriptions.create').send({
      branchId: branch.id,
      payload: {
        branchId: branch.id, memberUserId: f.user.id, subscriptionId: f.sub.id,
        paymentMethod: 'CASH', paymentCollected: true, amount: 100,
      },
    });
    expect(requested.status).toBe(202);
    const rejected = await asPersona('owner').post(`/approvals/${requested.body.data.requestId}/reject`).send({ reason: 'Member identity check failed' });
    expect(rejected.status).toBe(200);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: requested.body.data.requestId } });
    expect(payment.notes).toContain(f.user.fullName);
    const frontDeskNotifications = await asPersona('frontDesk').get('/notifications');
    expect(frontDeskNotifications.status).toBe(200);
    expect(frontDeskNotifications.body.data.notifications.some((n) => n.type === 'approval_rejected' || n.type === 'approval_payment_rejected')).toBe(true);
    const managerNotifications = await asPersona('manager').get('/notifications');
    expect(managerNotifications.status).toBe(200);
    expect(managerNotifications.body.data.notifications.some((n) => n.type === 'approval_payment_rejected')).toBe(true);
  });
});
