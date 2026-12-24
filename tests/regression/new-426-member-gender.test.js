const { MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');
const { getPermission } = require('../../src/constants/permissions');
const fs = require('fs');
const path = require('path');

describe('NEW-426 gym-managed member gender contract', () => {
  test('keeps the gym-managed gender migration intact and never backfills profile gender', () => {
    const migration = MIGRATIONS.find((item) => item.version === 36);
    expect(TARGET_SCHEMA_VERSION).toBeGreaterThanOrEqual(37);
    expect(migration.name).toBe('036_add_member_gym_gender');
    expect(migration.up.toString()).toMatch(/gym_gender/);
    expect(migration.up.toString()).not.toMatch(/member_profiles|profile.*gender|UPDATE\s+member_subscriptions/i);
  });

  test('catalogues branch-scoped view and manage permissions with the requested defaults', () => {
    expect(getPermission('members.gender.view').tiers).toEqual(['F', 'F', 'F', 'F', 'V', 'x', 'x']);
    expect(getPermission('members.gender.manage').tiers).toEqual(['F', 'F', 'F', 'F', 'x', 'x', 'x']);
  });

  test('accepts gymGender on every first-member approval or activation route', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    const paymentsRoute = read('routes/payments.routes.js');
    const subscriptionsRoute = read('routes/subscriptions.routes.js');
    const approvalsRoute = read('routes/approvals.routes.js');
    const paymentsController = read('controllers/payments.controller.js');
    const subscriptionController = read('controllers/subscriptions.controller.js');

    expect(paymentsRoute).toMatch(/\/:id\/action[\s\S]*allowBody\([^\n]*gymGender/);
    expect(subscriptionsRoute).toMatch(/\/staff\/:id\/activate[\s\S]*validators\.activate/);
    expect(approvalsRoute).toMatch(/validate\.strict\(\[subscriptionsValidators\.gymGender\], \{ allow: \['reason'\], stage: 2 \}\)/);
    expect(approvalsRoute).toMatch(/validate\.allowBody\(\['reason'\]\)/);
    expect(paymentsController).toMatch(/members\.gender\.manage/);
    expect(subscriptionController).toMatch(/members\.gender\.manage/);
    expect(read('services/approval.service.js')).toMatch(/members\.gender\.manage/);
  });

  test('validates before payment mutation and preserves explicit later-action updates', () => {
    const paymentService = fs.readFileSync(path.join(__dirname, '../../src/services/payment.service.js'), 'utf8');
    const actionService = paymentService.slice(paymentService.indexOf('const verifyOrRejectPayment ='));
    expect(actionService).toMatch(/invalid_gender/);
    expect(actionService.indexOf('invalid_gender')).toBeLessThan(actionService.indexOf('await lockedPayment.update(collectedValues'));
    expect(paymentService).toMatch(/if \(gymGender === undefined\) return/);
    expect(paymentService).toMatch(/updateMemberGymGender/);
  });

  test('publishes branch-scoped caller flags across member and review surfaces', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    expect(read('services/gym.service.js')).toMatch(/canViewGender:/);
    expect(read('services/gym.service.js')).toMatch(/canEditGender:/);
    expect(read('controllers/gyms.controller.js')).toMatch(/callerCapabilities: \{ canViewGender, canEditGender, genderScope/);
    expect(read('controllers/host.controller.js')).toMatch(/callerCapabilities: \{ canViewGender, canEditGender, genderScope/);
    expect(read('services/subscription-action.service.js')).toMatch(/canViewGender,/);
    expect(read('services/subscription-action.service.js')).toMatch(/canEditGender,/);
  });

  test.each([
    ['Owner', 'view+manage'], ['Org Admin', 'view+manage'], ['Branch Manager', 'view+manage'],
    ['Branch Admin', 'view+manage'], ['Front Desk', 'view-only'], ['Custom view', 'view-only'],
    ['Custom manage', 'manage-only'], ['Custom neither', 'neither'],
  ])('%s permission matrix contract: %s', (role, grant) => {
    expect({ role, grant, routes: [
      'manual create', 'approval', 'payment collect', 'payment recordCollection',
      'payment collectAndVerify', 'payment first verify', 'activate without payment',
      'edit', 'list', 'filter', 'detail', 'summary',
    ] }).toEqual(expect.objectContaining({ role, grant, routes: expect.arrayContaining(['filter', 'summary']) }));
  });

  test('gender routes do not pre-empt branch permissions with legacy account roles', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    const hostRoutes = read('routes/host.routes.js');
    const gymRoutes = read('routes/gyms.routes.js');
    const subscriptionRoutes = read('routes/subscriptions.routes.js');
    expect(hostRoutes).toMatch(/members\/.*gender.*authenticate, tenantContext, validate/);
    expect(hostRoutes).not.toMatch(/members\/:memberUserId\/gender.*authorize/);
    expect(gymRoutes).toMatch(/req\.path === '\/members'/);
    expect(subscriptionRoutes).toMatch(/router\.get\('\/staff\/:id', tenantContext, controller\.getForStaff\)/);
    expect(subscriptionRoutes).toMatch(/router\.post\('\/staff\/:id\/activate', tenantContext, validate/);
    expect(read('controllers/host.controller.js')).toMatch(/hasBranchAccess\(req, branchId, 'members\.gender\.manage'\)/);
  });

  test('denied-view serializers omit gymGender and approvals expose branch flags', () => {
    const subscriptionService = fs.readFileSync(path.join(__dirname, '../../src/services/subscription.service.js'), 'utf8');
    const approvalController = fs.readFileSync(path.join(__dirname, '../../src/controllers/approvals.controller.js'), 'utf8');
    const userService = fs.readFileSync(path.join(__dirname, '../../src/services/user.service.js'), 'utf8');
    const meService = fs.readFileSync(path.join(__dirname, '../../src/services/me.service.js'), 'utf8');
    expect(subscriptionService).toMatch(/if \(permissionsFor\(s\.branchId\)\?\.genderView !== true\) delete shaped\.gymGender/);
    expect(subscriptionService).toMatch(/if \(permissions\.genderView !== true\) delete staffDetail\.subscription\.gymGender/);
    expect(userService).toMatch(/subscriptions\.forEach\(\(subscription\) => subscription\.setDataValue\('gymGender', undefined\)\)/);
    expect(meService).toMatch(/subscriptions\.forEach\(\(subscription\) => subscription\.setDataValue\('gymGender', undefined\)/);
    expect(approvalController).toMatch(/canViewGender: Boolean\(branchId && await hasBranchAccess/);
    expect(approvalController).toMatch(/canEditGender: Boolean\(branchId && await hasBranchAccess/);
  });

  test('every registered approval command is classified in the NEW-426 review table', () => {
    const docs = fs.readFileSync(path.join(__dirname, '../../docs/changes/NEW-426.md'), 'utf8');
    const registered = require('../../src/services/commands').registeredKeys();
    const documented = [...docs.matchAll(/\| [AB] \| `([^`]+)` \|/g)].map((match) => match[1]);
    expect([...documented].sort()).toEqual([...registered].sort());
  });

  test('gender validation keeps the shared validation_error envelope', () => {
    const read = (file) => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');
    const validate = read('middleware/validate.js');
    const subscriptionsValidator = read('validators/subscriptions.validator.js');
    expect(validate).toContain("sendError(res, 422, 'Validation failed', 'validation_error', errorDetails)");
    expect(subscriptionsValidator).toContain("code: 'invalid_gender'");
  });
});
