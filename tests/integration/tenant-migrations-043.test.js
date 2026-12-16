const { QueryTypes } = require('sequelize');
const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { runTenantMigrations } = require('../../src/database/tenant-migration-runner');

describe('Tenant migration 043 referral partners', () => {
  let tenantSeq;
  beforeAll(async () => {
    const h = await setupTestDatabases();
    tenantSeq = h.tenant2.sequelize;
  });
  afterAll(async () => teardownTestDatabases());

  const tableNames = async () => tenantSeq.query(
    'SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME LIKE \'referral_%\' ORDER BY TABLE_NAME',
    { type: QueryTypes.SELECT }
  );

  test('dry-run reports migration 043 and creates no referral tables', async () => {
    await tenantSeq.query('DELETE FROM schema_migrations WHERE version >= 43');
    for (const { name } of await tableNames()) await tenantSeq.query(`DROP TABLE \`${name}\``);
    const result = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', dryRun: true, targetVersion: 43 });
    expect(result.wouldRun).toContain('043_referral_partners');
    expect(await tableNames()).toEqual([]);
    const [row] = await tenantSeq.query('SELECT version FROM schema_migrations WHERE version=43', { type: QueryTypes.SELECT });
    expect(row).toBeUndefined();
  });

  test('creates four additive tables and is idempotent', async () => {
    const first = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 43 });
    expect(first.applied).toContain('043_referral_partners');
    expect((await tableNames()).map((row) => row.name)).toEqual([
      'referral_events', 'referral_invitations', 'referral_partners', 'referral_programmes',
    ]);
    const [indexes] = await tenantSeq.query(
      "SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='referral_invitations' AND INDEX_NAME='uq_referral_active_contact'",
      { type: QueryTypes.SELECT }
    );
    expect(Number(indexes.n)).toBe(1);
    const again = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 43 });
    expect(again.applied).not.toContain('043_referral_partners');
  });
});
