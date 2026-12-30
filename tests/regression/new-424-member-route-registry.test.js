const fs = require('fs');
const path = require('path');
const registry = require('../../src/guards/member-gender-scope.registry');

const routesDir = path.resolve(__dirname, '../../src/routes');
const handlerCount = (file) => (
  fs.readFileSync(path.join(routesDir, file), 'utf8').match(/router\.(?:get|post|put|patch|delete)\s*\(/g) || []
).length;

describe('NEW-424 duplicate-check route is gender-scoped', () => {
  test('the duplicate check is registered as a scoped member-returning route', () => {
    expect(registry).toContain('host.members.duplicate-check');
    expect(registry.classification['host.members.duplicate-check']).toMatchObject({ kind: 'scoped' });
  });

  test('host route inventory requires review when a handler is added', () => {
    expect({ routeFile: 'host.routes.js', handlers: handlerCount('host.routes.js') })
      .toEqual({ routeFile: 'host.routes.js', handlers: 75 });
    expect(handlerCount('host-family-plans.routes.js')).toBe(4);
    expect(handlerCount('family-invitations.routes.js')).toBe(11);
    expect(handlerCount('family-checkout.routes.js')).toBe(2);
    expect(handlerCount('host-families.routes.js')).toBe(20);
  });

  test('traveller contactless sibling route requires authentication and linked-family access', () => {
    const source = fs.readFileSync(path.join(routesDir, 'family-invitations.routes.js'), 'utf8');
    expect(source).toContain("router.post('/families/:familyId/contactless-members', authenticate, familyTenant.forFamilyRoutes, idempotency({ required: true }), validate.allowBody(['slotNumber', 'relationship', 'fullName', 'gender', 'dateOfBirth', 'allowedToAdd']), controller.addContactlessSibling)");
  });

  test('authenticated member service reads are explicitly owner-scoped routes', () => {
    expect({ routeFile: 'me.routes.js', handlers: handlerCount('me.routes.js') }).toEqual({ routeFile: 'me.routes.js', handlers: 42 });
    expect(registry).not.toContain('me.services.list');
    expect(registry).not.toContain('me.services.detail');
  });

  test.each([
    ['host.subscriptions.renew', 'subscriptions.create'],
    ['host.subscriptions.change-plan', 'subscriptions.plan.change'],
    ['host.subscriptions.upgrade', 'subscriptions.plan.change'],
  ])('%s records its branch scope and direct permission tier', (route, permissionKey) => {
    expect(registry.classification[route]).toMatchObject({ kind: 'scoped', permissionKey, scope: 'subscription.branchId', tier: 'DIRECT' });
  });
});
