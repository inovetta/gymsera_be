const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories,
} = require('../harness');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');

/**
 * NEW-425 Owner slice. This is intentionally a real HTTP mutation matrix:
 * every case creates a new member/subscription and then exercises the server
 * endpoint, so a denied or invalid cell cannot be hidden by shared state.
 * Follow-up commits add the remaining caller roles.
 */
describe('NEW-425 mutating matrix — Owner', () => {
  let h; let personas; let branch; let plan;
  const reason = 'Member provided a documented delayed start';
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
  const dates = [
    ['today', 0, null],
    ['one_day_back', -1, null],
    ['thirty_days_back', -30, null],
    ['thirty_one_days_back', -31, 'start_date_too_old'],
    ['before_previous_period_end', -11, 'start_date_overlaps_previous_period'],
    ['period_ended', -60, 'start_date_too_old'],
  ];

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne({ where: { branchName: 'Downtown Main Branch' } });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id, name: 'NEW-425 owner matrix',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 20, securityFee: 10,
      status: 'ACTIVE', isPublic: true,
    });
    h.tenant1.sequelize.connectionManager.pool.max = 3;
  });

  afterAll(async () => { await teardownTestDatabases(); });

  const fixture = async (suffix) => {
    const member = await factories.createUser({
      role: 'MEMBER', fullName: `NEW-425 Owner ${suffix}`,
      email: `o-${uuid()}@gymseratest.com`,
    });
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1),
      status: 'PENDING', sourceChannel: 'WALK_IN', newMemberRequest: true,
    });
    return { member, sub };
  };

  const previousPeriod = async (member, sub) => h.tenant1.models.MemberSubscription.create({
    id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
    startDate: addDays(today(), -40), endDate: addDays(today(), -10), status: 'EXPIRED',
    sourceChannel: 'WALK_IN',
  }).then((row) => row);

  const preview = (sub, waive, startDate) => asPersona('owner')
    .post(`/subscriptions/staff/${sub.id}/collection-preview`)
    .send({ waiveJoiningFee: waive, startDate, reason });

  const assertPreviewError = async (sub, waive, startDate, code) => {
    const before = {
      subscription: (await sub.reload()).toJSON(),
      payments: await h.tenant1.models.Payment.count({ where: { referenceEntityId: sub.id } }),
      invoices: await h.tenant1.models.Invoice.count({ where: { referenceEntityId: sub.id } }),
      audits: await h.tenant1.models.AuditLog.count({ where: { targetId: sub.id } }),
    };
    const response = await preview(sub, waive, startDate);
    expect(response.status).toBe(422);
    expect(response.body.error.code).toBe(code);
    expect((await sub.reload()).toJSON()).toEqual(expect.objectContaining({ status: before.subscription.status, startDate: before.subscription.startDate, endDate: before.subscription.endDate }));
    expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: sub.id } })).toBe(before.payments);
    expect(await h.tenant1.models.Invoice.count({ where: { referenceEntityId: sub.id } })).toBe(before.invoices);
    expect(await h.tenant1.models.AuditLog.count({ where: { targetId: sub.id } })).toBe(before.audits);
  };

  test.each(dates.flatMap(([name, offset, error]) => [
    [name, offset, error, false], [name, offset, error, true],
  ]))('record collection: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`record-${name}-${waive}`);
    const requested = offset === 0 ? today() : addDays(today(), offset);
    if (name === 'before_previous_period_end') {
      const old = await previousPeriod(f.member, f.sub);
      try {
        await assertPreviewError(f.sub, waive, requested, expectedError);
      } finally { await old.destroy(); }
      return;
    }
    if (expectedError) return assertPreviewError(f.sub, waive, requested, expectedError);
    const quote = await preview(f.sub, waive, requested);
    expect(quote.status).toBe(200);
    const expectedTotal = Number(quote.body.data.total);
    const response = await asPersona('owner').post('/payments').set('Idempotency-Key', uuid()).send({
      userId: f.member.id, branchId: branch.id, paymentFor: 'MEMBERSHIP', referenceEntityId: f.sub.id,
      method: 'CASH', amount: expectedTotal + 9999, waiveJoiningFee: waive, startDate: requested, reason,
    });
    expect(response.status).toBe(201);
    const payment = await h.tenant1.models.Payment.findOne({ where: { referenceEntityId: f.sub.id }, order: [['createdAt', 'DESC']] });
    const invoice = await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: f.sub.id }, order: [['createdAt', 'DESC']] });
    expect(Number(payment.amount)).toBe(expectedTotal);
    expect(Number(invoice.totalAmount)).toBe(expectedTotal);
    expect(payment.businessDate).toBe(today());
    expect(payment.periodStartDate).toBe(requested);
    expect(payment.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
    expect(Number(invoice.discountAmount || 0)).toBe(waive ? 20 : 0);
    expect(Number(invoice.totalAmount) + Number(invoice.discountAmount || 0)).toBe(expectedTotal + (waive ? 20 : 0));
    const audits = await h.tenant1.models.AuditLog.findAll({
      where: { targetId: [f.sub.id, payment.id] }, order: [['createdAt', 'DESC']],
    });
    expect(JSON.stringify(audits)).toContain(reason);
  });

  test.each(dates.flatMap(([name, offset, error]) => [
    [name, offset, error, false], [name, offset, error, true],
  ]))('collect-and-verify: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`verify-${name}-${waive}`);
    const requested = offset === 0 ? today() : addDays(today(), offset);
    const old = name === 'before_previous_period_end' ? await previousPeriod(f.member, f.sub) : null;
    try {
      if (expectedError) {
        await assertPreviewError(f.sub, waive, requested, expectedError);
        return;
      }
      const quote = await preview(f.sub, waive, requested);
      expect(quote.status).toBe(200);
      // The direct record endpoint completes CASH payments for the owner. Seed
      // the pending step explicitly so this real action route exercises its
      // collect-and-verify transition rather than re-testing recordPayment.
      const pendingPayment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: f.member.id, branchId: branch.id, paymentFor: 'MEMBERSHIP',
        referenceEntityId: f.sub.id, method: 'CASH', amount: 130, status: 'PENDING', businessDate: today(),
      });
      await h.tenant1.models.Invoice.create({
        id: uuid(), userId: f.member.id, invoiceNo: `INV-${uuid()}`, invoiceType: 'MEMBERSHIP',
        referenceEntityId: f.sub.id, branchId: branch.id, subtotal: 130, discountAmount: 0,
        taxAmount: 0, totalAmount: 130, dueDate: today(), status: 'ISSUED',
      });
      const paymentId = pendingPayment.id;
      const response = await asPersona('owner').post(`/payments/${paymentId}/action`).send({ action: 'collectAndVerify', waiveJoiningFee: waive, startDate: requested, reason });
      expect(response.status).toBe(200);
      const payment = await h.tenant1.models.Payment.findByPk(paymentId);
      const invoice = await h.tenant1.models.Invoice.findOne({ where: { referenceEntityId: f.sub.id }, order: [['createdAt', 'DESC']] });
      expect(Number(payment.amount)).toBe(Number(quote.body.data.total));
      expect(Number(invoice.totalAmount)).toBe(Number(quote.body.data.total));
      expect(payment.businessDate).toBe(today());
      expect(payment.periodStartDate).toBe(requested);
      expect(payment.periodEndDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
      const audits = await h.tenant1.models.AuditLog.findAll({
        where: { targetId: [f.sub.id, paymentId] }, order: [['createdAt', 'DESC']],
      });
      expect(JSON.stringify(audits)).toContain(reason);
    } finally { if (old) await old.destroy(); }
  });

  test.each(dates.flatMap(([name, offset, error]) => [
    [name, offset, error, false], [name, offset, error, true],
  ]))('activate without payment: %s × waive=%s', async (name, offset, expectedError, waive) => {
    const f = await fixture(`activate-${name}-${waive}`);
    const requested = offset === 0 ? today() : addDays(today(), offset);
    const old = name === 'before_previous_period_end' ? await previousPeriod(f.member, f.sub) : null;
    try {
      const beforePayments = await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.sub.id } });
      // Activation-without-payment has no joining-fee amount to waive; the
      // waive dimension is retained as a parity cell but is not sent to this
      // endpoint because its strict validator correctly rejects that field.
      const response = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/activate`).send({ startDate: requested, reason });
      if (expectedError) {
        expect(response.status).toBe(422);
        expect(response.body.error.code).toBe(expectedError);
        expect((await f.sub.reload()).status).toBe('PENDING');
        expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.sub.id } })).toBe(beforePayments);
        return;
      }
      expect(response.status).toBe(200);
      const sub = await f.sub.reload();
      expect(sub.status).toBe('ACTIVE');
      expect(sub.startDate).toBe(requested);
      expect(sub.endDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
      expect(await h.tenant1.models.Payment.count({ where: { referenceEntityId: f.sub.id } })).toBe(0);
    } finally { if (old) await old.destroy(); }
  });

  test('old client activation sends no body and preserves a validated stored date', async () => {
    const f = await fixture('old-client-activation');
    const stored = addDays(today(), -3);
    await f.sub.update({ startDate: stored, endDate: addPlanDuration(stored, 'MONTHLY', 1), sourceChannel: 'WALK_IN', createdByRole: 'STAFF' });
    const response = await asPersona('owner').post(`/subscriptions/staff/${f.sub.id}/activate`).send({});
    expect(response.status).toBe(200);
    expect((await f.sub.reload()).startDate).toBe(stored);
  });
});
