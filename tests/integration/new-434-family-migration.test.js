/** NEW-434 4a: migration 042 is tenant-scoped, additive, dry-run safe, idempotent and removable only while empty. */
const { Sequelize, QueryTypes } = require('sequelize');
const { assertTestEnvironmentSafety, getAdminConnection, teardownTestDatabases } = require('../harness');
const { runTenantMigrations, MIGRATIONS } = require('../../src/database/tenant-migration-runner');
const { PROBES, readSnapshot } = require('../../src/database/tenant-schema-baseline');
const registerTenantModels = require('../../src/models/tenant');

const PREFIX = 'gymsera_test_new434_mig';
const DBS = [`${PREFIX}_a`, `${PREFIX}_b`];
const migration = MIGRATIONS.find((item) => item.version === 42);
const connect = (db) => new Sequelize(db, process.env.TENANT_TEST_DB_USER || process.env.TENANT_DB_USER || 'root', process.env.TENANT_TEST_DB_PASS ?? process.env.TENANT_DB_PASS ?? '', {
  host: process.env.TENANT_TEST_DB_HOST || process.env.TENANT_DB_HOST || '127.0.0.1',
  port: Number(process.env.TENANT_TEST_DB_PORT || process.env.TENANT_DB_PORT || 3308),
  dialect: 'mysql',
  logging: false,
});
let dbA;
let dbB;

beforeAll(async () => {
  assertTestEnvironmentSafety({ databases: DBS });
  const admin = await getAdminConnection();
  for (const db of DBS) {
    await admin.query(`DROP DATABASE IF EXISTS \`${db}\``);
    await admin.query(`CREATE DATABASE \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  }
  dbA = connect(DBS[0]);
  dbB = connect(DBS[1]);
  await Promise.all([dbA.authenticate(), dbB.authenticate()]);
});

afterAll(async () => {
  await Promise.all([dbA?.close(), dbB?.close()]);
  const admin = await getAdminConnection();
  for (const db of DBS) await admin.query(`DROP DATABASE IF EXISTS \`${db}\``).catch(() => {});
  await teardownTestDatabases();
});

test('042 previews without writes, applies and reruns safely, isolates tenants, and refuses rollback with data', async () => {
  expect(migration).toBeDefined();
  const tables = ['family_membership_plans', 'family_subscriptions', 'family_members', 'family_invitations', 'family_member_consents', 'family_roster_events'];
  const dry = await runTenantMigrations(dbA, { migrations: [migration], targetVersion: 42, dryRun: true });
  expect(dry.wouldRun).toEqual(['042_family_membership']);
  for (const table of tables) expect(await dbA.getQueryInterface().describeTable(table).catch(() => null)).toBeNull();

  const syncedModels = registerTenantModels(dbB);
  const modelNames = ['FamilyMembershipPlan', 'FamilySubscription', 'FamilyMember', 'FamilyInvitation', 'FamilyMemberConsent', 'FamilyRosterEvent'];
  for (const modelName of modelNames) {
    expect(syncedModels[modelName]).toBeDefined();
    await syncedModels[modelName].sync();
  }
  expect(syncedModels.FamilyMember.associations.subscription.target).toBe(syncedModels.MemberSubscription);
  expect(syncedModels.MemberSubscription.associations.familyMemberLinks.target).toBe(syncedModels.FamilyMember);
  await Promise.all([
    runTenantMigrations(dbA, { migrations: [migration], targetVersion: 42 }),
    runTenantMigrations(dbA, { migrations: [migration], targetVersion: 42 }),
  ]);
  await runTenantMigrations(dbB, { migrations: [migration], targetVersion: 42 });
  expect((await dbA.query('SELECT COUNT(*) AS n FROM schema_migrations WHERE version=42', { type: QueryTypes.SELECT }))[0].n).toBe(1);
  for (const table of tables) {
    expect(await dbA.getQueryInterface().describeTable(table)).toBeTruthy();
    expect(await dbB.getQueryInterface().describeTable(table)).toBeTruthy();
  }
  const indexes = await dbA.query('SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=\'family_members\'', { type: QueryTypes.SELECT });
  expect(indexes.map((row) => row.INDEX_NAME)).toEqual(expect.arrayContaining(['uq_family_members_live_identity', 'uq_family_members_slot', 'ix_family_members_subscription_state']));
  expect((await PROBES[42](await readSnapshot(dbA))).state).toBe('present');
  const syncedIdentity = await dbB.getQueryInterface().describeTable('family_members');
  expect(syncedIdentity.active_identity_key).toBeDefined();
  const invitationColumns = await dbA.getQueryInterface().describeTable('family_invitations');
  expect(invitationColumns.recipient_user_id).toBeDefined();
  expect((await dbA.getQueryInterface().describeTable('family_member_consents')).confirmation_note).toBeDefined();
  const [memberState] = await dbA.query(
    'SELECT COLUMN_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
    { replacements: ['family_members', 'state'], type: QueryTypes.SELECT }
  );
  expect(memberState.COLUMN_TYPE).toContain('DESK_CONSENTED');
  expect(memberState.COLUMN_TYPE).toContain('DECLINED');
  const [identityKey] = await dbA.query(
    'SELECT GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND COLUMN_NAME=?',
    { replacements: ['family_members', 'active_identity_key'], type: QueryTypes.SELECT }
  );
  expect(identityKey.GENERATION_EXPRESSION).toContain('ACCEPTED');
  expect(identityKey.GENERATION_EXPRESSION).toContain('DESK_CONSENTED');
  const memberColumns = '(id,family_subscription_id,branch_id,slot_number,user_id,relationship,state,created_at,updated_at)';
  const samePerson = '\'55555555-5555-4555-8555-555555555555\',\'66666666-6666-4666-8666-666666666666\',\'22222222-2222-4222-8222-222222222222\',1,\'44444444-4444-4444-8444-444444444444\',\'CHILD\',\'READY\',NOW(),NOW()';
  await dbB.query('INSERT INTO family_members ' + memberColumns + ' VALUES (' + samePerson + ')');
  await expect(dbB.query(
    'INSERT INTO family_members ' + memberColumns +
    ' VALUES (\'77777777-7777-4777-8777-777777777777\',\'88888888-8888-4888-8888-888888888888\',\'22222222-2222-4222-8222-222222222222\',1,\'44444444-4444-4444-8444-444444444444\',\'CHILD\',\'READY\',NOW(),NOW())'
  )).rejects.toMatchObject({ name: 'SequelizeUniqueConstraintError' });
  expect((await runTenantMigrations(dbA, { migrations: [migration], targetVersion: 42 })).applied).toEqual([]);

  await dbA.query('INSERT INTO family_membership_plans (id,branch_id,pricing_option_id,name,capacity,min_members,max_members,pricing_method,pricing_rules,allow_underfilled_activation,status,created_at,updated_at) VALUES (\'11111111-1111-4111-8111-111111111111\',\'22222222-2222-4222-8222-222222222222\',\'33333333-3333-4333-8333-333333333333\',\'Test\',2,2,2,\'PERCENT_BY_SIZE\',\'[]\',0,\'DRAFT\',NOW(),NOW())');
  await expect(migration.rollback(dbA)).rejects.toThrow(/contains family data/);
  expect(await dbB.getQueryInterface().describeTable('family_membership_plans')).toBeTruthy();
  await dbA.query('DELETE FROM family_membership_plans');
  await migration.rollback(dbA);
  for (const table of tables) expect(await dbA.getQueryInterface().describeTable(table).catch(() => null)).toBeNull();
  expect((await dbB.query('SELECT COUNT(*) AS n FROM family_membership_plans', { type: QueryTypes.SELECT }))[0].n).toBe(0);
});
