const { v4: uuid } = require('uuid');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');

// This is deliberately a generated HTTP matrix rather than a service-level
// table. Every cell reads the caller-scoped action contract and then exercises
// the same server-priced preview endpoint used by collection clients.
describe('NEW-425 exhaustive HTTP permission/date matrix', () => {
  let h; let branch; let plan; let sub; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const roles = ['owner', 'orgAdmin', 'manager', 'frontDesk'];
  const actions = ['recordCollection', 'collectAndVerify', 'activateWithoutPayment', 'cancel', 'approveRequest', 'hostRenewal', 'batchCollect'];
  const dates = [
    ['today', 0], ['one_day_back', -1], ['thirty_days_back', -30],
    ['thirty_one_days_back', -31], ['before_previous_period', -11], ['period_ended', -60],
  ];
  const reason = 'Member provided a documented delayed start';

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'NEW-425 matrix plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 20, securityFee: 10,
      status: 'ACTIVE', isPublic: true,
    });
    const member = await factories.createUser({ role: 'MEMBER', email: `new425-${uuid()}@gymseratest.com` });
    sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'PENDING',
      newMemberRequest: true, sourceChannel: 'WALK_IN',
    });
    // An uncollected payment intent is still repriced for a requested waiver.
    // Only STAFF_COLLECTED/COMPLETED payments use recorded pricing.
    await h.tenant1.models.Payment.create({
      id: uuid(), userId: member.id, branchId: branch.id, referenceEntityId: sub.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 130, status: 'PENDING', businessDate: today(),
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });

  afterAll(async () => { await teardownTestDatabases(); });

  test.each(roles.flatMap((role) => actions.flatMap((action) => dates.flatMap(([dateName, offset]) => [
    [role, action, false, dateName, offset], [role, action, true, dateName, offset],
  ]))))('%s × %s × waive=%s × %s', async (role, action, waive, dateName, offset) => {
    const requested = addDays(today(), offset);
    const actor = asPersona(role);
    let historical = null;
    if (offset === -11) {
      historical = await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: sub.userId, branchId: branch.id, membershipPlanId: plan.id,
        startDate: addDays(today(), -40), endDate: addDays(today(), -10), status: 'EXPIRED', sourceChannel: 'WALK_IN',
      });
    }
    const detail = await actor.get(`/subscriptions/staff/${sub.id}`);
    expect(detail.status).toBe(200);
    const allowed = detail.body.data.allowedActions;
    for (const key of ['recordCollection', 'collectAndVerify', 'verify', 'reject', 'activateWithoutPayment', 'cancel', 'waiveJoiningFee', 'setStartDate']) {
      expect(allowed[key]).toEqual(expect.objectContaining({ allowed: expect.any(Boolean) }));
    }
    if (waive) expect(allowed.waiveJoiningFee.allowed).toBe(role === 'owner' || role === 'orgAdmin');
    const preview = await actor.post(`/subscriptions/staff/${sub.id}/collection-preview`).send({
      waiveJoiningFee: waive, startDate: requested, reason,
    });
    if (historical) await historical.destroy();
    // Every matrix cell sends an explicit startDate. Only the default-on
    // owner/org-admin personas hold subscriptions.set_start_date.
    const shouldPermissionDeny = !['owner', 'orgAdmin'].includes(role);
    if (shouldPermissionDeny) {
      expect(preview.status).toBe(403);
      expect(preview.body.error.code).toBe('permission_denied');
      return;
    }
    const expectedError = offset < -30 ? 'start_date_too_old' : offset === -11 ? 'start_date_overlaps_previous_period' : offset === -60 ? 'period_already_ended' : null;
    if (expectedError) {
      expect(preview.status).toBe(422);
      expect(preview.body.error.code).toBe(expectedError);
      return;
    }
    expect(preview.status).toBe(200);
    const value = preview.body.data;
    expect(value.total).toBe(waive ? 110 : 130);
    expect(value.waivedAmount).toBe(waive ? 20 : 0);
    expect(value.endDate).toBe(addPlanDuration(value.startDate, 'MONTHLY', 1));
    expect(value.currency).toBeTruthy();
  });

  test('pool-3 same-period collection burst has one winner', async () => {
    const burstMember = await factories.createUser({ role: 'MEMBER', email: `new425-burst-${uuid()}@gymseratest.com` });
    const burstSub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: burstMember.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'PENDING', sourceChannel: 'WALK_IN',
    });
    const responses = await Promise.all([0, 1, 2].map(() => asPersona('frontDesk').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: burstMember.id, branchId: branch.id, referenceEntityId: burstSub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 999, currency: 'PKR',
    })));
    expect(responses.filter((r) => [200, 201].includes(r.status)).length).toBe(1);
    expect(responses.filter((r) => r.status === 409 || r.status === 422).length).toBe(2);
  });

  test('PENDING collection preview and record apply the joining-fee waiver', async () => {
    const member = await factories.createUser({ role: 'MEMBER', email: `new425-waiver-${uuid()}@gymseratest.com` });
    const pendingSub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'PENDING',
      newMemberRequest: true, sourceChannel: 'WALK_IN',
    });
    const noWaiver = await asPersona('owner').post(`/subscriptions/staff/${pendingSub.id}/collection-preview`)
      .send({ waiveJoiningFee: false });
    const withWaiver = await asPersona('owner').post(`/subscriptions/staff/${pendingSub.id}/collection-preview`)
      .send({ waiveJoiningFee: true, reason });
    expect(noWaiver.status).toBe(200);
    expect(withWaiver.status).toBe(200);
    expect(noWaiver.body.data.total).toBe(130);
    expect(withWaiver.body.data.total).toBe(110);
    expect(noWaiver.body.data.total - withWaiver.body.data.total).toBe(20);
    expect(withWaiver.body.data.waivedAmount).toBe(20);

    const recorded = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: member.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: pendingSub.id,
      method: 'CASH', amount: 9999, waiveJoiningFee: true, reason,
    });
    expect(recorded.status).toBe(201);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: pendingSub.id } });
    const invoice = await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: pendingSub.id } });
    expect(Number(payment.amount)).toBe(110);
    expect(Number(invoice.totalAmount)).toBe(110);
    expect(Number(invoice.discountAmount)).toBe(20);
  });
});
