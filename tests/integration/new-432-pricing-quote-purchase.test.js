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
});
