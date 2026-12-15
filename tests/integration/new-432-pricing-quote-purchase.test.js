/** NEW-432 2d: a quote is consumed by membership creation and fixes payment/invoice snapshot amounts. */
const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { setupPersonas } = require('../harness');
const { createUser, makeBranchLive } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const pricing = require('../../src/services/subscription.service');

let context; let plan; let option; let member;
beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  context = require('../harness/personas').personaManager.context;
  await makeBranchLive(context.tenant2Db, context.branch2.id);
  member = await createUser({ role: 'MEMBER', email: `new432-${Date.now()}@gymsera.test`, fullName: 'Pricing Quote Member' });
  plan = await context.tenant2Db.models.MembershipPlan.create({ businessId: context.branch2.businessId, branchId: context.branch2.id, name: 'NEW-432 Quote Plan', price: '2500.00', joiningFee: '200.00', securityFee: '100.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true });
  option = await context.tenant2Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly', price: '1999.99', status: 'ACTIVE' });
});
afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });
test('purchase requires an owned unexpired quote and snapshots exact server lines', async () => {
  const params = { planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' };
  const quote = await pricing.quoteFirstPayment(member.id, params);
  expect(quote).toMatchObject({ pricingOptionId: option.id, membershipType: 'INDIVIDUAL', durationLabel: '1 month', joiningFeeIncluded: true, taxLine: null });
  expect(quote.lines.map((line) => line.type)).toEqual(['MEMBERSHIP', 'JOINING_FEE', 'SECURITY_DEPOSIT']);
  const created = await pricing.subscribe(member.id, { ...params, quoteId: quote.quoteId });
  expect(Number(created.payment.amount)).toBe(quote.total);
  expect(Number(created.invoice.totalAmount)).toBe(quote.total);
  expect(Number(created.invoice.discountAmount)).toBe(0);
  const persistedLines = await context.tenant2Db.models.InvoiceLine.findAll({ where: { invoiceId: created.invoice.id }, order: [['createdAt', 'ASC']] });
  expect(persistedLines.map((line) => line.type).sort()).toEqual(['JOINING_FEE', 'MEMBERSHIP', 'SECURITY_DEPOSIT'].sort());
  const snapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { subscriptionId: created.subscription.id } });
  expect(snapshot).toMatchObject({ pricingOptionId: option.id, membershipType: 'INDIVIDUAL', joiningFeeIncluded: true });
  await expect(pricing.subscribe(member.id, { ...params, quoteId: quote.quoteId })).rejects.toMatchObject({ statusCode: 409, code: 'stale_quote' });

  await created.subscription.update({ status: 'ACTIVE' });
  await created.payment.update({ status: 'COMPLETED' });
  const quarterly = await context.tenant2Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 3, membershipType: 'INDIVIDUAL', label: 'Quarterly', price: '5100.00', status: 'ACTIVE' });
  const changeQuote = await pricing.quotePlanChange(member.id, created.subscription.id, null, quarterly.id, 'INDIVIDUAL');
  expect(changeQuote).toMatchObject({ operation: 'CHANGE_PLAN', pricingOptionId: quarterly.id, amount: 5100, quoteId: expect.any(String) });
  const changed = await pricing.changePlan(member.id, created.subscription.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: changeQuote.quoteId });
  expect(changed.subscription.pendingPricingOptionId).toBe(quarterly.id);
  const renewalQuote = await pricing.quoteRenewal(member.id, created.subscription.id, plan.id, quarterly.id, 'INDIVIDUAL');
  expect(renewalQuote).toMatchObject({ operation: 'RENEW', durationLabel: '3 months', amount: 5100, quoteId: expect.any(String) });
  const renewal = await pricing.renew(member.id, created.subscription.id, plan.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: renewalQuote.quoteId });
  expect(Number(renewal.payment.amount)).toBe(5100);
  expect(JSON.parse(renewal.payment.pendingChangeJson)).toMatchObject({ durationUnit: 'MONTH', durationValue: 3 });
  const renewalSnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: renewal.payment.id } });
  expect(renewalSnapshot).toMatchObject({ pricingOptionId: quarterly.id, durationUnit: 'MONTH', durationValue: 3 });
  await renewal.payment.update({ status: 'COMPLETED' });
  const upgradeQuote = await pricing.quoteUpgrade(member.id, created.subscription.id, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL' });
  expect(upgradeQuote).toMatchObject({ operation: 'UPGRADE', pricingOptionId: quarterly.id, quoteId: expect.any(String), creditAmount: expect.any(Number), priceDifference: expect.any(Number) });
  expect(upgradeQuote.amount).toBe(upgradeQuote.priceDifference);
  const upgrade = await pricing.upgradeSubscription(member.id, created.subscription.id, null, { pricingOptionId: quarterly.id, membershipType: 'INDIVIDUAL', quoteId: upgradeQuote.quoteId });
  expect(Number(upgrade.amountToPay)).toBe(upgradeQuote.amount);
  const upgradeSnapshot = await context.tenant2Db.models.MembershipPricingSnapshot.findOne({ where: { paymentId: upgrade.paymentId } });
  expect(upgradeSnapshot).toMatchObject({ pricingOptionId: quarterly.id, durationValue: 3 });
});
