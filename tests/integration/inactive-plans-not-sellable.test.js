const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona } = require('../harness');
const { createUser, makeBranchLive } = require('../harness/factories');
const subscriptionService = require('../../src/services/subscription.service');
const familyPurchase = require('../../src/services/family-purchase.service');

describe('inactive and archived plans are not sellable', () => {
  let harness;
  let ctx;
  let member;
  let saleablePlan;
  let saleableOption;
  let inactivePlan;
  let archivedPlan;
  let inactiveOption;
  let archivedOption;

  const makePlan = (name, overrides = {}) => ctx.tenant2Db.models.MembershipPlan.create({
    businessId: ctx.branch2.businessId,
    branchId: ctx.branch2.id,
    name,
    price: '2500.00',
    joiningFee: '0.00',
    securityFee: '0.00',
    durationType: 'MONTHLY',
    durationValue: 1,
    status: 'ACTIVE',
    isDeactivated: false,
    isPublic: true,
    audience: 'EVERYONE',
    ...overrides,
  });

  const quoteArgs = (planId, pricingOptionId = null) => ({
    planId,
    businessId: ctx.listing2.id,
    branchId: ctx.branch2.id,
    ...(pricingOptionId ? { pricingOptionId, membershipType: 'INDIVIDUAL' } : {}),
  });

  beforeAll(async () => {
    harness = await setupTestDatabases();
    await setupPersonas(harness);
    ctx = require('../harness/personas').personaManager.context;
    await makeBranchLive(ctx.tenant2Db, ctx.branch2.id);
    member = await createUser({ role: 'MEMBER', email: `inactive-plan-${Date.now()}@gymsera.test`, phone: `+92300${Date.now().toString().slice(-7)}`, fullName: 'Plan Availability Member' });
    saleablePlan = await makePlan('Saleable plan');
    saleableOption = await ctx.tenant2Db.models.MembershipPricingOption.create({
      membershipPlanId: saleablePlan.id, durationUnit: 'MONTH', durationValue: 1,
      membershipType: 'INDIVIDUAL', label: 'Saleable monthly', price: '2500.00', status: 'ACTIVE',
    });
    inactivePlan = await makePlan('Inactive plan', { isDeactivated: true });
    archivedPlan = await makePlan('Archived plan');
    await require('../../src/services/membership-plan.service').deletePlan(ctx.tenant2Db, archivedPlan.id);
    await archivedPlan.reload();
    expect(archivedPlan.status).toBe('INACTIVE');
    inactiveOption = await ctx.tenant2Db.models.MembershipPricingOption.create({
      membershipPlanId: saleablePlan.id, durationUnit: 'WEEK', durationValue: 2,
      membershipType: 'INDIVIDUAL', label: 'Inactive option', price: '1200.00', status: 'INACTIVE',
    });
    archivedOption = await ctx.tenant2Db.models.MembershipPricingOption.create({
      membershipPlanId: saleablePlan.id, durationUnit: 'WEEK', durationValue: 3,
      membershipType: 'INDIVIDUAL', label: 'Archived option', price: '1600.00', status: 'ARCHIVED',
    });
  });

  afterAll(async () => { await teardownTestDatabases(); });

  test('active plans appear in both lists, deactivated plans only in management, and archived plans in neither', async () => {
    const picker = await asPersona('otherTenantOwner').get(`/membership-plans/host?branchId=${ctx.branch2.id}`);
    expect(picker.status).toBe(200);
    const pickerIds = picker.body.data.plans.map((row) => row.id);
    expect(pickerIds).toContain(saleablePlan.id);
    expect(pickerIds).not.toContain(inactivePlan.id);
    expect(pickerIds).not.toContain(archivedPlan.id);

    const management = await asPersona('otherTenantOwner').get(`/membership-plans/host?branchId=${ctx.branch2.id}&includeInactive=true`);
    expect(management.status).toBe(200);
    const managementIds = management.body.data.plans.map((row) => row.id);
    expect(managementIds).toContain(saleablePlan.id);
    expect(managementIds).toContain(inactivePlan.id);
    expect(managementIds).not.toContain(archivedPlan.id);
    expect((await asPersona('otherTenantOwner').get('/membership-plans/host?includeInactive=maybe')).status).toBe(422);
  });

  test('active public plans remain visible while inactive and archived plans are hidden', async () => {
    const response = await asPersona('anonymous').get(`/membership-plans?businessId=${ctx.listing2.id}&branchId=${ctx.branch2.id}`);
    expect(response.status).toBe(200);
    const ids = response.body.data.plans.map((row) => row.id);
    expect(ids).toContain(saleablePlan.id);
    expect(ids).not.toContain(inactivePlan.id);
    expect(ids).not.toContain(archivedPlan.id);

    const discovery = await require('../../src/services/discovery.service').getBusinessPublic(ctx.listing2.id);
    const discoveryIds = discovery.membershipPlans.map((row) => row.id);
    expect(discoveryIds).toContain(saleablePlan.id);
    expect(discoveryIds).not.toContain(inactivePlan.id);
    expect(discoveryIds).not.toContain(archivedPlan.id);
  });

  test('first-payment quote accepts an active plan and refuses inactive, archived, and unavailable options', async () => {
    const activeQuote = await subscriptionService.quoteFirstPayment(member.id, quoteArgs(saleablePlan.id, saleableOption.id));
    expect(activeQuote.pricingOptionId).toBe(saleableOption.id);

    await expect(subscriptionService.quoteFirstPayment(member.id, quoteArgs('00000000-0000-4000-8000-000000000000')))
      .rejects.toMatchObject({ statusCode: 404, code: 'plan_not_found' });

    for (const plan of [inactivePlan, archivedPlan]) {
      await expect(subscriptionService.quoteFirstPayment(member.id, quoteArgs(plan.id)))
        .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    }
    for (const option of [inactiveOption, archivedOption]) {
      await expect(subscriptionService.quoteFirstPayment(member.id, quoteArgs(saleablePlan.id, option.id)))
        .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    }
  });

  test('staff enrollment rechecks plan availability and tenant lookup cannot cross gyms', async () => {
    for (const plan of [inactivePlan, archivedPlan]) {
      const response = await asPersona('otherTenantOwner').post('/subscriptions/staff').send({
        userId: member.id, planId: plan.id, branchId: ctx.branch2.id,
      });
      expect(response.status).toBe(422);
      expect(response.body.code).toBe('plan_not_available');
    }
    const gymService = require('../../src/services/gym.service');
    const activeEnrollMember = await createUser({ role: 'MEMBER', email: `active-plan-enroll-${Date.now()}@gymsera.test`, fullName: 'Active Plan Enrollment' });
    await expect(gymService.enrollMember(ctx.tenant2Db, ctx.tenant2.id, {
      email: activeEnrollMember.email, fullName: activeEnrollMember.fullName,
      planId: saleablePlan.id, branchId: ctx.branch2.id,
    }, { id: activeEnrollMember.id, role: 'GYM_HOST' })).resolves.toMatchObject({
      subscription: { membershipPlanId: saleablePlan.id },
    });
    for (const option of [inactiveOption, archivedOption]) {
      await expect(gymService.enrollMember(ctx.tenant2Db, ctx.tenant2.id, {
        email: member.email, fullName: member.fullName, planId: saleablePlan.id,
        branchId: ctx.branch2.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL',
      }, { id: member.id, role: 'GYM_HOST' }))
        .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    }

    await expect(subscriptionService.quoteFirstPayment(member.id, {
      planId: saleablePlan.id,
      businessId: ctx.listing1.id,
      branchId: ctx.branch1.id,
      pricingOptionId: saleableOption.id,
      membershipType: 'INDIVIDUAL',
    })).rejects.toMatchObject({ statusCode: 404, code: 'plan_not_found' });
  });

  test('a later plan deactivation blocks renewal without changing existing subscription history', async () => {
    const args = quoteArgs(saleablePlan.id, saleableOption.id);
    const firstQuote = await subscriptionService.quoteFirstPayment(member.id, args);
    const created = await subscriptionService.subscribe(member.id, { ...args, quoteId: firstQuote.quoteId });
    await created.subscription.update({ status: 'ACTIVE' });
    await created.payment.update({ status: 'COMPLETED' });

    await expect(subscriptionService.quoteRenewal(member.id, created.subscription.id))
      .resolves.toMatchObject({ operation: 'RENEW', pricingOptionId: saleableOption.id });

    await saleablePlan.update({ isDeactivated: true });
    await expect(subscriptionService.quoteRenewal(member.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    await expect(subscriptionService.renew(member.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available', message: expect.stringContaining('Choose another plan') });

    await saleablePlan.update({ isDeactivated: false });
    await saleablePlan.update({ status: 'INACTIVE' });
    await expect(subscriptionService.quoteRenewal(member.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    await expect(subscriptionService.renew(member.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available', message: expect.stringContaining('Choose another plan') });

    const persisted = await ctx.tenant2Db.models.MemberSubscription.findByPk(created.subscription.id);
    expect(persisted.status).toBe('ACTIVE');
    expect(persisted.membershipPlanId).toBe(saleablePlan.id);
    const detail = await subscriptionService.getMySubscriptionDetail(member.id, created.subscription.id);
    expect(detail.subscription.plan.name).toBe('Saleable plan');
  });

  test.each(['INACTIVE', 'ARCHIVED'])('unavailable pricing option %s blocks renewal while the existing subscription stays active', async (optionStatus) => {
    const renewalMember = await createUser({ role: 'MEMBER', email: `option-renew-${optionStatus.toLowerCase()}-${Date.now()}@gymsera.test`, fullName: 'Option Renewal Member' });
    const plan = await makePlan(`Option renewal plan ${optionStatus}`);
    const option = await ctx.tenant2Db.models.MembershipPricingOption.create({
      membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: optionStatus === 'INACTIVE' ? 4 : 5,
      membershipType: 'INDIVIDUAL', label: `${optionStatus} months`, price: '9000.00', status: 'ACTIVE',
    });
    const args = quoteArgs(plan.id, option.id);
    const quote = await subscriptionService.quoteFirstPayment(renewalMember.id, args);
    const created = await subscriptionService.subscribe(renewalMember.id, { ...args, quoteId: quote.quoteId });
    await created.subscription.update({ status: 'ACTIVE' });
    await created.payment.update({ status: 'COMPLETED' });
    await option.update({ status: optionStatus });
    await expect(subscriptionService.quoteRenewal(renewalMember.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    await expect(subscriptionService.renew(renewalMember.id, created.subscription.id))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    expect((await ctx.tenant2Db.models.MemberSubscription.findByPk(created.subscription.id)).status).toBe('ACTIVE');
  });

  test('family quote accepts active plan and refuses after its base plan is inactive or archived', async () => {
    const { FamilyMembershipPlan, FamilySubscription, FamilyMember, MembershipPricingOption, MembershipPlan } = ctx.tenant2Db.models;
    const makeFamilyDraft = async (name, planState, optionStatus = 'ACTIVE') => {
      const payer = await createUser({ role: 'MEMBER', email: `family-plan-${name.replace(/\W/g, '').toLowerCase()}-${Date.now()}@gymsera.test`, fullName: 'Family Payer' });
      const plan = await makePlan(name, planState);
      const option = await MembershipPricingOption.create({
        membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1,
        membershipType: 'FAMILY', label: `${name} family`, price: '4000.00', status: optionStatus,
      });
      const familyPlan = await FamilyMembershipPlan.create({
        branchId: ctx.branch2.id, pricingOptionId: option.id, name: `${name} family`, capacity: 1,
        minMembers: 1, maxMembers: 1, pricingMethod: 'PERCENT_BY_SIZE',
        pricingRules: [{ minMembers: 1, maxMembers: 1, percent: 0 }], status: 'ACTIVE',
      });
      const family = await FamilySubscription.create({
        branchId: ctx.branch2.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
        status: 'PENDING', priceSnapshot: {},
      });
      await FamilyMember.create({ familySubscriptionId: family.id, branchId: ctx.branch2.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' });
      return { plan, option, family, req: { tenantDb: ctx.tenant2Db, user: { id: payer.id } } };
    };
    const active = await makeFamilyDraft('Active family base', { status: 'ACTIVE', isDeactivated: false });
    const activeQuote = await familyPurchase.quote(active.req, { familyId: active.family.id, pricingOptionId: active.option.id });
    expect(activeQuote.familyId).toBe(active.family.id);

    const inactive = await makeFamilyDraft('Inactive family base', { status: 'INACTIVE' });
    await expect(familyPurchase.quote(inactive.req, { familyId: inactive.family.id, pricingOptionId: inactive.option.id }))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    const archived = await makeFamilyDraft('Archived family base', { isDeactivated: true });
    await expect(familyPurchase.quote(archived.req, { familyId: archived.family.id, pricingOptionId: archived.option.id }))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    const archivedOption = await makeFamilyDraft('Archived family option', { status: 'ACTIVE', isDeactivated: false }, 'ARCHIVED');
    await expect(familyPurchase.quote(archivedOption.req, { familyId: archivedOption.family.id, pricingOptionId: archivedOption.option.id }))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
    expect(await MembershipPlan.findByPk(active.plan.id)).not.toBeNull();
  });
});
