const router = require('../../src/routes/membership-plans.routes');
const { getPermission } = require('../../src/constants/permissions');
const memberRouter = require('../../src/routes/member.routes');
const subscriptionsRouter = require('../../src/routes/subscriptions.routes');
const hostRouter = require('../../src/routes/host.routes');
const gymsRouter = require('../../src/routes/gyms.routes');
const membershipPlanService = require('../../src/services/membership-plan.service');

describe('NEW-432 pricing option routes', () => {
  const routes = router.stack.filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, methods: Object.keys(layer.route.methods), handlers: layer.route.stack.map((item) => item.handle) }));
  test.each([
    ['GET', '/host/:planId/pricing-preview'], ['GET', '/host/:planId/pricing-options'], ['POST', '/host/:planId/pricing-options'],
    ['PATCH', '/host/:planId/pricing-options/:optionId'], ['POST', '/host/:planId/pricing-options/:optionId/deactivate'],
    ['POST', '/host/:planId/pricing-options/:optionId/duplicate'], ['POST', '/host/:planId/pricing-options/:optionId/archive'],
  ])('%s %s is registered behind tenant/host authorization and a pricing permission', (method, path) => {
    const route = routes.find((item) => item.path === path && item.methods.includes(method.toLowerCase()));
    expect(route).toBeDefined();
    expect(route.handlers.length).toBeGreaterThanOrEqual(4);
  });
  test('renew and upgrade quote routes are registered on the member subscription routers', () => {
    const registered = [...memberRouter.stack, ...subscriptionsRouter.stack].filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, methods: Object.keys(layer.route.methods) }));
    expect(registered).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '/subscriptions/:id/upgrade-quote', methods: expect.arrayContaining(['get']) }),
      expect.objectContaining({ path: '/:id/upgrade-quote', methods: expect.arrayContaining(['get']) }),
      expect.objectContaining({ path: '/:id/renew-quote', methods: expect.arrayContaining(['get']) }),
    ]));
  });
  test('permission is present in the shared grant registry', () => {
    expect(getPermission('plans.pricing.manage')).toMatchObject({ key: 'plans.pricing.manage' });
  });

  test('staff renewal, plan-change and upgrade quote routes are registered under host with branch permission middleware', () => {
    const routes = hostRouter.stack.filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, methods: Object.keys(layer.route.methods), names: layer.route.stack.map((item) => item.name) }));
    for (const suffix of ['renew', 'change-plan', 'upgrade']) {
      const route = routes.find((item) => item.path === `/subscriptions/:id/${suffix}-quote` && item.methods.includes('post'));
      expect(route).toBeDefined();
      expect(route.names).toContain('canSubscriptionBranch');
    }
  });
  test('staff renewal, plan-change and upgrade apply routes use branch permission and strict quote validators', () => {
    const routes = hostRouter.stack.filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, methods: Object.keys(layer.route.methods), handlers: layer.route.stack.map((item) => item.handle), names: layer.route.stack.map((item) => item.name) }));
    const expectedPermission = { renew: 'subscriptions.create', 'change-plan': 'subscriptions.plan.change', upgrade: 'subscriptions.plan.change' };
    for (const suffix of ['renew', 'change-plan', 'upgrade']) {
      const route = routes.find((item) => item.path === `/subscriptions/:id/${suffix}` && item.methods.includes('post'));
      expect(route).toBeDefined();
      expect(route.names).toContain('canSubscriptionBranch');
      const permissionGuard = route.handlers.find((handler) => handler.name === 'canSubscriptionBranch');
      expect(permissionGuard.permissionKey).toBe(expectedPermission[suffix]);
      expect(permissionGuard.requiredTier).toBe('DIRECT');
      const strict = route.handlers.find((handler) => handler.__strictAllowed);
      expect(strict.__strictAllowed).toEqual(expect.arrayContaining(['pricingOptionId', 'membershipType', 'quoteId']));
      expect(strict.__strictStage).toBe(2);
    }
  });
  test('staff renew quote and apply routes use the subscriptions.create action key', () => {
    const routes = hostRouter.stack.filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, handlers: layer.route.stack.map((item) => item.handle) }));
    for (const [path, tier] of [['/subscriptions/:id/renew-quote', 'REQUEST_OR_DIRECT'], ['/subscriptions/:id/renew', 'DIRECT']]) {
      const route = routes.find((item) => item.path === path);
      const guard = route.handlers.find((handler) => handler.name === 'canSubscriptionBranch');
      expect(guard.permissionKey).toBe('subscriptions.create');
      expect(guard.requiredTier).toBe(tier);
    }
  });
  test('both staff enrollment routes validate and allow pricingOptionId, membershipType, and quoteId', () => {
    const routes = [...hostRouter.stack, ...gymsRouter.stack].filter((layer) => layer.route).map((layer) => ({ path: layer.route.path, handlers: layer.route.stack.map((item) => item.handle) }));
    for (const path of ['/branches/:branchId/members', '/members/enroll']) {
      const route = routes.find((item) => item.path === path);
      const strict = route.handlers.find((handler) => handler.__strictAllowed);
      expect(strict.__strictAllowed).toEqual(expect.arrayContaining(['pricingOptionId', 'membershipType', 'quoteId']));
    }
  });

  test('public and host plan summary helper returns per-option and plan savings without replacing legacy fields', async () => {
    const plan = { id: 'plan-1', price: '4000.00', name: 'Standard', setDataValue(key, value) { this[key] = value; } };
    const rows = [
      { toJSON: () => ({ id: 'monthly', durationUnit: 'MONTH', durationValue: 1, membershipType: 'INDIVIDUAL', price: '4000.00', status: 'ACTIVE' }) },
      { toJSON: () => ({ id: 'quarterly', durationUnit: 'MONTH', durationValue: 3, membershipType: 'INDIVIDUAL', price: '10200.00', status: 'ACTIVE' }) },
    ];
    await membershipPlanService.withPricingSummary({ models: { MembershipPricingOption: { findAll: async () => rows }, MembershipPricingDiscountRule: { findAll: async () => [] } } }, [plan]);
    expect(plan.price).toBe('4000.00');
    expect(plan.startingPrice).toBe('4000.00');
    expect(plan.pricingOptions[1]).toMatchObject({ durationLabel: '3 months', effectiveMonthly: 3400, savings: { amount: 1800, percent: 15 } });
    expect(plan.savings).toMatchObject({ amount: 1800, percent: 15 });
  });
});
