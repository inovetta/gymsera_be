const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { makeBranchLive, createUser, createRoleAssignment } = require('../harness/factories');
const { signToken } = require('../../src/utils/jwt.utils');
const subscriptionService = require('../../src/services/subscription.service');
const paymentService = require('../../src/services/payment.service');
const { stopTestServer } = require('../harness/test-server');
const { addDays } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const accessService = require('../../src/services/access.service');

let h; let personas; let context; let plan; let option; let limitedStaff; let verifyOnlyStaff; let verifyOnlyUserId;
const reason = 'Owner approved this joining fee waiver after reviewing the request.';

beforeAll(async () => {
  h = await setupTestDatabases();
  personas = await setupPersonas(h);
  context = require('../harness/personas').personaManager.context;
  await makeBranchLive(context.tenant2Db, context.branch2.id);
  plan = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.branch2.businessId, branchId: context.branch2.id,
    name: 'NEW-438 Waiver Plan', price: '2000.00', joiningFee: '250.00', securityFee: '100.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true,
  });
  option = await context.tenant2Db.models.MembershipPricingOption.create({
    membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1,
    membershipType: 'INDIVIDUAL', label: 'Monthly', price: '2000.00', status: 'ACTIVE',
  });
  const user = await createUser({ role: 'BRANCH_MANAGER', email: `new438-limited-${Date.now()}@gymsera.test`, fullName: 'NEW-438 Limited Staff' });
  await createRoleAssignment(context.tenant2Db, { userId: user.id, roleKey: 'FRONT_DESK', scopeType: 'BRANCH', scopeId: context.branch2.id, branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id } });
  const token = signToken({ sub: user.id, id: user.id, email: user.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  limitedStaff = asPersona('anonymous', { Authorization: `Bearer ${token}`, 'X-Organization-Id': context.tenant2.id });
  const verifier = await createUser({ role: 'BRANCH_MANAGER', email: `new438-verifier-${Date.now()}@gymsera.test`, fullName: 'NEW-438 Verifier' });
  verifyOnlyUserId = verifier.id;
  await createRoleAssignment(context.tenant2Db, { userId: verifier.id, roleKey: 'BRANCH_MANAGER', scopeType: 'BRANCH', scopeId: context.branch2.id, branchIds: [context.branch2.id], overrides: { organizationId: context.tenant2.id } });
  const verifierToken = signToken({ sub: verifier.id, id: verifier.id, email: verifier.email, role: 'BRANCH_MANAGER', isVerified: true, organizationId: context.tenant2.id, branchId: context.branch2.id });
  verifyOnlyStaff = asPersona('anonymous', { Authorization: `Bearer ${verifierToken}`, 'X-Organization-Id': context.tenant2.id });
});

afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });

const quotedRequest = async (suffix) => {
  const member = await createUser({ role: 'MEMBER', email: `new438-${suffix}-${Date.now()}@gymsera.test`, fullName: `NEW-438 ${suffix}` });
  const args = { planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' };
  const quote = await subscriptionService.quoteFirstPayment(member.id, args);
  const created = await subscriptionService.subscribe(member.id, { ...args, quoteId: quote.quoteId });
  return { member, quote, ...created };
};

const invoiceState = async (invoiceId) => {
  const invoice = await context.tenant2Db.models.Invoice.findByPk(invoiceId);
  const lines = await context.tenant2Db.models.InvoiceLine.findAll({ where: { invoiceId }, order: [['createdAt', 'ASC']] });
  return { invoice, lines };
};

test('quoted joining fee preview and collection keep payment, invoice and immutable snapshot aligned', async () => {
  const fixture = await quotedRequest('collect');
  const payment = fixture.payment;
  const original = Number(payment.amount);
  const originalSnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: payment.id } });
  const preview = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${fixture.subscription.id}/collection-preview`)
    .send({ waiveJoiningFee: true, reason });
  expect(preview.status).toBe(200);
  expect(preview.body.data).toMatchObject({ quotedTotal: original - 250, total: original - 250, waivedAmount: 250, joiningFeeWaived: true });
  expect(preview.body.data.quotedLines).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'JOINING_FEE', amount: 0, waived: true, originalAmount: 250 })]));
  const quoteAudit = (await context.tenant2Db.models.AuditLog.findAll({ where: { action: 'payments.waive_joining_fee', targetId: payment.id } })).find((entry) => entry.afterState?.trigger === 'QUOTE');
  expect(quoteAudit.afterState).toMatchObject({ originalAmount: original, finalAmount: original - 250, waivedAmount: 250, reason });
  const waiver = require('../../src/services/joining-fee-waiver.service');
  await Promise.all([
    waiver.apply(context.tenant2Db, payment.id, personas.otherTenantOwner.user.id, reason),
    waiver.apply(context.tenant2Db, payment.id, personas.otherTenantOwner.user.id, reason),
  ]);
  await payment.reload();
  expect(Number(payment.amount)).toBe(original - 250);
  const detail = await subscriptionService.getForStaff(context.tenant2Db, fixture.subscription.id, { record: true, verify: true, waiveJoiningFee: true, cancel: true });
  expect(detail.payments[0]).toMatchObject({ quotedTotal: original - 250, quotedLines: expect.arrayContaining([expect.objectContaining({ type: 'JOINING_FEE', amount: 0, waived: true })]) });

  const collected = await asPersona('otherTenantOwner').post(`/payments/${payment.id}/action`)
    .send({ action: 'collect', method: 'CASH', waiveJoiningFee: true, reason });
  expect(collected.status).toBe(200);
  const reloadedPayment = await payment.reload();
  const { invoice, lines } = await invoiceState(fixture.invoice.id);
  expect(reloadedPayment).toMatchObject({ status: 'STAFF_COLLECTED' });
  expect(Number(reloadedPayment.amount)).toBe(original - 250);
  expect(Number(invoice.totalAmount)).toBe(original - 250);
  expect(Number(invoice.discountAmount)).toBe(250);
  expect(lines.find((line) => line.type === 'MEMBERSHIP').amount).toBe('2000.00');
  expect(lines.find((line) => line.type === 'SECURITY_DEPOSIT').amount).toBe('100.00');
  expect(lines.find((line) => line.type === 'JOINING_FEE')).toMatchObject({ amount: '0.00', snapshot: expect.objectContaining({ originalAmount: 250, waived: true, waivedAmount: 250 }) });
  expect((await context.tenant2Db.models.MembershipPricingSnapshot.findByPk(originalSnapshot.id)).lines).toEqual(originalSnapshot.lines);
  const adjustment = (await context.tenant2Db.models.AuditLog.findAll({ where: { action: 'payments.waive_joining_fee', targetId: payment.id } })).find((entry) => entry.afterState?.trigger === 'COLLECT');
  expect(adjustment).toMatchObject({ actorUserId: personas.otherTenantOwner.user.id });
  expect(adjustment.afterState).toMatchObject({ originalAmount: original, finalAmount: original - 250, waivedAmount: 250, reason, trigger: 'COLLECT' });
  const afterCollectWaiver = await asPersona('otherTenantOwner').post(`/payments/${payment.id}/action`)
    .send({ action: 'verify', waiveJoiningFee: true, reason });
  expect(afterCollectWaiver.status).toBe(409);
  expect(afterCollectWaiver.body.error.code).toBe('payment_already_collected');
  const reportRows = await paymentService.listPayments(context.tenant2Db, { branchId: context.branch2.id, page: 1, limit: 20, offset: 0 });
  expect(Number(reportRows.payments.find((row) => row.id === payment.id).amount)).toBe(original - 250);
  const ledger = await require('../../src/services/ledger.service').getDayLedger(context.tenant2Db, context.branch2.id, reloadedPayment.businessDate);
  expect(Number(ledger.payments.find((row) => row.id === payment.id).amount)).toBe(original - 250);
});

test('quoted waiver can be applied at verify and cannot be applied again after collection', async () => {
  const fixture = await quotedRequest('verify');
  const original = Number(fixture.payment.amount);
  const verified = await asPersona('otherTenantOwner').post(`/payments/${fixture.payment.id}/action`)
    .send({ action: 'verify', waiveJoiningFee: true, reason });
  expect(verified.status).toBe(200);
  await fixture.payment.reload();
  const { invoice, lines } = await invoiceState(fixture.invoice.id);
  expect(fixture.payment.status).toBe('COMPLETED');
  expect(Number(fixture.payment.amount)).toBe(original - 250);
  expect(Number(invoice.totalAmount)).toBe(original - 250);
  expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('0.00');
  await context.tenant2Db.models.Branch.update({ refundsAllowed: true }, { where: { id: context.branch2.id } });
  const refundQuote = await require('../../src/services/subscription-refund.service').quote(
    context.tenant2Db, await fixture.subscription.reload(),
  );
  expect(Number(refundQuote.paymentAmount)).toBe(original - 250);
  expect(Number(refundQuote.remainingRefundable)).toBe(original - 250);
  const retry = await asPersona('otherTenantOwner').post(`/payments/${fixture.payment.id}/action`)
    .send({ action: 'verify', waiveJoiningFee: true, reason });
  expect(retry.status).toBe(409);
});

test('missing reason, family quote, and unauthorised staff are rejected with explicit codes', async () => {
  const fixture = await quotedRequest('errors');
  const missing = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${fixture.subscription.id}/collection-preview`)
    .send({ waiveJoiningFee: true });
  expect(missing.status).toBe(422);
  expect(missing.body.error.code).toBe('joining_fee_waiver_reason_required');
  const missingCollect = await asPersona('otherTenantOwner').post(`/payments/${fixture.payment.id}/action`)
    .send({ action: 'collect', method: 'CASH', waiveJoiningFee: true });
  const missingVerify = await asPersona('otherTenantOwner').post(`/payments/${fixture.payment.id}/action`)
    .send({ action: 'verify', waiveJoiningFee: true });
  expect([missingCollect.status, missingVerify.status]).toEqual([422, 422]);
  expect(missingCollect.body.error.code).toBe('joining_fee_waiver_reason_required');
  expect(missingVerify.body.error.code).toBe('joining_fee_waiver_reason_required');
  const noPermission = await limitedStaff.post(`/payments/${fixture.payment.id}/action`)
    .send({ action: 'collect', method: 'CASH', waiveJoiningFee: true, reason });
  expect(noPermission.status).toBe(403);
  expect(noPermission.body.error.code).toBe('permission_denied');

  const familyPayment = await context.tenant2Db.models.Payment.create({
    userId: fixture.member.id, branchId: context.branch2.id, paymentFor: 'MEMBERSHIP',
    referenceEntityId: fixture.subscription.id, amount: fixture.payment.amount, currency: 'PKR', method: 'BANK_TRANSFER', status: 'PENDING',
  });
  const familySnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: fixture.payment.id } });
  await context.tenant2Db.models.MembershipPricingSnapshot.create({
    subscriptionId: fixture.subscription.id, paymentId: familyPayment.id, invoiceId: fixture.invoice.id,
    quoteId: familySnapshot.quoteId, pricingOptionId: familySnapshot.pricingOptionId, membershipType: 'FAMILY',
    durationUnit: familySnapshot.durationUnit, durationValue: familySnapshot.durationValue, audience: familySnapshot.audience,
    unitAmount: familySnapshot.unitAmount, effectiveMonthly: familySnapshot.effectiveMonthly,
    joiningFeeIncluded: true, lines: familySnapshot.lines, currency: familySnapshot.currency,
  });
  await expect(require('../../src/services/joining-fee-waiver.service').apply(context.tenant2Db, familyPayment.id, personas.otherTenantOwner.user.id, reason))
    .rejects.toMatchObject({ statusCode: 409, code: 'family_quote_required' });
});

test('waiver flag must be a JSON boolean on preview, payment action, and batch collection', async () => {
  const fixture = await quotedRequest('strict-flag');
  const originalAmount = Number(fixture.payment.amount);
  const grants = await accessService.resolve(context.tenant2Db, context.tenant2.id, verifyOnlyUserId, context.branch2.id);
  expect(grants.has('payments.verify')).toBe(true);
  expect(grants.has('payments.waive_joining_fee')).toBe(false);
  const invalidValues = ['true', 1, '1'];
  const routes = [
    (waiveJoiningFee) => verifyOnlyStaff.post(`/subscriptions/staff/${fixture.subscription.id}/collection-preview`).send({ waiveJoiningFee, reason }),
    (waiveJoiningFee) => verifyOnlyStaff.post(`/payments/${fixture.payment.id}/action`).send({ action: 'verify', waiveJoiningFee, reason }),
    (waiveJoiningFee) => verifyOnlyStaff.post('/payments/collection-action').send({ paymentIds: [fixture.payment.id], method: 'CASH', waiveJoiningFee, reason }),
  ];
  for (const invalid of invalidValues) {
    for (const route of routes) {
      const response = await route(invalid);
      expect(response.status).toBe(422);
      expect(response.body.error.code).toBe('validation_failed');
    }
  }
  for (const route of routes) {
    const response = await route(true);
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('permission_denied');
  }
  const payment = await fixture.payment.reload();
  expect(payment.status).toBe('PENDING');
  expect(Number(payment.amount)).toBe(originalAmount);
});

test('gateway-backed payments are refused with joining_fee_waiver_not_allowed_online', async () => {
  const fixture = await quotedRequest('gateway-refusal');
  const waiverService = require('../../src/services/joining-fee-waiver.service');
  const cleanGatewayFields = {
    method: 'CASH', gatewayName: null, gatewayTransactionId: null,
    provider: null, providerReference: null, providerStatus: null, source: 'STAFF',
  };
  const forbiddenCases = [
    { method: 'ONLINE' },
    { method: 'CARD' },
    { provider: 'STRIPE' },
    { gatewayName: 'Stripe Checkout' },
    { providerReference: 'provider-session' },
    { gatewayTransactionId: 'intent-reference' },
    { providerStatus: 'OPEN' },
    { source: 'PROVIDER' },
  ];
  for (const [index, fields] of forbiddenCases.entries()) {
    await fixture.payment.update({ ...cleanGatewayFields, ...fields, status: 'PENDING' });
    if (index === 0) {
      const preview = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${fixture.subscription.id}/collection-preview`)
        .send({ waiveJoiningFee: true, reason });
      const collect = await asPersona('otherTenantOwner').post(`/payments/${fixture.payment.id}/action`)
        .send({ action: 'collect', method: 'CASH', waiveJoiningFee: true, reason });
      expect([preview.status, collect.status]).toEqual([422, 422]);
      expect(preview.body.error.code).toBe('joining_fee_waiver_not_allowed_online');
      expect(collect.body.error.code).toBe('joining_fee_waiver_not_allowed_online');
    }
    const allowed = await require('../../src/services/subscription-action.service').allowedActionsFor({
      tenantDb: context.tenant2Db,
      subscription: fixture.subscription,
      payment: fixture.payment,
      permissions: { waiveJoiningFee: true },
    });
    expect(allowed.waiveJoiningFee).toEqual({ allowed: false, reason: 'joining_fee_waiver_not_allowed_online' });
    await expect(waiverService.apply(context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, reason))
      .rejects.toMatchObject({ statusCode: 422, code: 'joining_fee_waiver_not_allowed_online' });
  }
  await fixture.payment.update({ ...cleanGatewayFields });
  const preview = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${fixture.subscription.id}/collection-preview`)
    .send({ waiveJoiningFee: true, reason });
  expect(preview.status).toBe(200);
  const allowed = await require('../../src/services/subscription-action.service').allowedActionsFor({
    tenantDb: context.tenant2Db,
    subscription: fixture.subscription,
    payment: fixture.payment,
    permissions: { waiveJoiningFee: true },
  });
  expect(allowed.waiveJoiningFee).toEqual({ allowed: true });
  const cashAmount = Number(fixture.payment.amount);
  await waiverService.apply(context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, reason);
  await fixture.payment.reload();
  expect(Number(fixture.payment.amount)).toBe(cashAmount - 250);

  const bankFixture = await quotedRequest('gateway-refusal-clean-bank');
  await bankFixture.payment.update({ ...cleanGatewayFields, method: 'BANK_TRANSFER' });
  const bankAllowed = await require('../../src/services/subscription-action.service').allowedActionsFor({
    tenantDb: context.tenant2Db,
    subscription: bankFixture.subscription,
    payment: bankFixture.payment,
    permissions: { waiveJoiningFee: true },
  });
  expect(bankAllowed.waiveJoiningFee).toEqual({ allowed: true });
  const bankAmount = Number(bankFixture.payment.amount);
  await waiverService.apply(context.tenant2Db, bankFixture.payment.id, personas.otherTenantOwner.user.id, reason);
  await bankFixture.payment.reload();
  expect(Number(bankFixture.payment.amount)).toBe(bankAmount - 250);
});

test('batch waiver and collection succeed together and roll back the entire batch on one gateway payment', async () => {
  const first = await quotedRequest('batch-good-1');
  const second = await quotedRequest('batch-good-2');
  const success = await asPersona('otherTenantOwner').post('/payments/collection-action')
    .send({ paymentIds: [first.payment.id, second.payment.id], method: 'CASH', waiveJoiningFee: true, reason });
  expect(success.status).toBe(200);
  expect(success.body.data.collected).toBe(2);
  for (const fixture of [first, second]) {
    const payment = await fixture.payment.reload();
    const { invoice, lines } = await invoiceState(fixture.invoice.id);
    expect(payment.status).toBe('STAFF_COLLECTED');
    expect(Number(payment.amount)).toBe(Number(invoice.totalAmount));
    expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('0.00');
  }

  const cash = await quotedRequest('batch-rollback-cash');
  const gateway = await quotedRequest('batch-rollback-online');
  await gateway.payment.update({ method: 'ONLINE' });
  const failed = await asPersona('otherTenantOwner').post('/payments/collection-action')
    .send({ paymentIds: [cash.payment.id, gateway.payment.id], method: 'CASH', waiveJoiningFee: true, reason });
  expect(failed.status).toBe(422);
  expect(failed.body.error.code).toBe('joining_fee_waiver_not_allowed_online');
  for (const fixture of [cash, gateway]) {
    const payment = await fixture.payment.reload();
    const { invoice, lines } = await invoiceState(fixture.invoice.id);
    expect(payment.status).toBe('PENDING');
    expect(Number(payment.amount)).toBe(Number(fixture.quote.total));
    expect(Number(invoice.totalAmount)).toBe(Number(fixture.quote.total));
    expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('250.00');
  }
});

test('audit write failure returns joining_fee_waiver_audit_failed and rolls back all invoice/payment edits', async () => {
  const fixture = await quotedRequest('audit-failure');
  const originalAmount = Number(fixture.payment.amount);
  const createAudit = jest.spyOn(context.tenant2Db.models.AuditLog, 'create').mockRejectedValueOnce(new Error('audit unavailable'));
  try {
    await expect(require('../../src/services/joining-fee-waiver.service').apply(
      context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, reason
    )).rejects.toMatchObject({ statusCode: 500, code: 'joining_fee_waiver_audit_failed' });
  } finally {
    createAudit.mockRestore();
  }
  await fixture.payment.reload();
  const { invoice, lines } = await invoiceState(fixture.invoice.id);
  expect(Number(fixture.payment.amount)).toBe(originalAmount);
  expect(Number(invoice.totalAmount)).toBe(originalAmount);
  expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('250.00');
  expect(await context.tenant2Db.models.AuditLog.count({ where: { action: 'payments.waive_joining_fee', targetId: fixture.payment.id } })).toBe(0);
});

test('a waiver between verify read and locked transition cannot restore the stale payment amount', async () => {
  const fixture = await quotedRequest('verify-race-waiver-first');
  const originalAmount = Number(fixture.payment.amount);
  const Payment = context.tenant2Db.models.Payment;
  const originalFindByPk = Payment.findByPk;
  const findByPk = originalFindByPk.bind(Payment);
  let paused = false;
  let notifyInitialRead;
  const initialRead = new Promise((resolve) => { notifyInitialRead = resolve; });
  let releaseInitialRead;
  const waitForRelease = new Promise((resolve) => { releaseInitialRead = resolve; });
  Payment.findByPk = async (...args) => {
    const row = await findByPk(...args);
    if (!paused && !args[1]?.transaction) {
      paused = true;
      notifyInitialRead();
      await waitForRelease;
    }
    return row;
  };
  try {
    const verify = paymentService.verifyPayment(context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, null);
    await initialRead;
    await require('../../src/services/joining-fee-waiver.service').apply(
      context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, reason
    );
    releaseInitialRead();
    await verify;
  } finally {
    releaseInitialRead();
    Payment.findByPk = originalFindByPk;
  }
  await fixture.payment.reload();
  const { invoice, lines } = await invoiceState(fixture.invoice.id);
  expect(fixture.payment.status).toBe('COMPLETED');
  expect(Number(fixture.payment.amount)).toBe(originalAmount - 250);
  expect(Number(invoice.totalAmount)).toBe(Number(fixture.payment.amount));
  expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('0.00');
});

test('a verification that wins the row lock prevents a later waiver and keeps full amounts aligned', async () => {
  const fixture = await quotedRequest('verify-race-verify-first');
  const originalAmount = Number(fixture.payment.amount);
  await paymentService.verifyPayment(context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, null);
  await expect(require('../../src/services/joining-fee-waiver.service').apply(
    context.tenant2Db, fixture.payment.id, personas.otherTenantOwner.user.id, reason
  )).rejects.toMatchObject({ statusCode: 409, code: 'payment_already_collected' });
  await fixture.payment.reload();
  const { invoice, lines } = await invoiceState(fixture.invoice.id);
  expect(fixture.payment.status).toBe('COMPLETED');
  expect(Number(fixture.payment.amount)).toBe(originalAmount);
  expect(Number(invoice.totalAmount)).toBe(originalAmount);
  expect(lines.find((line) => line.type === 'JOINING_FEE').amount).toBe('250.00');
});

test('a returning member with no joining fee in the frozen quote cannot waive membership or security amounts', async () => {
  const member = await createUser({ role: 'MEMBER', email: `post-waiver-returning-${Date.now()}@gymsera.test`, fullName: 'Returning Member' });
  const today = computeBusinessDate(new Date(), 'Asia/Karachi');
  await context.tenant2Db.models.MemberSubscription.create({
    userId: member.id, branchId: context.branch2.id, membershipPlanId: plan.id,
    startDate: addDays(today, -40), endDate: addDays(today, -10), status: 'EXPIRED', sourceChannel: 'WALK_IN',
  });
  const args = { planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' };
  const quote = await subscriptionService.quoteFirstPayment(member.id, args);
  const created = await subscriptionService.subscribe(member.id, { ...args, quoteId: quote.quoteId });
  const preview = await asPersona('otherTenantOwner').post(`/subscriptions/staff/${created.subscription.id}/collection-preview`)
    .send({ waiveJoiningFee: true, reason });
  expect(preview.status).toBe(409);
  expect(preview.body.error.code).toBe('joining_fee_not_owed');
  await created.payment.reload();
  expect(Number(created.payment.amount)).toBe(Number(quote.total));
});
