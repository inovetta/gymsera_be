/**
 * NEW-370 (owner, 2026-12-02): the joining fee a host typed in Become a Host was lost; the plan was created with 0.
 *
 * Root cause: every branch built with plans goes through gym.service.js `_createBranchRecord`, which handed
 * membershipPlanService.createPlan only name, price, duration, description and isPublic. joiningFee, securityFee,
 * visitLimit, freezeLimitDays and isTrial fell back to their defaults. (tenant-provisioning step 4, which reads all of
 * them, returns before its plan block while the first business is held PENDING, NEW-303 M2d.)
 */
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories, getAdminConnection } = require('../harness');
const { stopTestServer } = require('../harness/test-server');
const { personaManager } = require('../harness/personas');
const { approveFirstBusiness } = require('../harness/business-proof');
const TenantDbManager = require('../../src/database/TenantDbManager');

const dbNames = [];
let admin;
beforeAll(async () => {
  const h = await setupTestDatabases();
  await setupPersonas(h);
  admin = personaManager.personas.platformAdmin.user;
});
afterAll(async () => {
  const conn = await getAdminConnection();
  for (const db of dbNames) await conn.query(`DROP DATABASE IF EXISTS \`${db}\``).catch(() => {});
  await stopTestServer();
  await teardownTestDatabases();
});

test('business approval builds the held branch with every field of its plans', async () => {
  const organizationCode = `test_n370_${Date.now().toString(36)}`;
  dbNames.push(`gymsera_${organizationCode}`);
  const tenant = await factories.createTenant({
    organizationCode, status: 'PENDING_REVIEW', connectionStringEncrypted: null, paymentMethod: 'BANK_TRANSFER', cityId: 1,
    firstBranchDraft: {
      branchName: 'Main', cityId: 1,
      packages: [
        { name: 'Monthly', price: 3000, durationType: 'MONTHLY', durationValue: 1, joiningFee: 500, securityFee: 250, visitLimit: 12, freezeLimitDays: 7, isTrial: false, isPublic: true },
        { name: 'Trial', price: 0, durationType: 'DAILY', durationValue: 3, isTrial: true, isPublic: false },
        { name: 'Odd', price: 100, joiningFee: -5, securityFee: '', visitLimit: '', isPublic: true },
      ],
    },
  });
  await require('../../src/services/admin.service').approveTenant(tenant.id, admin.id);
  await tenant.reload();
  await approveFirstBusiness(tenant.id, admin.id);

  const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const plans = await db.models.MembershipPlan.findAll();
  const byName = Object.fromEntries(plans.map((p) => [p.name, p]));
  expect(Number(byName.Monthly.joiningFee)).toBe(500);
  expect(Number(byName.Monthly.securityFee)).toBe(250);
  expect(byName.Monthly).toMatchObject({ visitLimit: 12, freezeLimitDays: 7, isTrial: false, isPublic: true });
  expect(byName.Trial).toMatchObject({ durationType: 'DAILY', durationValue: 3, isTrial: true, isPublic: false });
  // blank or negative values take the defaults, as before; they never stop the branch being built
  expect(Number(byName.Odd.joiningFee)).toBe(0);
  expect(Number(byName.Odd.securityFee)).toBe(0);
  expect(byName.Odd.visitLimit).toBeNull();
});
