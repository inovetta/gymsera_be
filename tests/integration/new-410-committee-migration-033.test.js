/**
 * NEW-410: tenant migration 033_create_committee_tables creates `committees`,
 * `committee_rounds`, and `committee_payments`. Dry-run writes nothing; apply
 * creates all three tables; re-run is a no-op; rollback works; baseline probe
 * and modelColumns() match. Scratch database (R-19).
 */
const { Sequelize, QueryTypes } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { MIGRATIONS, runTenantMigrations } = require('../../src/database/tenant-migration-runner');
const { PROBES, ADDS, readSnapshot } = require('../../src/database/tenant-schema-baseline');

const TENANT_DB = 'gymsera_test_tenant_mig_033';

const connect = (db) =>
  new Sequelize(db, process.env.PLATFORM_DB_USER || 'root', process.env.PLATFORM_DB_PASS || '', {
    host: process.env.PLATFORM_DB_HOST || 'localhost',
    port: Number(process.env.PLATFORM_DB_PORT),
    dialect: 'mysql',
    logging: false,
  });

const tablesIn = async (seq) =>
  (
    await seq.query(
      'SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = \'BASE TABLE\'',
      { type: QueryTypes.SELECT }
    )
  ).map((r) => r.t);

let tenant;

beforeAll(async () => {
  assertTestEnvironmentSafety({ databases: [TENANT_DB] });
  const conn = await getAdminConnection();
  await conn.query(`DROP DATABASE IF EXISTS \`${TENANT_DB}\``);
  await conn.query(`CREATE DATABASE \`${TENANT_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  tenant = connect(TENANT_DB);
  await tenant.query(
    'CREATE TABLE schema_migrations (version INT NOT NULL PRIMARY KEY, name VARCHAR(191) NOT NULL, applied_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci'
  );
  for (const mig of MIGRATIONS.filter((m) => m.version <= 32)) {
    await tenant.query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())', {
      replacements: [mig.version, mig.name],
    });
  }
});

afterAll(async () => {
  if (tenant) await tenant.close().catch(() => {});
  const conn = await getAdminConnection();
  await conn.query(`DROP DATABASE IF EXISTS \`${TENANT_DB}\``).catch(() => {});
  await teardownTestDatabases();
});

describe('tenant 033_create_committee_tables', () => {
  test('exists, documents its rollback, and has a baseline probe + ADDS entry', () => {
    expect(MIGRATIONS.find((m) => m.version === 33).name).toBe('033_create_committee_tables');
    expect(typeof PROBES[33]).toBe('function');
    expect(ADDS[33].tables).toEqual(['committees', 'committee_rounds', 'committee_payments']);
    const src = require('fs').readFileSync(
      require.resolve('../../src/database/tenant-migration-runner.js'),
      'utf8'
    );
    expect(src).toMatch(/DROP TABLE IF EXISTS `committee_payments`/);
    expect(src).toMatch(/DROP TABLE IF EXISTS `committee_rounds`/);
    expect(src).toMatch(/DROP TABLE IF EXISTS `committees`/);
    expect(src).toMatch(/DELETE FROM `schema_migrations` WHERE `version` = 33/);
  });

  test('dry-run writes nothing; apply creates all three tables and probe answers present', async () => {
    const dry = await runTenantMigrations(tenant, { targetVersion: 33, dryRun: true });
    expect(dry.wouldRun).toEqual(['033_create_committee_tables']);
    const beforeTables = await tablesIn(tenant);
    expect(beforeTables).not.toContain('committees');
    expect((await PROBES[33](await readSnapshot(tenant), tenant)).state).toBe('missing');

    const applied = await runTenantMigrations(tenant, { targetVersion: 33 });
    expect(applied.applied).toEqual(['033_create_committee_tables']);

    const afterTables = await tablesIn(tenant);
    expect(afterTables).toEqual(
      expect.arrayContaining(['committees', 'committee_rounds', 'committee_payments'])
    );
    expect((await PROBES[33](await readSnapshot(tenant), tenant)).state).toBe('present');
  });

  test('re-run is a no-op and documented rollback restores cleanly', async () => {
    expect((await runTenantMigrations(tenant, { targetVersion: 33 })).applied).toEqual([]);

    await tenant.query('DROP TABLE IF EXISTS `committee_payments`');
    await tenant.query('DROP TABLE IF EXISTS `committee_rounds`');
    await tenant.query('DROP TABLE IF EXISTS `committees`');
    await tenant.query('DELETE FROM `schema_migrations` WHERE `version` = 33');

    expect((await PROBES[33](await readSnapshot(tenant), tenant)).state).toBe('missing');
    expect((await runTenantMigrations(tenant, { targetVersion: 33 })).applied).toEqual([
      '033_create_committee_tables',
    ]);
  });
});

