const { MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');
const { getPermission } = require('../../src/constants/permissions');
const fs = require('fs');
const path = require('path');

describe('NEW-426 gym-managed member gender contract', () => {
  test('uses the next tenant migration and never backfills profile gender', () => {
    const migration = MIGRATIONS.find((item) => item.version === 36);
    expect(TARGET_SCHEMA_VERSION).toBe(36);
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
    expect(approvalsRoute).toMatch(/\/:id\/approve[\s\S]*allowBody\([^\n]*gymGender/);
    expect(paymentsController).toMatch(/members\.gender\.manage/);
    expect(subscriptionController).toMatch(/members\.gender\.manage/);
    expect(read('services/approval.service.js')).toMatch(/members\.gender\.manage/);
  });

  test('validates before payment mutation and preserves explicit later-action updates', () => {
    const paymentService = fs.readFileSync(path.join(__dirname, '../../src/services/payment.service.js'), 'utf8');
    expect(paymentService).toMatch(/invalid_gender/);
    expect(paymentService.indexOf('invalid_gender')).toBeLessThan(paymentService.indexOf('payment.update({\n      status: PaymentStatus.STAFF_COLLECTED'));
    expect(paymentService).toMatch(/if \(gymGender === undefined\) return/);
    expect(paymentService).toMatch(/updateMemberGymGender/);
  });
});
