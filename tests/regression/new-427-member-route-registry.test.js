const fs = require('fs');
const path = require('path');
const registry = require('../../src/guards/member-gender-scope.registry');

const root = path.resolve(__dirname, '../../src/routes');
const directRoutes = (name) => (fs.readFileSync(path.join(root, name), 'utf8').match(/router\.(?:get|post|put|patch|delete)\s*\(/g) || []).length;
const helperRoutes = (name) => (fs.readFileSync(path.join(root, name), 'utf8').match(/^view\(/gm) || []).length;

describe('NEW-427 member route registry guard', () => {
  test('every registered route has a tested or reasoned not-applicable classification', () => {
    expect(Object.keys(registry.classification).sort()).toEqual([...registry].sort());
    for (const [route, classification] of Object.entries(registry.classification)) {
      expect({ route, kind: classification.kind, reason: Boolean(classification.reason) }).toMatchObject({
        route,
        kind: expect.stringMatching(/^(scoped|not_applicable)$/),
        reason: true,
      });
    }
  });

  test('contact claims enforce the same scoped member not-found rule', () => {
    expect(registry).toContain('users.member.contact');
    expect(registry.classification['users.member.contact']).toMatchObject({
      kind: 'scoped',
      reason: expect.stringContaining('404'),
    });
  });

  test('duplicate pre-check is explicitly classified with its gender-scope rule', () => {
    expect(registry).toContain('host.members.duplicate-check');
    expect(registry.classification['host.members.duplicate-check']).toMatchObject({
      kind: 'scoped',
      reason: expect.stringMatching(/gender scope/i),
    });
  });

  test('family payer search is branch and gender scoped and uses members.create', () => {
    expect(registry).toContain('host.family.payer-search');
    expect(registry.classification['host.family.payer-search']).toMatchObject({ kind: 'scoped', permissionKey: 'members.create', tier: 'FLEX' });
  });

  test('family draft discard is branch and gender scoped and uses the request-tier member creation grant', () => {
    expect(registry).toContain('host.family.discard-draft');
    expect(registry.classification['host.family.discard-draft']).toMatchObject({ kind: 'scoped', permissionKey: 'members.create', tier: 'FLEX' });
  });

  test('authenticated contact confirmation is explicitly not a member listing surface', () => {
    expect(registry).toContain('auth.contact-claim');
    expect(registry.classification['auth.contact-claim']).toMatchObject({
      kind: 'not_applicable',
      reason: expect.stringMatching(/authenticated account holder/i),
    });
  });

  test('route-source inventories stay explicit so adding a handler requires registry review', () => {
    const inventory = {
      'attendance.routes.js': [directRoutes('attendance.routes.js'), 11],
      'reports.routes.js': [directRoutes('reports.routes.js'), 10],
      'approvals.routes.js': [directRoutes('approvals.routes.js'), 8],
      'notifications.routes.js': [directRoutes('notifications.routes.js'), 8],
      'host-device-push.routes.js': [directRoutes('host-device-push.routes.js'), 8],
      'host-devices.routes.js': [directRoutes('host-devices.routes.js'), 20],
      'subscriptions.routes.js': [directRoutes('subscriptions.routes.js'), 39],
      'referrals.routes.js': [directRoutes('referrals.routes.js'), 14],
      'host-devices view handlers': [helperRoutes('host-devices.routes.js'), 11],
      'users.routes.js': [directRoutes('users.routes.js'), 10],
      'host.routes.js': [directRoutes('host.routes.js'), 75],
      'host-family-plans.routes.js': [directRoutes('host-family-plans.routes.js'), 4],
      'family-invitations.routes.js': [directRoutes('family-invitations.routes.js'), 11],
      'family-checkout.routes.js': [directRoutes('family-checkout.routes.js'), 2],
      'host-families.routes.js': [directRoutes('host-families.routes.js'), 20],
      'me.routes.js': [directRoutes('me.routes.js'), 42],
      'auth.routes.js': [directRoutes('auth.routes.js'), 18],
    };
    for (const [source, [actual, classified]] of Object.entries(inventory)) {
      expect({ source, actual, classified }).toEqual({ source, actual: classified, classified });
    }
  });

  test('waiver request routes require authentication, staff role and branch permission checks', () => {
    const routeSource = fs.readFileSync(path.join(root, 'subscriptions.routes.js'), 'utf8');
    const serviceSource = fs.readFileSync(path.resolve(root, '../services/joining-fee-waiver-request.service.js'), 'utf8');
    expect(routeSource).toContain('router.use(authenticate);');
    expect(routeSource).toContain("router.get('/staff/joining-fee-waiver-requests', tenantContext, authorize(...staffRoles), controller.listJoiningFeeWaiverRequests)");
    expect(routeSource).toContain("router.post('/staff/joining-fee-waiver-requests', tenantContext, authorize(...staffRoles), validate.allowBody(['targetType', 'targetId', 'reason']), controller.createJoiningFeeWaiverRequest)");
    expect(routeSource).toContain("router.post('/staff/joining-fee-waiver-requests/:requestId/decision', tenantContext, authorize(...staffRoles), validate.allowBody(['decision', 'decisionNote']), controller.decideJoiningFeeWaiverRequest)");
    expect(serviceSource).toContain("hasBranchAccess(req, state.branchId, 'payments.record')");
    expect(serviceSource).toContain("hasBranchAccess(req, state.branchId, 'payments.waive_joining_fee')");
    expect(serviceSource).toContain("hasBranchAccess(req, row.branchId, 'payments.waive_joining_fee')");
  });
});
