/** NEW-433: tenant migration 041 adds SERVICE to existing payment and invoice enums, idempotently. */
const { Sequelize } = require('sequelize');
const mysql = require('mysql2/promise');
const { assertTestEnvironmentSafety, getAdminConnection } = require('../harness');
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
  await tenant.query('CREATE TABLE payments (payment_for ENUM(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\',\'OTHER\') NOT NULL DEFAULT \'MEMBERSHIP\' COMMENT \'payment purpose\') ENGINE=InnoDB');
  await tenant.query('CREATE TABLE invoices (invoice_type ENUM(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\') NOT NULL DEFAULT \'MEMBERSHIP\' COMMENT \'invoice purpose\') ENGINE=InnoDB');
});
afterAll(async () => {
  if (tenant) await tenant.close().catch(() => {});
  const admin = await mysql.createConnection({
    host: process.env.PLATFORM_TEST_DB_HOST || process.env.PLATFORM_DB_HOST || 'localhost',
    port: Number(process.env.TEST_MYSQL_PORT || process.env.PLATFORM_TEST_DB_PORT || process.env.PLATFORM_DB_PORT || 3308),
    user: process.env.PLATFORM_TEST_DB_USER || process.env.PLATFORM_DB_USER || 'root',
    password: process.env.PLATFORM_TEST_DB_PASS ?? process.env.PLATFORM_DB_PASS ?? '',
  });
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``).catch(() => {});
  await admin.end();
});
test('041 dry-run is read-only, preserves enum values/defaults, and rerun is a no-op', async () => {
  expect(MIGRATIONS.find((m) => m.version === 41).name).toBe('041_additional_services');
  const readEnumSchema = () => tenant.query('SELECT TABLE_NAME,COLUMN_TYPE,COLUMN_DEFAULT,COLUMN_COMMENT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND COLUMN_NAME IN (\'payment_for\',\'invoice_type\') ORDER BY TABLE_NAME', { type: require('sequelize').QueryTypes.SELECT });
  const original = JSON.parse(JSON.stringify(await readEnumSchema()));
  const dry = await runTenantMigrations(tenant, { targetVersion: 41, dryRun: true });
  expect(dry.wouldRun).toContain('041_additional_services');
  let cols = await readEnumSchema();
  expect(cols).toHaveLength(2);
  expect(cols).toEqual(original);
  const serviceTables = ['additional_services', 'additional_service_options', 'service_price_quotes', 'service_purchases', 'service_purchase_events'];
  const quotedTables = serviceTables.map((table) => `'${table}'`).join(',');
  const beforeApplyTables = await tenant.query(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${quotedTables})`, { type: require('sequelize').QueryTypes.SELECT });
  expect(beforeApplyTables).toEqual([]);
  expect(cols[0]).toMatchObject({ COLUMN_TYPE: 'enum(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\')', COLUMN_DEFAULT: 'MEMBERSHIP', COLUMN_COMMENT: 'invoice purpose' });
  expect(cols[1]).toMatchObject({ COLUMN_TYPE: 'enum(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\',\'OTHER\')', COLUMN_DEFAULT: 'MEMBERSHIP', COLUMN_COMMENT: 'payment purpose' });
  const applied = await runTenantMigrations(tenant, { targetVersion: 41 });
  expect(applied.applied).toContain('041_additional_services');
  cols = await readEnumSchema();
  expect(cols[0]).toMatchObject({ COLUMN_TYPE: 'enum(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\',\'SERVICE\')', COLUMN_DEFAULT: 'MEMBERSHIP', COLUMN_COMMENT: 'invoice purpose' });
  expect(cols[1]).toMatchObject({ COLUMN_TYPE: 'enum(\'MEMBERSHIP\',\'TRAINER\',\'PRODUCT\',\'OTHER\',\'SERVICE\')', COLUMN_DEFAULT: 'MEMBERSHIP', COLUMN_COMMENT: 'payment purpose' });
  const afterApply = JSON.parse(JSON.stringify(cols));
  expect((await runTenantMigrations(tenant, { targetVersion: 41 })).applied).toEqual([]);
  expect(await readEnumSchema()).toEqual(afterApply);
  const tables = await tenant.query(`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${quotedTables})`, { type: require('sequelize').QueryTypes.SELECT });
  expect(tables.map((row) => row.TABLE_NAME).sort()).toEqual(serviceTables.sort());
});
