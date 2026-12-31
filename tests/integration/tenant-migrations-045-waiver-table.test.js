const { QueryTypes } = require('sequelize');
const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { MIGRATIONS, runTenantMigrations } = require('../../src/database/tenant-migration-runner');

describe('Tenant migration 045 validates existing waiver request tables', () => {
  let tenant;
  const migration = () => MIGRATIONS.find((item) => item.version === 45);
  const reset = async () => {
    await tenant.query('DROP TABLE IF EXISTS joining_fee_waiver_requests');
    await tenant.query('DELETE FROM schema_migrations WHERE version=45');
  };
  const hasVersion45 = async () => {
    const rows = await tenant.query('SELECT version FROM schema_migrations WHERE version=45', { type: QueryTypes.SELECT });
    return rows.length === 1;
  };

  beforeAll(async () => {
    const harness = await setupTestDatabases();
    tenant = harness.tenant2.sequelize;
    await reset();
  });
  afterAll(async () => teardownTestDatabases());
  beforeEach(async () => reset());

  test('creates a fresh table and accepts a complete existing table idempotently', async () => {
    const first = await runTenantMigrations(tenant, { organizationId: 'migration-045-test', targetVersion: 45 });
    expect(first.applied).toContain('045_joining_fee_waiver_requests');
    expect(await hasVersion45()).toBe(true);
    const repeated = await migration().up(tenant, {});
    expect(repeated).toMatchObject({ tableCreated: false, tableValidated: true });
  });

  test('does not record v45 when an existing table is missing a required column', async () => {
    await migration().up(tenant, {});
    await tenant.query('ALTER TABLE joining_fee_waiver_requests DROP COLUMN reason');
    const dry = await runTenantMigrations(tenant, { organizationId: 'migration-045-test', targetVersion: 45, dryRun: true });
    expect(dry.wouldRun).toContain('045_joining_fee_waiver_requests');
    expect(await hasVersion45()).toBe(false);
    await expect(runTenantMigrations(tenant, { organizationId: 'migration-045-test', targetVersion: 45 }))
      .rejects.toThrow(/joining_fee_waiver_requests.*column.*reason/i);
    expect(await hasVersion45()).toBe(false);
  });

  test('does not record v45 when an existing table is missing a required index', async () => {
    await migration().up(tenant, {});
    await tenant.query('ALTER TABLE joining_fee_waiver_requests DROP INDEX ix_joining_fee_waiver_branch_status_requested');
    await expect(runTenantMigrations(tenant, { organizationId: 'migration-045-test', targetVersion: 45 }))
      .rejects.toThrow(/joining_fee_waiver_requests.*index.*ix_joining_fee_waiver_branch_status_requested/i);
    expect(await hasVersion45()).toBe(false);
  });

  test('rejects a required column with incorrect type or nullability', async () => {
    await migration().up(tenant, {});
    await tenant.query('ALTER TABLE joining_fee_waiver_requests MODIFY reason VARCHAR(100) NULL');
    await expect(migration().up(tenant, {})).rejects.toThrow(/column.*reason.*varchar\(500\).*NOT NULL/i);
  });

});
