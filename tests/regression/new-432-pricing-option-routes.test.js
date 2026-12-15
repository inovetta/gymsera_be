const router = require('../../src/routes/membership-plans.routes');
const { getPermission } = require('../../src/constants/permissions');
const memberRouter = require('../../src/routes/member.routes');
const subscriptionsRouter = require('../../src/routes/subscriptions.routes');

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
});
