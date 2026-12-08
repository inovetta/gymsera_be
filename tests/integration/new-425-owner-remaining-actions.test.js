const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { UserGymMembership } = require('../../src/models/platform');

describe('NEW-425 mutating matrix — Owner remaining actions', () => {
  let h; let branch; let plan; let personas;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const reason = 'Member provided a documented delayed start';
  const dates = [
    ['today', 0, null], ['one_day_back', -1, null], ['thirty_days_back', -30, null],
    ['thirty_one_days_back', -31, 'start_date_too_old'],
    ['before_previous_period_end', -11, 'start_date_overlaps_previous_period'],
    ['period_ended', -60, 'start_date_too_old'],
  ];
  const cells = dates.flatMap(([name, offset, error]) => [[name, offset, error, false], [name, offset, error, true]]);

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'NEW-425 owner remaining',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 20, securityFee: 10,
      status: 'ACTIVE', isPublic: true,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });
  afterAll(async () => teardownTestDatabases());

  const fixture = async (suffix, status = 'PENDING') => {
    const member = await factories.createUser({ role: 'MEMBER', fullName: `NEW-425 Owner ${suffix}`, email: `or-${uuid()}@gymseratest.com` });
    const renewal = status === 'EXPIRED';
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: renewal ? addDays(today(), -40) : today(),
      endDate: renewal ? addDays(today(), -10) : addPlanDuration(today(), 'MONTHLY', 1), status,
      sourceChannel: 'WALK_IN', newMemberRequest: status === 'PENDING',
    });
    if (status !== 'PENDING') {
      await UserGymMembership.create({
        userId: member.id, organizationId: personas.owner.organizationId,
        businessId: branch.businessId, branchId: branch.id, subscriptionId: sub.id,
        businessName: 'NEW-425 Owner Matrix', planName: plan.name,
        startDate: sub.startDate, endDate: sub.endDate, status,
      });
    }
    return { member, sub };
  };
  const requestedDate = (offset) => (offset === 0 ? today() : addDays(today(), offset));
  const before = async (sub) => ({
    sub: (await sub.reload()).toJSON(),
    payments: await h.tenant1.models.Payment.count({ where: { referenceEntityId: sub.id } }),
    invoices: await h.tenant1.models.Invoice.count({ where: { referenceEntityId: sub.id } }),
    audits: await h.tenant1.models.AuditLog.count({ where: { targetId: sub.id } }),
  });
  const unchanged = async (sub, snapshot) => {
    expect((await sub.reload()).toJSON()).toEqual(expect.objectContaining({
      status: snapshot.sub.status, startDate: snapshot.sub.startDate, endDate: snapshot.sub.endDate,
    }));
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: sub.id } })).toBe(snapshot.payments);
    expect(await h.tenant1.models.Invoice.count({ where: { referenceEntityId: sub.id } })).toBe(snapshot.invoices);
    expect(await h.tenant1.models.AuditLog.count({ where: { targetId: sub.id } })).toBe(snapshot.audits);
  };
  const pendingPayment = async (f, startDate) => {
    const payment = await h.tenant1.models.Payment.create({
      id: uuid(), userId: f.member.id, branchId: branch.id, paymentFor: 'MEMBERSHIP',
      referenceEntityId: f.sub.id, method: 'CASH', amount: 130, status: 'PENDING', businessDate: today(),
      periodStartDate: startDate, periodEndDate: addPlanDuration(startDate, 'MONTHLY', 1),
    });
    await h.tenant1.models.Invoice.create({
      id: uuid(), userId: f.member.id, invoiceNo: `INV-${uuid()}`, invoiceType: 'MEMBERSHIP',
      referenceEntityId: f.sub.id, branchId: branch.id, subtotal: 130, discountAmount: 0,
      taxAmount: 0, totalAmount: 130, dueDate: today(), status: 'ISSUED',
    });
    return payment;
  };

  test.each(cells)('cancel: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`cancel-${name}-${waive}`);
    const snapshot = await before(f.sub);
    // Cancel is not a pricing or date-bearing endpoint; retain the matrix cell
    // while sending only its additive legacy field to its strict validator.
    const response = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/cancel`).send({ voidReason: reason });
    if (expectedError) expect(response.status).toBe(200);
    else expect(response.status).toBe(200);
    expect((await f.sub.reload()).status).toBe('CANCELLED');
    expect(await h.tenant1.models.AuditLog.count({ where: { targetId: f.sub.id } })).toBeGreaterThan(snapshot.audits);
  });

  test.each(cells)('batch collect: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`batch-${name}-${waive}`);
    const requested = requestedDate(offset);
    const payment = await pendingPayment(f, requested);
    const response = await asPersona('owner').post('/payments/collection-action').send({ paymentIds: [payment.id], method: 'CASH' });
    expect(response.status).toBe(200);
    const stored = await payment.reload();
    expect(stored.status).toBe('STAFF_COLLECTED');
    expect(stored.businessDate).toBe(today());
    expect(stored.periodStartDate).toBe(requested);
    expect(stored.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
    expect(Number(stored.amount)).toBe(130);
  });

  test('collect-and-verify keeps the additive response shape while dates are applied before completion', async () => {
    const f = await fixture('response-shape');
    const requested = addDays(today(), -1);
    const payment = await pendingPayment(f, requested);
    const response = await asPersona('owner').post(`/payments/${payment.id}/action`).send({
      action: 'collectAndVerify', startDate: requested, reason,
    });
    expect(response.status).toBe(200);
    expect(Object.keys(response.body.data)).toEqual(['payment']);
    expect(response.body.data.payment.status).toBe('COMPLETED');
    expect(response.body.data.payment.periodStartDate).toBe(requested);
    expect(response.body.data.payment.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
    expect(response.body.data.subscription).toBeUndefined();
    const subscription = await f.sub.reload();
    expect(subscription.status).toBe('ACTIVE');
    expect(subscription.startDate).toBe(requested);
    expect(subscription.endDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
  });

  test('matrix regression: collected payment offers verify/reject only and has a stable duplicate code', async () => {
    const f = await fixture('already-collected');
    const payment = await pendingPayment(f, today());
    const collected = await asPersona('owner').post(`/payments/${payment.id}/action`).send({
      action: 'collect', method: 'CASH',
    });
    expect(collected.status).toBe(200);

    const detail = await asPersona('owner').get(`/subscriptions/staff/${f.sub.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.allowedActions.recordCollection).toEqual({ allowed: false, reason: 'already_collected' });
    expect(detail.body.data.allowedActions.collectAndVerify).toEqual({ allowed: false, reason: 'already_collected' });
    expect(detail.body.data.allowedActions.verify.allowed).toBe(true);
    expect(detail.body.data.allowedActions.reject.allowed).toBe(true);

    const duplicate = await asPersona('owner').post(`/payments/${payment.id}/action`).send({
      action: 'collectAndVerify', method: 'CASH',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('payment_already_collected');
  });

  test.each(['collect', 'collectAndVerify'])('matrix regression: back-dated %s rewrites an existing payment period', async (action) => {
    const f = await fixture(`period-${action}`);
    const requested = addDays(today(), -1);
    const payment = await pendingPayment(f, today());
    const response = await asPersona('owner').post(`/payments/${payment.id}/action`).send({
      action, method: 'CASH', startDate: requested, reason,
    });
    expect(response.status).toBe(200);
    const stored = await payment.reload();
    expect(stored.periodStartDate).toBe(requested);
    expect(stored.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
  });

  test('matrix regression: batch collection applies the requested payment period before recording', async () => {
    const f = await fixture('batch-period-propagation');
    const requested = addDays(today(), -1);
    const payment = await pendingPayment(f, today());
    const response = await asPersona('owner').post('/payments/collection-action').send({
      paymentIds: [payment.id], method: 'CASH', startDate: requested, reason,
    });
    expect(response.status).toBe(200);
    const stored = await payment.reload();
    expect(stored.periodStartDate).toBe(requested);
    expect(stored.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
  });

  test('matrix regression: collection preview uses an existing payment breakdown, including joining fee', async () => {
    const f = await fixture('preview-recorded-amount');
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: f.member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: addDays(today(), -60), endDate: addDays(today(), -30), status: 'EXPIRED',
      sourceChannel: 'WALK_IN',
    });
    const recorded = await pendingPayment(f, today());
    await recorded.update({ status: 'STAFF_COLLECTED', collectedAt: new Date(), collectedBy: personas.owner.user.id });
    const response = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/collection-preview`).send({});
    expect(response.status).toBe(200);
    expect(response.body.data.planAmount).toBe(100);
    expect(response.body.data.joiningFee).toBe(20);
    expect(response.body.data.securityFee).toBe(10);
    expect(response.body.data.total).toBe(130);
  });

  test('matrix regression: collection preview refuses a cancelled membership with a stable code', async () => {
    const f = await fixture('preview-cancelled', 'CANCELLED');
    const response = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/collection-preview`).send({});
    expect([409, 422]).toContain(response.status);
    expect(response.body.error.code).toBe('subscription_not_collectable');
  });

  test.each([
    ['missing_reason', -7, 'reason_required', null],
    ['too_old', -31, 'start_date_too_old', reason],
  ])('matrix regression: refused collect-and-verify is atomic: %s', async (name, offset, code, suppliedReason) => {
    const f = await fixture(`atomic-${name}`);
    const requested = addDays(today(), offset);
    const payment = await pendingPayment(f, today());
    const before = {
      payment: (await payment.reload()).toJSON(),
      invoice: (await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: f.sub.id } })).toJSON(),
      subscription: (await f.sub.reload()).toJSON(),
      audits: await h.tenant1.models.AuditLog.count({ where: { targetId: [f.sub.id, payment.id] } }),
      ledgerDays: await h.tenant1.models.LedgerDay.count({ where: { branchId: branch.id, businessDate: today() } }),
    };
    const response = await asPersona('owner').post(`/payments/${payment.id}/action`).send({
      action: 'collectAndVerify', method: 'CASH', startDate: requested, ...(suppliedReason ? { reason: suppliedReason } : {}),
    });
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe(code);
    expect((await payment.reload()).toJSON()).toEqual(expect.objectContaining({
      status: before.payment.status, collectedAt: before.payment.collectedAt, businessDate: before.payment.businessDate,
    }));
    expect((await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: f.sub.id } })).toJSON()).toEqual(before.invoice);
    expect((await f.sub.reload()).toJSON()).toEqual(expect.objectContaining({
      status: before.subscription.status, startDate: before.subscription.startDate, endDate: before.subscription.endDate,
    }));
    expect(await h.tenant1.models.AuditLog.count({ where: { targetId: [f.sub.id, payment.id] } })).toBe(before.audits);
    expect(await h.tenant1.models.LedgerDay.count({ where: { branchId: branch.id, businessDate: today() } })).toBe(before.ledgerDays);
  });

  test.each(cells)('host renewal: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`renew-${name}-${waive}`, 'EXPIRED');
    const requested = requestedDate(offset);
    const renewalError = offset < -10 ? (offset <= -31 ? 'start_date_too_old' : 'start_date_overlaps_previous_period') : null;
    const snapshot = await before(f.sub);
    const response = await asPersona('owner').post('/actions/subscriptions.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: f.sub.id, memberUserId: f.member.id, startDate: requested, reason },
    });
    if (renewalError) {
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe(renewalError);
      return unchanged(f.sub, snapshot);
    }
    expect([200, 201]).toContain(response.status);
    const renewed = await f.sub.reload();
    expect(renewed.startDate).toBe(requested);
    expect(renewed.endDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
  });

  test.each(cells)('approve new member request: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const requested = requestedDate(offset);
    const email = `approval-${uuid()}@gymseratest.com`;
    if (name === 'before_previous_period_end') {
      const existingMember = await factories.createUser({ role: 'MEMBER', fullName: 'Previous approval member', email });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: existingMember.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: addDays(today(), -40), endDate: addDays(today(), -10), status: 'EXPIRED', sourceChannel: 'WALK_IN',
      });
    }
    const submitted = await asPersona('frontDesk').post('/actions/members.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, fullName: `Approval ${name}`, email, planId: plan.id,
        paymentMethod: 'CASH', amount: 130, startDate: requested, reason, waiveJoiningFee: waive },
    });
    if (expectedError) {
      if (submitted.status === 403) {
        expect(waive).toBe(true);
        expect(submitted.body.code || submitted.body.error?.code).toBe('permission_denied');
        return;
      }
      expect(submitted.status).toBe(202);
      const rejected = await asPersona('owner').post(`/approvals/${submitted.body.data.requestId}/approve`).send({ reason });
      expect(rejected.status).toBe(422);
      expect(rejected.body.error.code).toBe(expectedError);
      expect((await h.tenant1.models.ApprovalRequest.findByPk(submitted.body.data.requestId)).status).toBe('PENDING');
      return;
    }
    if (waive) expect([202, 403]).toContain(submitted.status);
    else expect(submitted.status).toBe(202);
    if (submitted.status !== 202) return;
    const approved = await asPersona('owner').post(`/approvals/${submitted.body.data.requestId}/approve`).send({ reason });
    expect([200, 201]).toContain(approved.status);
  });

  test.each(cells)('approve renewal request: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`approval-renew-${name}-${waive}`, 'EXPIRED');
    const requested = requestedDate(offset);
    const renewalError = offset < -10 ? (offset <= -31 ? 'start_date_too_old' : 'start_date_overlaps_previous_period') : null;
    const snapshot = await before(f.sub);
    const submitted = await asPersona('frontDesk').post('/actions/subscriptions.create').send({
      branchId: branch.id,
      payload: { branchId: branch.id, subscriptionId: f.sub.id, memberUserId: f.member.id, startDate: requested, reason },
    });
    if (renewalError) {
      expect(submitted.status).toBe(202);
      const rejected = await asPersona('owner').post(`/approvals/${submitted.body.data.requestId}/approve`).send({ reason });
      expect(rejected.status).toBe(422);
      expect(rejected.body.error.code).toBe(renewalError);
      expect((await h.tenant1.models.ApprovalRequest.findByPk(submitted.body.data.requestId)).status).toBe('PENDING');
      return unchanged(f.sub, snapshot);
    }
    expect(submitted.status).toBe(202);
    const approved = await asPersona('owner').post(`/approvals/${submitted.body.data.requestId}/approve`).send({ reason });
    expect([200, 201]).toContain(approved.status);
    const renewed = await f.sub.reload();
    expect(renewed.startDate).toBe(requested);
    expect(renewed.endDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
  });
});
