const { setupTestDatabases, teardownTestDatabases, asPersona, setupPersonas } = require('../harness');
const { createBranch, createUser, makeBranchLive } = require('../harness/factories');
const { stopTestServer } = require('../harness/test-server');
const pricing = require('../../src/services/subscription.service');
const { signToken } = require('../../src/utils/jwt.utils');

let context; let personas; let branch2; let member; let plan; let option; let subscription;
beforeAll(async () => {
  const h = await setupTestDatabases();
  personas = await setupPersonas(h);
  context = require('../harness/personas').personaManager.context;
  branch2 = await createBranch(context.tenant1Db, context.listing1.id, { name: 'A3 Second Branch' });
  await makeBranchLive(context.tenant1Db, context.branch1.id);
  member = await createUser({ role: 'MEMBER', email: `a3-member-${Date.now()}@gymsera.test`, fullName: 'A3 Member', gender: 'FEMALE' });
  plan = await context.tenant1Db.models.MembershipPlan.create({
    businessId: context.listing1.id, branchId: context.branch1.id, name: 'A3 Base Plan', price: '2000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'EVERYONE',
  });
  option = await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly', price: '2000.00', status: 'ACTIVE' });
  const firstQuote = await pricing.quoteFirstPayment(member.id, { planId: plan.id, businessId: context.listing1.id, branchId: context.branch1.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL' });
  const created = await pricing.subscribe(member.id, { planId: plan.id, businessId: context.listing1.id, branchId: context.branch1.id, pricingOptionId: option.id, membershipType: 'INDIVIDUAL', quoteId: firstQuote.quoteId });
  subscription = created.subscription;
  await subscription.update({ status: 'ACTIVE' });
  await created.payment.update({ status: 'COMPLETED' });
});
afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });

const memberOnBranch = async (branchId, subscriptionPlan = plan) => {
  const target = await createUser({ role: 'MEMBER', email: `a3-hidden-${Date.now()}-${Math.random()}@gymsera.test`, fullName: 'A3 Scoped Member', gender: 'FEMALE' });
  await context.tenant1Db.models.MemberSubscription.create({ userId: target.id, branchId, membershipPlanId: subscriptionPlan.id, startDate: '2027-01-01', endDate: '2027-02-01', status: 'ACTIVE', gymGender: 'FEMALE' });
  return target;
};

test('forUserId outside the caller member branch scope is indistinguishable from an unknown member', async () => {
  const outOfScope = await memberOnBranch(branch2.id);
  const route = (id) => `/membership-plans/host?branchId=${context.branch1.id}&forUserId=${id}`;
  const hidden = await asPersona('manager').get(route(outOfScope.id));
  const missing = await asPersona('manager').get(route('00000000-0000-4000-8000-000000000001'));
  expect(hidden.status).toBe(404);
  expect(hidden.body).toMatchObject({ success: false, code: missing.body.code, message: missing.body.message, error: { code: missing.body.error.code, message: missing.body.error.message } });
});

test('plan-id-only upgrade refuses a target plan outside the subscription branch on both quote and apply', async () => {
  const otherBranchPlan = await context.tenant1Db.models.MembershipPlan.create({
    businessId: context.listing1.id, branchId: branch2.id, name: 'A3 Other Branch Plan', price: '4000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'EVERYONE',
  });
  await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: otherBranchPlan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly', price: '4000.00', status: 'ACTIVE' });
  const quote = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade-quote`).send({ planId: otherBranchPlan.id });
  const apply = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: otherBranchPlan.id });
  const handMadeQuoteApply = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: otherBranchPlan.id, quoteId: require('crypto').randomUUID() });
  expect([quote.status, apply.status, handMadeQuoteApply.status]).toEqual([404, 404, 404]);
});

test('upgrade quote and apply reject inactive, deactivated, and caller-hidden plans', async () => {
  const inactive = await context.tenant1Db.models.MembershipPlan.create({ businessId: context.listing1.id, branchId: context.branch1.id, name: 'A3 Inactive Plan', price: '6000.00', durationType: 'MONTHLY', durationValue: 1, status: 'INACTIVE', isPublic: true, audience: 'EVERYONE' });
  const deactivated = await context.tenant1Db.models.MembershipPlan.create({ businessId: context.listing1.id, branchId: context.branch1.id, name: 'A3 Deactivated Plan', price: '6000.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isDeactivated: true, isPublic: true, audience: 'EVERYONE' });
  const hidden = await context.tenant1Db.models.MembershipPlan.create({ businessId: context.listing1.id, branchId: context.branch1.id, name: 'A3 Hidden Plan', price: '6000.00', durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: false, audience: 'EVERYONE' });
  const assignment = await context.tenant1Db.models.RoleAssignment.findOne({ where: { userId: personas.manager.user.id, status: 'ACTIVE' } });
  await context.tenant1Db.models.AssignmentOverride.create({ assignmentId: assignment.id, branchId: context.branch1.id, permissionKey: 'plans.view', effect: 'DENY', dataScope: 'ALL' });
  const cases = [
    { actor: 'owner', planId: inactive.id, expected: 422 },
    { actor: 'owner', planId: deactivated.id, expected: 422 },
    { actor: 'manager', planId: hidden.id, expected: 404, quoteId: require('crypto').randomUUID() },
  ];
  for (const item of cases) {
    const quote = await asPersona(item.actor).post(`/host/subscriptions/${subscription.id}/upgrade-quote`).send({ planId: item.planId });
    const apply = await asPersona(item.actor).post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: item.planId, ...(item.quoteId ? { quoteId: item.quoteId } : {}) });
    expect([quote.status, apply.status]).toEqual([item.expected, item.expected]);
  }
});

test('upgrade apply rejects a submitted pricing option that conflicts with its quote', async () => {
  const otherOption = await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 2, membershipType: 'INDIVIDUAL', label: 'Two months', price: '5000.00', status: 'ACTIVE' });
  const upgradeQuote = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade-quote`).send({ pricingOptionId: option.id, membershipType: 'INDIVIDUAL' });
  expect(upgradeQuote.status).toBe(200);
  const apply = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: plan.id, pricingOptionId: otherOption.id, membershipType: 'INDIVIDUAL', quoteId: upgradeQuote.body.data.quoteId });
  expect(apply.status).toBe(409);
  expect(apply.body.code).toBe('stale_quote');
  await otherOption.update({ status: 'INACTIVE' });
  const inactiveConflict = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: plan.id, pricingOptionId: otherOption.id, membershipType: 'INDIVIDUAL', quoteId: upgradeQuote.body.data.quoteId });
  expect(inactiveConflict.status).toBe(409);
  expect(inactiveConflict.body.code).toBe('stale_quote');
  const familyOption = await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 6, membershipType: 'FAMILY', label: 'Family six months', price: '9000.00', status: 'ACTIVE' });
  const familyQuote = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade-quote`).send({ pricingOptionId: familyOption.id, membershipType: 'FAMILY' });
  expect(familyQuote.status).toBe(200);
  const wrongMembershipType = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade`).send({ planId: plan.id, pricingOptionId: familyOption.id, membershipType: 'INDIVIDUAL', quoteId: familyQuote.body.data.quoteId });
  expect(wrongMembershipType.status).toBe(409);
  expect(wrongMembershipType.body.code).toBe('stale_quote');
});

test('plan-id-only upgrade deterministically returns selected option id and duration', async () => {
  const long = await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: plan.id, durationUnit: 'MONTH', durationValue: 4, membershipType: 'INDIVIDUAL', label: 'Four months', price: '7000.00', status: 'ACTIVE' });
  const quote = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/upgrade-quote`).send({ planId: plan.id });
  expect(quote.status).toBe(200);
  const ordered = await context.tenant1Db.models.MembershipPricingOption.findAll({ where: { membershipPlanId: plan.id, membershipType: 'INDIVIDUAL', status: 'ACTIVE' }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  expect(long.id).toBeTruthy();
  expect(quote.body.data).toMatchObject({ pricingOptionId: ordered[0].id, durationUnit: ordered[0].durationUnit, durationValue: ordered[0].durationValue });
});


test('quote and apply status guards agree for every member lifecycle state', async () => {
  const highPlan = await context.tenant1Db.models.MembershipPlan.create({
    businessId: context.listing1.id, branchId: context.branch1.id, name: 'A3 Higher Plan', price: '5000.00',
    durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE', isPublic: true, audience: 'EVERYONE',
  });
  const highOption = await context.tenant1Db.models.MembershipPricingOption.create({ membershipPlanId: highPlan.id, durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', label: 'Monthly', price: '5000.00', status: 'ACTIVE' });
  const table = {
    ACTIVE: { renew: true, 'change-plan': true, upgrade: true },
    EXPIRED: { renew: true, 'change-plan': true, upgrade: false },
    PENDING: { renew: false, 'change-plan': false, upgrade: false },
    CANCELLED: { renew: false, 'change-plan': false, upgrade: false },
    FROZEN: { renew: true, 'change-plan': true, upgrade: true },
    REJECTED: { renew: false, 'change-plan': false, upgrade: false },
    FAILED: { renew: false, 'change-plan': false, upgrade: false },
  };
  const lifecycle = require('../../src/services/subscription.service');
  for (const [status, actions] of Object.entries(table)) {
    for (const [action, allowed] of Object.entries(actions)) {
      const actionKey = action === 'change-plan' ? 'changePlan' : action;
      const subscriptionState = { status };
      if (allowed) {
        expect(lifecycle.assertLifecycleActionAllowed(actionKey, subscriptionState)).toBe(true);
        expect(lifecycle.assertLifecycleActionAllowed(actionKey, subscriptionState)).toBe(true);
      } else {
        for (const callPath of ['quote', 'apply']) {
          expect(() => lifecycle.assertLifecycleActionAllowed(actionKey, subscriptionState)).toThrow(expect.objectContaining({ statusCode: 409, code: 'invalid_state' }));
        }
      }
    }
  }
  const routes = {
    renew: { quote: 'renew-quote', apply: 'renew', body: { pricingOptionId: option.id, membershipType: 'INDIVIDUAL' }, applyBody: { planId: plan.id } },
    'change-plan': { quote: 'change-plan-quote', apply: 'change-plan', body: { planId: highPlan.id, pricingOptionId: highOption.id, membershipType: 'INDIVIDUAL' }, applyBody: { planId: highPlan.id } },
    upgrade: { quote: 'upgrade-quote', apply: 'upgrade', body: { planId: highPlan.id }, applyBody: { planId: highPlan.id } },
  };
  for (const status of ['ACTIVE', 'EXPIRED', 'PENDING', 'CANCELLED', 'FROZEN']) {
    await subscription.update({ status });
    const detail = await asPersona('owner').get(`/subscriptions/staff/${subscription.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.allowedActions.renew.allowed).toBe(table[status].renew);
    expect(detail.body.data.allowedActions.changePlan.allowed).toBe(table[status]['change-plan']);
    expect(detail.body.data.allowedActions.upgrade.allowed).toBe(table[status].upgrade);
    for (const [action, route] of Object.entries(routes)) {
      await context.tenant1Db.models.Payment.update({ status: 'FAILED' }, { where: { referenceEntityId: subscription.id } });
      const quoted = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/${route.quote}`).send(route.body);
      if (table[status][action]) {
        expect(quoted.status).toBe(200);
        const applyBody = { ...route.body, ...route.applyBody, quoteId: quoted.body.data.quoteId };
        const applied = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/${route.apply}`).send(applyBody);
        expect(applied.status).toBe(200);
      } else {
        expect(quoted.status).toBe(409);
        expect(quoted.body.code).toBe('invalid_state');
        const applyBody = { ...route.body, ...route.applyBody, pricingOptionId: route.body.pricingOptionId || highOption.id, membershipType: 'INDIVIDUAL', quoteId: require('crypto').randomUUID() };
        const applied = await asPersona('owner').post(`/host/subscriptions/${subscription.id}/${route.apply}`).send(applyBody);
        expect(applied.status).toBe(409);
        expect(applied.body.code).toBe('invalid_state');
      }
      await context.tenant1Db.models.Payment.update({ status: 'FAILED' }, { where: { referenceEntityId: subscription.id } });
    }
  }
});
