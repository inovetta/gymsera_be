const { Sequelize, QueryTypes } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { PLATFORM_MIGRATIONS, PLATFORM_TARGET_VERSION, runPlatformMigrations } = require('../../src/database/platform-migrations');
const fs = require('fs');
const path = require('path');

const SCRATCH_DB = 'gymsera_test_platform_mig_p041';

describe('Platform migration p041 family tenant routing', () => {
  let seq;
  beforeAll(async () => {
    assertTestEnvironmentSafety({ databases: [SCRATCH_DB] });
    const conn = await getAdminConnection();
    await conn.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``);
    await conn.query(`CREATE DATABASE \`${SCRATCH_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    seq = new Sequelize(SCRATCH_DB, process.env.PLATFORM_DB_USER || 'root', process.env.PLATFORM_DB_PASS || '', {
      host: process.env.PLATFORM_TEST_DB_HOST || process.env.PLATFORM_DB_HOST || 'localhost',
      port: Number(process.env.PLATFORM_DB_PORT), dialect: 'mysql', logging: false,
    });
    await seq.query('CREATE TABLE schema_migrations (version INT NOT NULL PRIMARY KEY, name VARCHAR(255) NOT NULL, applied_at DATETIME NOT NULL) ENGINE=InnoDB');
    for (const migration of PLATFORM_MIGRATIONS.filter((item) => item.version < 41)) {
      await seq.query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())', { replacements: [migration.version, migration.name] });
    }
  });
  afterAll(async () => {
    if (seq) await seq.close().catch(() => {});
    const conn = await getAdminConnection();
    await conn.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``).catch(() => {});
    await teardownTestDatabases();
  });

  test('v41 migration is additive, dry-run is read-only, and reruns are idempotent', async () => {
    const migration = PLATFORM_MIGRATIONS.find((item) => item.version === 41);
    expect(migration?.name).toBe('p041_user_family_tenant_links');
    expect(PLATFORM_TARGET_VERSION).toBeGreaterThanOrEqual(41);
    expect(fs.readFileSync(path.resolve(__dirname, '../../src/database/platform-migrations.js'), 'utf8')).toContain('The table is derived');

    const preview = await runPlatformMigrations(seq, { targetVersion: 41, dryRun: true });
    expect(preview.wouldRun).toContain('p041_user_family_tenant_links');
    const before = await seq.query("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_family_tenant_links'", { type: QueryTypes.SELECT });
    expect(before).toHaveLength(0);

    const applied = await runPlatformMigrations(seq, { targetVersion: 41 });
    expect(applied.applied).toContain('p041_user_family_tenant_links');
    const columns = await seq.query("SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_family_tenant_links'", { type: QueryTypes.SELECT });
    expect(columns.map((row) => row.COLUMN_NAME)).toEqual(expect.arrayContaining(['id', 'user_id', 'organization_id', 'target_type', 'target_id', 'created_at', 'updated_at']));
    const indexes = await seq.query('SHOW INDEX FROM user_family_tenant_links', { type: QueryTypes.SELECT });
    expect(indexes.some((row) => row.Key_name === 'user_family_tenant_entity_uq' && Number(row.Non_unique) === 0)).toBe(true);
    expect(indexes.some((row) => row.Key_name === 'user_family_tenant_user_org')).toBe(true);
    expect(indexes.some((row) => row.Key_name === 'user_family_tenant_org_type')).toBe(true);
    const repeated = await runPlatformMigrations(seq, { targetVersion: 41 });
    expect(repeated.applied).toHaveLength(0);
    await migration.up(seq);
    const count = await seq.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'user_family_tenant_links'", { type: QueryTypes.SELECT });
    expect(Number(count[0].n)).toBe(1);
  });
});
