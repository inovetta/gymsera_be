const { Sequelize, QueryTypes } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { PLATFORM_MIGRATIONS, PLATFORM_TARGET_VERSION, runPlatformMigrations } = require('../../src/database/platform-migrations');
const fs = require('fs');
const path = require('path');

const SCRATCH_DB = 'gymsera_test_platform_mig_p040';
const GENDER_TABLES = ['user_gender_changes', 'user_gender_sync'];

describe('Platform migration p040 account gender', () => {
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
    for (const migration of PLATFORM_MIGRATIONS.filter((item) => item.version < 40)) {
      await seq.query('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, NOW())', { replacements: [migration.version, migration.name] });
    }
    await seq.query('CREATE TABLE users (id CHAR(36) BINARY NOT NULL PRIMARY KEY, email VARCHAR(150) NOT NULL) ENGINE=InnoDB');
    await seq.query('INSERT INTO users (id, email) VALUES (\'u1\', \'u1@example.test\')');
  });
  afterAll(async () => {
    if (seq) await seq.close().catch(() => {});
    const conn = await getAdminConnection();
    await conn.query(`DROP DATABASE IF EXISTS \`${SCRATCH_DB}\``).catch(() => {});
    await teardownTestDatabases();
  });

  test('v40 is the target and includes the documented rollback', () => {
    const migration = PLATFORM_MIGRATIONS.find((item) => item.version === 40);
    expect(migration?.name).toBe('p040_user_gender_and_change_log');
    expect(PLATFORM_TARGET_VERSION).toBeGreaterThanOrEqual(40);
    expect(fs.readFileSync(path.resolve(__dirname, '../../src/database/platform-migrations.js'), 'utf8')).toContain('ROLLBACK: this migration is additive');
  });

  test('dry-run changes nothing; apply adds nullable enums and idempotent outbox tables; second apply is a no-op', async () => {
    const preview = await runPlatformMigrations(seq, { targetVersion: 40, dryRun: true });
    expect(preview.wouldRun).toContain('p040_user_gender_and_change_log');
    const before = await seq.query('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'users\' AND COLUMN_NAME = \'gender\'', { type: QueryTypes.SELECT });
    expect(before).toHaveLength(0);
    for (const table of GENDER_TABLES) {
      const rows = await seq.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', { replacements: [table], type: QueryTypes.SELECT });
      expect(rows).toHaveLength(0);
    }
    const applied = await runPlatformMigrations(seq, { targetVersion: 40 });
    expect(applied.applied).toContain('p040_user_gender_and_change_log');
    const column = await seq.query('SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'users\' AND COLUMN_NAME = \'gender\'', { type: QueryTypes.SELECT });
    expect(column[0]).toEqual(expect.objectContaining({ type: 'enum(\'MALE\',\'FEMALE\',\'OTHER\')', nullable: 'YES' }));
    const user = await seq.query('SELECT email, gender FROM users WHERE id = \'u1\'', { type: QueryTypes.SELECT });
    expect(user[0]).toEqual({ email: 'u1@example.test', gender: null });
    const fields = await seq.query('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'user_gender_sync\'', { type: QueryTypes.SELECT });
    expect(fields.map((row) => row.COLUMN_NAME)).toEqual(expect.arrayContaining([
      'user_id', 'organization_id', 'target_gender', 'previous_tenant_gender', 'status', 'version',
      'lease_until', 'lease_token', 'attempts', 'last_error',
    ]));
    const indices = await seq.query('SHOW INDEX FROM user_gender_sync', { type: QueryTypes.SELECT });
    expect(indices.some((row) => row.Key_name === 'user_gender_sync_user_tenant_uq')).toBe(true);
    expect(indices.some((row) => row.Key_name === 'user_gender_sync_claim_lease')).toBe(true);
    const repeated = await runPlatformMigrations(seq, { targetVersion: 40 });
    expect(repeated.applied).toHaveLength(0);
    await PLATFORM_MIGRATIONS.find((item) => item.version === 40).up(seq);
    const afterDirectReplay = await seq.query('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = \'user_gender_sync\'', { type: QueryTypes.SELECT });
    expect(afterDirectReplay.map((row) => row.COLUMN_NAME)).toEqual(expect.arrayContaining(['version', 'lease_until', 'lease_token', 'previous_tenant_gender']));
  });
});
