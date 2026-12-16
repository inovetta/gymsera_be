/** NEW-432 2a: tenant migration 039 is additive, dry-run is read-only, legacy plans map to INDIVIDUAL options, reruns are safe. */
const { Sequelize, QueryTypes } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { MIGRATIONS, runTenantMigrations } = require('../../src/database/tenant-migration-runner');
const { PROBES, ADDS, readSnapshot } = require('../../src/database/tenant-schema-baseline');
const TENANT_DB = 'gymsera_test_tenant_mig_039';
const connect = (db) => new Sequelize(db, process.env.PLATFORM_DB_USER || 'root', process.env.PLATFORM_DB_PASS || '', { host: process.env.PLATFORM_DB_HOST || 'localhost', port: Number(process.env.PLATFORM_DB_PORT), dialect: 'mysql', logging: false });
let tenant;
beforeAll(async () => {
  assertTestEnvironmentSafety({ databases: [TENANT_DB] });
  const admin = await getAdminConnection();
  await admin.query(`DROP DATABASE IF EXISTS \`${TENANT_DB}\``);
  await admin.query(`CREATE DATABASE \`${TENANT_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  tenant = connect(TENANT_DB);
  await tenant.query('CREATE TABLE schema_migrations (version INT NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, applied_at DATETIME NOT NULL) ENGINE=InnoDB');
  for (const m of MIGRATIONS.filter((x) => x.version <= 38)) await tenant.query('INSERT INTO schema_migrations VALUES (?, ?, NOW())', { replacements: [m.version, m.name] });
  await tenant.query('CREATE TABLE membership_plans (id CHAR(36) PRIMARY KEY, duration_type VARCHAR(20) NOT NULL, duration_value INT NOT NULL, price DECIMAL(10,2) NOT NULL, status VARCHAR(20) NOT NULL, is_deactivated TINYINT(1) NOT NULL DEFAULT 0)');
  await tenant.query('CREATE TABLE member_subscriptions (id CHAR(36) PRIMARY KEY)');
  await tenant.query('INSERT INTO membership_plans VALUES (\'11111111-1111-4111-8111-111111111111\',\'QUARTERLY\',1,120.00,\'ACTIVE\',0),(\'22222222-2222-4222-8222-222222222222\',\'YEARLY\',2,800.00,\'INACTIVE\',0)');
  for (const name of ['MembershipPricingOption', 'MembershipPricingDiscountRule', 'MembershipPriceQuote', 'MembershipPricingSnapshot', 'InvoiceLine']) {
    const model = require(`../../src/models/tenant/${name}.model`)(tenant);
    await model.sync();
  }
});
afterAll(async () => { if (tenant) await tenant.close().catch(() => {}); const a = await getAdminConnection(); await a.query(`DROP DATABASE IF EXISTS \`${TENANT_DB}\``).catch(() => {}); await teardownTestDatabases(); });
test('039 dry-run, apply/backfill, idempotency, baseline and documented safe rollback', async () => {
  expect(MIGRATIONS.find((m) => m.version === 39).name).toBe('039_membership_pricing_options');
  expect(ADDS[39].tables).toHaveLength(5);
  expect(typeof PROBES[39]).toBe('function');
  const source = require('fs').readFileSync(require.resolve('../../src/database/tenant-migration-runner'), 'utf8');
  expect(source).toMatch(/Rollback before use: drop invoice_lines/);
  const dry = await runTenantMigrations(tenant, { targetVersion: 39, dryRun: true });
  expect(dry.wouldRun).toContain('039_membership_pricing_options');
  expect((await tenant.getQueryInterface().describeTable('membership_pricing_options')).active_identity).toBeUndefined();
  const result = await runTenantMigrations(tenant, { targetVersion: 39 });
  expect(result.applied).toContain('039_membership_pricing_options');
  const rows = await tenant.query('SELECT duration_unit,duration_value,membership_type,price,status FROM membership_pricing_options ORDER BY membership_plan_id', { type: QueryTypes.SELECT });
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ duration_unit: 'MONTH', duration_value: 3, membership_type: 'INDIVIDUAL', price: '120.00', status: 'ACTIVE' }),
    expect.objectContaining({ duration_unit: 'YEAR', duration_value: 2, membership_type: 'INDIVIDUAL', price: '800.00', status: 'INACTIVE' }),
  ]));
  expect((await PROBES[39](await readSnapshot(tenant))).state).toBe('present');
  const indexes = await tenant.query('SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=\'membership_pricing_options\'', { type: QueryTypes.SELECT });
  expect(indexes.map((row) => row.INDEX_NAME)).toContain('uq_pricing_options_active_identity');
  expect((await runTenantMigrations(tenant, { targetVersion: 39 })).applied).toEqual([]);
});
