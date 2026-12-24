const crypto = require('crypto');
const { QueryTypes } = require('sequelize');
const { setupTestDatabases, teardownTestDatabases } = require('../harness');
const { runTenantMigrations, MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');

describe('Tenant migration 044 family invitation list indexes', () => {
  let tenantSeq;
  beforeAll(async () => {
    const harness = await setupTestDatabases();
    tenantSeq = harness.tenant2.sequelize;
  });
  afterAll(async () => teardownTestDatabases());

  const migration = () => MIGRATIONS.find((item) => item.version === 44);
  const indexRows = () => tenantSeq.query(
    'SELECT DISTINCT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?',
    { replacements: ['family_invitations', 'ix_family_invitations_recipient_expiry'], type: QueryTypes.SELECT },
  );

  test('dry-run reports v44 without changing index or schema_migrations', async () => {
    if ((await indexRows()).length) await tenantSeq.query('ALTER TABLE family_invitations DROP INDEX ix_family_invitations_recipient_expiry');
    await tenantSeq.query('DELETE FROM schema_migrations WHERE version=44');
    const result = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 44, dryRun: true });
    expect(TARGET_SCHEMA_VERSION).toBe(44);
    expect(result.wouldRun).toContain('044_family_invitation_list_indexes');
    expect(await indexRows()).toEqual([]);
    const rows = await tenantSeq.query('SELECT version FROM schema_migrations WHERE version=44', { type: QueryTypes.SELECT });
    expect(rows).toEqual([]);
  });

  test('applies idempotently, serves both EXPLAIN query shapes, and rolls back cleanly', async () => {
    const applied = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 44 });
    expect(applied.applied).toContain('044_family_invitation_list_indexes');
    const repeated = await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 44 });
    expect(repeated.applied).toEqual([]);
    expect(await indexRows()).toHaveLength(1);

    const targetRecipient = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const samples = Array.from({ length: 1000 }, (_, index) => ({
      id: crypto.randomUUID(), familySubscriptionId: crypto.randomUUID(), familyMemberId: crypto.randomUUID(),
      contactType: 'EMAIL', recipientUserId: index === 0 ? targetRecipient : crypto.randomUUID(),
      status: 'INVITED', expiresAt: new Date(Date.now() + 86400000), invitedByUserId: crypto.randomUUID(),
      createdAt: new Date(Date.now() - index * 1000), updatedAt: new Date(),
    }));
    await tenantSeq.models.FamilyInvitation.bulkCreate(samples);

    const listPlan = await tenantSeq.query(
      `EXPLAIN SELECT fi.id FROM family_invitations AS fi
        WHERE fi.recipient_user_id = ? AND fi.status = 'INVITED' AND fi.expires_at > NOW()
        ORDER BY fi.created_at DESC, fi.id ASC LIMIT 101`,
      { replacements: [targetRecipient], type: QueryTypes.SELECT },
    );
    const expiryPlan = await tenantSeq.query(
      `EXPLAIN SELECT fi.id FROM family_invitations AS fi
        WHERE fi.recipient_user_id = ? AND fi.status = 'INVITED' AND fi.expires_at <= NOW()
        ORDER BY fi.expires_at ASC, fi.id ASC LIMIT 20`,
      { replacements: [targetRecipient], type: QueryTypes.SELECT },
    );
    expect(listPlan[0].key).toBe('ix_family_invitations_recipient_expiry');
    expect(expiryPlan[0].key).toBe('ix_family_invitations_recipient_expiry');

    await migration().rollback(tenantSeq);
    expect(await indexRows()).toEqual([]);
    const tracking = await tenantSeq.query('SELECT version FROM schema_migrations WHERE version=44', { type: QueryTypes.SELECT });
    expect(tracking).toEqual([]);
    await runTenantMigrations(tenantSeq, { organizationId: 'test-tenant-2', targetVersion: 44 });
  });
});
