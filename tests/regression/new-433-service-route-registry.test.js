const fs = require('fs');
const path = require('path');

const routesDir = path.resolve(__dirname, '../../src/routes');
const routeInventory = [
  ['GET', '/host/services', 'host-services.routes.js', 'services.view', 'READ', 'query.branchId', 'service catalog only'],
  ['POST', '/host/services', 'host-services.routes.js', 'services.manage', 'DIRECT', 'body.branchId', 'no member rows'],
  ['POST', '/host/services/purchases', 'host-services.routes.js', 'services.sell + payments.record', 'DIRECT', 'offer.branchId', 'target member gender scoped'],
  ['GET', '/host/services/purchases', 'host-services.routes.js', 'services.view', 'READ', 'query.branchId', 'member visibility filtered before pagination'],
  ['GET', '/host/services/purchases/:purchaseId', 'host-services.routes.js', 'services.view', 'READ', 'purchase.branchId', 'purchase member gender scoped'],
  ['POST', '/host/services/purchases/:purchaseId/cancel', 'host-services.routes.js', 'services.cancel', 'DIRECT', 'purchase.branchId', 'purchase member gender scoped'],
  ['GET', '/host/services/:serviceId', 'host-services.routes.js', 'services.view', 'READ', 'service.branchId', 'service catalog only'],
  ['GET', '/host/services/:serviceId/pricing-preview', 'host-services.routes.js', 'services.view', 'READ', 'service.branchId', 'target member gender scoped'],
  ['PATCH', '/host/services/:serviceId', 'host-services.routes.js', 'services.manage', 'DIRECT', 'service.branchId', 'no member rows'],
  ['POST', '/host/services/:serviceId/options', 'host-services.routes.js', 'services.manage', 'DIRECT', 'service.branchId', 'no member rows'],
  ['PATCH', '/host/services/:serviceId/options/:optionId', 'host-services.routes.js', 'services.manage', 'DIRECT', 'service.branchId', 'no member rows'],
  ['POST', '/host/services/:serviceId/options/:optionId/deactivate', 'host-services.routes.js', 'services.manage', 'DIRECT', 'service.branchId', 'no member rows'],
  ['POST', '/host/services/:serviceId/options/:optionId/duplicate', 'host-services.routes.js', 'services.manage', 'DIRECT', 'service.branchId', 'no member rows'],
  ['POST', '/host/services/purchases/:purchaseId/sessions/use', 'host.routes.js', 'services.sessions.manage', 'DIRECT', 'purchase.branchId', 'purchase member gender scoped'],
  ['POST', '/host/services/purchases/:purchaseId/sessions/restore', 'host.routes.js', 'services.sessions.manage', 'DIRECT', 'purchase.branchId', 'purchase member gender scoped'],
  ['GET', '/services', 'services.routes.js', 'public; optional login', 'PUBLIC', 'query.branchId', 'ACTIVE branch and ACTIVE/PUBLIC offers; public fields only'],
  ['POST', '/services/quote', 'services.routes.js', 'authenticated member', 'MEMBER', 'body.branchId', 'quote owner only'],
  ['POST', '/services/:serviceId/purchases', 'services.routes.js', 'authenticated member', 'MEMBER', 'quote.branchId', 'purchase owner only'],
  ['GET', '/me/services', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenants', 'caller-owned purchases only'],
  ['GET', '/me/services/:purchaseId', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenants', 'purchase owner only; otherwise 404'],
  ['POST', '/me/services/:purchaseId/renew-quote', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenant + owned purchase', 'purchase owner only'],
  ['POST', '/me/services/:purchaseId/renew', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenant + owned purchase + quote', 'purchase and quote owner only'],
  ['GET', '/host/reports/services', 'host-reports.routes.js', 'services.reports.view', 'READ', 'query.branchId', 'aggregates only'],
  ['POST', '/payments', 'payments.routes.js', 'payments.record', 'existing payment tier', 'purchase.branchId', 'payment user ownership and member gender scope'],
];

const sourceDeclares = (file, method, route) => {
  const source = fs.readFileSync(path.join(routesDir, file), 'utf8');
  if (file === 'host.routes.js') return source.includes(`router.${method.toLowerCase()}('${route.replace('/host', '')}'`);
  if (file === 'payments.routes.js') return source.includes(`router.${method.toLowerCase()}(`) && route === '/payments';
  const prefix = file === 'host-services.routes.js' ? '/host/services'
    : (file === 'host-reports.routes.js' ? '/host/reports' : (file === 'services.routes.js' ? '/services' : (file === 'me.routes.js' ? '/me' : '')));
  const localPath = route.slice(prefix.length) || '/';
  return source.includes(`router.${method.toLowerCase()}('${localPath}'`);
};

describe('NEW-433 service route registry', () => {
  test('every added or extended service route records permission tier, branch scope, and member visibility', () => {
    for (const [method, route, file, permission, tier, branchScope, memberVisibility] of routeInventory) {
      expect({ method, route, file, declared: sourceDeclares(file, method, route), permission, tier, branchScope, memberVisibility })
        .toEqual({ method, route, file, declared: true, permission: expect.any(String), tier: expect.any(String), branchScope: expect.any(String), memberVisibility: expect.any(String) });
    }
  });

  test('service subrouters have reviewed handler counts', () => {
    const count = (file) => (fs.readFileSync(path.join(routesDir, file), 'utf8').match(/router\.(?:get|post|put|patch|delete)\s*\(/g) || []).length;
    expect({ hostServices: count('host-services.routes.js'), services: count('services.routes.js'), me: count('me.routes.js'), reports: count('host-reports.routes.js') })
      .toEqual({ hostServices: 13, services: 3, me: 42, reports: 1 });
  });

  test('member service routes have explicit own-record visibility classifications', () => {
    expect(routeInventory.filter(([, route]) => route.startsWith('/me/services'))).toEqual([
      ['GET', '/me/services', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenants', 'caller-owned purchases only'],
      ['GET', '/me/services/:purchaseId', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenants', 'purchase owner only; otherwise 404'],
      ['POST', '/me/services/:purchaseId/renew-quote', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenant + owned purchase', 'purchase owner only'],
      ['POST', '/me/services/:purchaseId/renew', 'me.routes.js', 'authenticated member', 'MEMBER', 'indexed tenant + owned purchase + quote', 'purchase and quote owner only'],
    ]);
    const source = fs.readFileSync(path.join(routesDir, 'me.routes.js'), 'utf8');
    expect(source).toContain('router.get(\'/services\', validate(meValidators.servicePurchases), meController.getMyServicePurchases)');
    expect(source).toContain('router.get(\'/services/:purchaseId\', validate(meValidators.servicePurchase), meController.getMyServicePurchase)');
    expect(source).toContain('router.post(\'/services/:purchaseId/renew-quote\', validate.strict(meValidators.serviceRenewalQuote');
    expect(source).toContain('router.post(\'/services/:purchaseId/renew\', validate.strict(meValidators.serviceRenewal');
  });

  test('the public catalog allows guests while quote, purchase, and member reads remain login-only', () => {
    const source = fs.readFileSync(path.join(routesDir, 'services.routes.js'), 'utf8');
    expect(source).toMatch(/router\.get\('\/', optionalAuthenticate, requireBranchId, publicBranchTenantContext, controller\.publicList\)/);
    expect(source).toContain('router.use(authenticate, tenantContext)');
    expect(source).toMatch(/router\.post\('\/quote'/);
    expect(source).toMatch(/router\.post\('\/:serviceId\/purchases'/);
  });
});
