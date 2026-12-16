/** NEW-433: tenant migration 041 adds SERVICE to existing payment and invoice enums, idempotently. */
const { Sequelize } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { MIGRATIONS, runTenantMigrations } = require('../../src/database/tenant-migration-runner');
const DB = 'gymsera_test_tenant_mig_041_service';
const connect = () => new Sequelize(DB, process.env.PLATFORM_DB_USER || 'root', process.env.PLATFORM_DB_PASS || '', { host: process.env.PLATFORM_DB_HOST || 'localhost', port: Number(process.env.PLATFORM_DB_PORT), dialect: 'mysql', logging: false });
let tenant;
beforeAll(async () => {
  assertTestEnvironmentSafety({ databases: [DB] });
  const admin = await getAdminConnection();
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  await admin.query(`CREATE DATABASE \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  tenant = connect();
  await tenant.query('CREATE TABLE schema_migrations (version INT NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, applied_at DATETIME NOT NULL) ENGINE=InnoDB');
  for (const m of MIGRATIONS.filter((x) => x.version <= 40)) await tenant.query('INSERT INTO schema_migrations VALUES (?, ?, NOW())', { replacements: [m.version, m.name] });
  await tenant.query("CREATE TABLE payments (payment_for ENUM('MEMBERSHIP','TRAINER','PRODUCT','OTHER') NOT NULL DEFAULT 'MEMBERSHIP') ENGINE=InnoDB");
  await tenant.query("CREATE TABLE invoices (invoice_type ENUM('MEMBERSHIP','TRAINER','PRODUCT') NOT NULL DEFAULT 'MEMBERSHIP') ENGINE=InnoDB");
});
afterAll(async () => { if (tenant) await tenant.close().catch(() => {}); const admin = await getAdminConnection(); await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {}); await teardownTestDatabases(); });
test('041 dry-run is read-only, preserves enum values/defaults, and rerun is a no-op', async () => {
  expect(MIGRATIONS.find((m) => m.version === 41).name).toBe('041_additional_services');
  const dry = await runTenantMigrations(tenant, { targetVersion: 41, dryRun: true });
  expect(dry.wouldRun).toContain('041_additional_services');
  let cols = await tenant.query("SELECT TABLE_NAME,COLUMN_TYPE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('payment_for','invoice_type')", { type: require('sequelize').QueryTypes.SELECT });
  expect(cols).toHaveLength(2);
  expect(cols.every((c) => !c.COLUMN_TYPE.includes('SERVICE'))).toBe(true);
  const applied = await runTenantMigrations(tenant, { targetVersion: 41 });
  expect(applied.applied).toContain('041_additional_services');
  cols = await tenant.query("SELECT TABLE_NAME,COLUMN_TYPE,COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN ('payment_for','invoice_type')", { type: require('sequelize').QueryTypes.SELECT });
  expect(cols.every((c) => c.COLUMN_TYPE.includes('SERVICE') && c.COLUMN_DEFAULT === 'MEMBERSHIP')).toBe(true);
  expect((await runTenantMigrations(tenant, { targetVersion: 41 })).applied).toEqual([]);
});
