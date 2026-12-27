const { setupTestDatabases, teardownTestDatabases, asPersona, setupPersonas } = require('../harness');
const { makeBranchLive, createBranch } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');

let context;
let personas;
let plan;
let percentOption;
let noDiscountOption;
let noDiscountQuarterly;
let fixedOption;
let familyOption;

const createOption = (label, price, extra = {}) => context.tenant2Db.models.MembershipPricingOption.create({
  membershipPlanId: plan.id,
  durationUnit: 'MONTH',
  durationValue: 3,
  membershipType: 'INDIVIDUAL',
  label,
  price,
  status: 'ACTIVE',
  ...extra,
});

const addRule = (option, kind, value, priority = 0) => context.tenant2Db.models.MembershipPricingDiscountRule.create({
  pricingOptionId: option.id,
  kind,
  value,
  priority,
  status: 'ACTIVE',
});

const optionsFor = (planRow) => planRow.pricingOptions;

beforeAll(async () => {
  const harness = await setupTestDatabases();
  personas = await setupPersonas(harness);
  context = require('../harness/personas').personaManager.context;
  await makeBranchLive(context.tenant2Db, context.branch2.id);
  plan = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.branch2.businessId,
    branchId: context.branch2.id,
    name: 'Traveller discount plan',
    price: '30000.00',
    joiningFee: '1500.00',
    securityFee: '0.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
    isPublic: true,
  });
  percentOption = await createOption('Quarterly', '7500.00');
  await addRule(percentOption, 'PERCENT', '16.00');
  await addRule(percentOption, 'PERCENT', '20.00', 1);
  noDiscountOption = await createOption('Monthly', '3000.00', { durationValue: 1 });
  noDiscountQuarterly = await createOption('No discount quarterly', '7500.00', { durationValue: 4 });
  fixedOption = await createOption('Fixed discount', '5000.00', { durationValue: 6, maxDiscountAmount: '500.00' });
  await addRule(fixedOption, 'FIXED', '900.00');
  familyOption = await context.tenant2Db.models.MembershipPricingOption.create({
    membershipPlanId: plan.id,
    durationUnit: 'MONTH',
    durationValue: 3,
    membershipType: 'FAMILY',
    label: 'Family quarterly',
    price: '12000.00',
    status: 'ACTIVE',
  });
  await context.tenant2Db.models.FamilyMembershipPlan.create({
    branchId: context.branch2.id,
    pricingOptionId: familyOption.id,
    name: 'Household',
    capacity: 4,
    minMembers: 2,
    maxMembers: 4,
    pricingMethod: 'PERCENT_BY_SIZE',
    pricingRules: [{ minMembers: 2, maxMembers: 2, percent: 10 }, { minMembers: 3, maxMembers: 4, percent: 20 }],
    status: 'ACTIVE',
  });
});

afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });

test('public list, plan detail, and branch detail preserve option fields and add the quote discount', async () => {
  const allowlist = ['id', 'membershipPlanId', 'durationUnit', 'durationValue', 'membershipType', 'label', 'displayName', 'price', 'currency', 'maxDiscountAmount', 'status', 'effectiveFrom', 'effectiveTo', 'audience', 'discountType', 'discountValue', 'durationLabel', 'effectiveMonthly', 'discount', 'savings', 'familyPlan'];
  const list = await asPersona('anonymous').get(`/membership-plans?businessId=${context.listing2.id}&branchId=${context.branch2.id}`);
  expect(list.status).toBe(200);
  const listed = list.body.data.plans.find((row) => row.id === plan.id);
  const discount = optionsFor(listed).find((row) => row.id === percentOption.id);
  expect(Object.keys(discount).sort()).toEqual([...allowlist].sort());
  expect(discount).not.toHaveProperty('createdBy');
  expect(discount).not.toHaveProperty('updatedBy');
  expect(discount).toMatchObject({
    price: '7500.00',
    maxDiscountAmount: null,
    effectiveFrom: null,
    effectiveTo: null,
    discountType: 'PERCENT',
    discountValue: expect.any(Number),
    effectiveMonthly: 2500,
    discount: { type: 'PERCENT', value: 20, label: '20% off', amount: 1500, priceBefore: 7500, priceAfter: 6000, monthlyBefore: 2500, monthlyAfter: 2000 },
    savings: { amount: 3000, percent: 33.33, comparisonLabel: '3 months at monthly price' },
  });
  expect(['PERCENT', 'FIXED']).toContain(discount.discount.type);
  const detail = await asPersona('anonymous').get(`/membership-plans/${plan.id}?businessId=${context.listing2.id}`);
  expect(detail.status).toBe(200);
  expect(detail.body.data.plan.pricingOptions.find((row) => row.id === percentOption.id).discount.priceAfter).toBe(6000);
  const business = await asPersona('anonymous').get(`/discovery/businesses/${context.listing2.id}`);
  expect(business.status).toBe(200);
  expect(business.body.data.membershipPlans.find((row) => row.id === plan.id).pricingOptions.find((row) => row.id === percentOption.id).discount.priceAfter).toBe(6000);
  const branch = await asPersona('anonymous').get(`/discovery/branches/${context.branch2.id}`);
  expect(branch.status).toBe(200);
  expect(branch.body.data.membershipPlans.find((row) => row.id === plan.id).pricingOptions.find((row) => row.id === percentOption.id).discount.priceAfter).toBe(6000);
  for (const response of [detail, business, branch]) {
    const row = (response.body.data.plan || response.body.data.membershipPlans.find((item) => item.id === plan.id)).pricingOptions.find((item) => item.id === percentOption.id);
    expect(Object.keys(row).sort()).toEqual([...allowlist].sort());
  }
});

test('missing, expired and not-yet-started option discounts are null', async () => {
  const expired = await createOption('Expired', '4000.00', { durationValue: 7, effectiveTo: '2000-01-01' });
  await addRule(expired, 'PERCENT', '25.00');
  const upcoming = await createOption('Upcoming', '4000.00', { durationValue: 8, effectiveFrom: '2099-01-01' });
  await addRule(upcoming, 'PERCENT', '25.00');
  const list = await asPersona('anonymous').get(`/membership-plans?businessId=${context.listing2.id}&branchId=${context.branch2.id}`);
  const rows = list.body.data.plans.find((row) => row.id === plan.id).pricingOptions;
  expect(rows.find((row) => row.id === noDiscountOption.id).discount).toBeNull();
  expect(rows.find((row) => row.id === expired.id).discount).toBeNull();
  expect(rows.find((row) => row.id === upcoming.id).discount).toBeNull();
  const expiredQuote = await asPersona('member').get('/subscriptions/quote').query({ planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: expired.id, membershipType: 'INDIVIDUAL' });
  const upcomingQuote = await asPersona('member').get('/subscriptions/quote').query({ planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: upcoming.id, membershipType: 'INDIVIDUAL' });
  expect([expiredQuote.status, upcomingQuote.status]).toEqual([409, 409]);
});

test('capped percentage and fixed discounts use quote math; joining fee remains untouched', async () => {
  await percentOption.update({ maxDiscountAmount: '1000.00' });
  const list = await asPersona('anonymous').get(`/membership-plans?businessId=${context.listing2.id}&branchId=${context.branch2.id}`);
  const rows = list.body.data.plans.find((row) => row.id === plan.id).pricingOptions;
  expect(rows.find((row) => row.id === percentOption.id).discount).toMatchObject({ type: 'PERCENT', value: 20, amount: 1000, priceAfter: 6500, monthlyAfter: 2166.67 });
  expect(rows.find((row) => row.id === fixedOption.id).discount).toMatchObject({ type: 'FIXED', value: 900, amount: 500, priceBefore: 5000, priceAfter: 4500 });
  expect(['PERCENT', 'FIXED']).toContain(rows.find((row) => row.id === fixedOption.id).discount.type);
  expect(rows.find((row) => row.id === noDiscountOption.id).savings).toBeNull();
  expect(rows.find((row) => row.id === noDiscountQuarterly.id).savings).toMatchObject({ amount: 4500, percent: 37.5, comparisonLabel: '4 months at monthly price' });

  const quote = await asPersona('member').get('/subscriptions/quote').query({ planId: plan.id, businessId: context.listing2.id, branchId: context.branch2.id, pricingOptionId: percentOption.id, membershipType: 'INDIVIDUAL' });
  expect(quote.status).toBe(200);
  expect(quote.body.data.discountTotal).toBe(1000);
  expect(quote.body.data.lines).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'MEMBERSHIP', amount: 7500 }),
    expect.objectContaining({ type: 'JOINING_FEE', amount: 1500 }),
    expect.objectContaining({ type: 'DISCOUNT', amount: -1000 }),
  ]));
  expect(rows.find((row) => row.id === percentOption.id).discount.priceAfter).toBe(quote.body.data.subtotal - quote.body.data.discountTotal);
  expect(quote.body.data.total).toBe(quote.body.data.subtotal + 1500 - quote.body.data.discountTotal);
});

test('family percent summaries use a plain size range', async () => {
  const list = await asPersona('anonymous').get(`/membership-plans?businessId=${context.listing2.id}&branchId=${context.branch2.id}`);
  const family = list.body.data.plans.find((row) => row.id === plan.id).pricingOptions.find((row) => row.id === familyOption.id).familyPlan;
  expect(family.summary).toEqual(['10% off for 2 members', '20% off for 3 to 4 members']);
});

test('legacy invalid fixed rule cannot fail a public listing and valid sibling discounts remain', async () => {
  const invalid = await createOption('Invalid fixed legacy row', '1000.00', { durationValue: 9 });
  await addRule(invalid, 'FIXED', '1000.00');
  const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const list = await asPersona('anonymous').get(`/membership-plans?businessId=${context.listing2.id}&branchId=${context.branch2.id}`);
    expect(list.status).toBe(200);
    const rows = list.body.data.plans.find((row) => row.id === plan.id).pricingOptions;
    expect(rows.find((row) => row.id === invalid.id).discount).toBeNull();
    expect(rows.find((row) => row.id === percentOption.id).discount).not.toBeNull();
    expect(warning).toHaveBeenCalledWith('[Membership Pricing] Public option discount preview failed; returning null.');
    const branch = await asPersona('anonymous').get(`/discovery/branches/${context.branch2.id}`);
    expect(branch.status).toBe(200);
    expect(branch.body.data.membershipPlans.find((row) => row.id === plan.id).pricingOptions.find((row) => row.id === invalid.id).discount).toBeNull();
  } finally { warning.mockRestore(); }
});

test('fixed discount writes reject invalid values and price reductions below an active rule', async () => {
  const service = require('../../src/services/membership-plan.service');
  await expect(service.createPricingOption(context.tenant2Db, plan.id, {
    durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Bad fixed create', price: 1000, discountType: 'FIXED_AMOUNT', discountValue: 1000,
  }, personas.member.user.id)).rejects.toMatchObject({ statusCode: 422, code: 'pricing_option_discount_invalid' });
  const option = await service.createPricingOption(context.tenant2Db, plan.id, {
    durationUnit: 'MONTH', durationValue: 2, membershipType: 'INDIVIDUAL', label: 'Valid fixed write', price: 1000, discountType: 'FIXED_AMOUNT', discountValue: 200,
  }, personas.member.user.id);
  await expect(service.updatePricingOption(context.tenant2Db, plan.id, option.id, { discountType: 'FIXED_AMOUNT', discountValue: 1000 }, personas.member.user.id))
    .rejects.toMatchObject({ statusCode: 422, code: 'pricing_option_discount_invalid' });
  await expect(service.updatePricingOption(context.tenant2Db, plan.id, option.id, { price: 150 }, personas.member.user.id))
    .rejects.toMatchObject({ statusCode: 422, code: 'pricing_option_price_below_fixed_discount' });
  expect(Number((await context.tenant2Db.models.MembershipPricingOption.findByPk(option.id)).price)).toBe(1000);
});

test('branch detail preview uses the selected secondary branch sale date and currency like its quote', async () => {
  const secondary = await createBranch(context.tenant2Db, context.listing2.id, {
    branchName: 'Discount preview secondary', timezone: 'Pacific/Kiritimati', currency: 'USD', isPrimary: false,
  });
  await makeBranchLive(context.tenant2Db, secondary.id);
  const sharedPlan = await context.tenant2Db.models.MembershipPlan.create({
    businessId: context.listing2.id, branchId: null, name: 'Shared branch discount plan', price: '3000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true,
  });
  const sharedOption = await context.tenant2Db.models.MembershipPricingOption.create({
    membershipPlanId: sharedPlan.id, durationUnit: 'MONTH', durationValue: 3, membershipType: 'INDIVIDUAL',
    label: 'Secondary only sale', price: '7500.00', status: 'ACTIVE', effectiveFrom: '2030-01-01',
  });
  await addRule(sharedOption, 'FIXED', '500.00');
  const ledger = require('../../src/services/ledger.service');
  const dateSpy = jest.spyOn(ledger, 'computeBusinessDate').mockImplementation((_date, timezone) => timezone === 'Pacific/Kiritimati' ? '2030-01-01' : '2029-12-31');
  try {
    const branch = await asPersona('anonymous').get(`/discovery/branches/${secondary.id}`);
    expect(branch.status).toBe(200);
    const preview = branch.body.data.membershipPlans.find((row) => row.id === sharedPlan.id).pricingOptions.find((row) => row.id === sharedOption.id);
    expect(preview.currency).toBe('USD');
    expect(preview.discount).toMatchObject({ type: 'FIXED', value: 500, label: 'USD 500 off', priceAfter: 7000 });
    const quote = await asPersona('member').get('/subscriptions/quote').query({
      planId: sharedPlan.id, businessId: context.listing2.id, branchId: secondary.id,
      pricingOptionId: sharedOption.id, membershipType: 'INDIVIDUAL',
    });
    expect(quote.status).toBe(200);
    expect(preview.discount.priceAfter).toBe(quote.body.data.subtotal - quote.body.data.discountTotal);
    expect(dateSpy).toHaveBeenCalledWith(expect.any(Date), 'Pacific/Kiritimati');
  } finally { dateSpy.mockRestore(); }
});
