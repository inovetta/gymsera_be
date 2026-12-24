const fs = require('fs');
const path = require('path');

jest.mock('../../src/models/platform', () => ({ Tenant: { findAll: jest.fn() } }));
jest.mock('../../src/database/TenantDbManager', () => ({ getConnection: jest.fn(), releaseAll: jest.fn() }));
jest.mock('../../src/services/family-tenant-link.service', () => ({ rememberMany: jest.fn(async (entries) => entries.length) }));

const TenantDbManager = require('../../src/database/TenantDbManager');
const links = require('../../src/services/family-tenant-link.service');
const { backfillFamilyTenantLinks, BATCH_SIZE, formatFailureOutput } = require('../../src/scripts/backfill-family-tenant-links');

describe('NEW-434 family tenant link backfill', () => {
  beforeEach(() => jest.clearAllMocks());

  test('loads dotenv before importing database modules in database CLI scripts', () => {
    const scripts = [
      'backfill-family-tenant-links.js',
      'audit-branch-limits.js',
      'debug-branch.js',
      'device-token-mode.js',
    ];
    for (const script of scripts) {
      const source = fs.readFileSync(path.join(__dirname, '../../src/scripts', script), 'utf8');
      const envLoad = source.indexOf("require('dotenv').config();");
      const firstDatabaseImport = source.search(/require\(['"](?:sequelize|\.\.\/models\/platform|\.\.\/database\/platform|\.\.\/database\/TenantDbManager)['"]\)/);
      expect(envLoad).toBeGreaterThanOrEqual(0);
      expect(firstDatabaseImport).toBeGreaterThan(envLoad);
    }
  });

  test('failure message is useful but excludes environment values, credentials and stack traces', () => {
    const env = {
      PLATFORM_DB_USER: 'synthetic-db-user',
      PLATFORM_DB_PASS: 'synthetic-db-password',
      PLATFORM_DB_HOST: 'synthetic-db-host.invalid',
      PLATFORM_DB_NAME: 'synthetic-db-name',
    };
    const error = new Error(`connect ECONNREFUSED 127.0.0.1:3306; Access denied for user '${env.PLATFORM_DB_USER}'@'localhost' (password=${env.PLATFORM_DB_PASS}); mysql://${env.PLATFORM_DB_USER}:${env.PLATFORM_DB_PASS}@${env.PLATFORM_DB_HOST}/${env.PLATFORM_DB_NAME}`);
    error.stack = `${error.message}\nstack-only-secret-marker`;
    const output = JSON.parse(formatFailureOutput(error, false, env));
    const message = output.message;

    expect(output).toMatchObject({ mode: 'DRY_RUN', failed: true });
    expect(message).toContain('Access denied');
    expect(message).not.toContain('127.0.0.1:3306');
    expect(message).not.toContain(env.PLATFORM_DB_USER);
    expect(message).not.toContain(env.PLATFORM_DB_PASS);
    expect(message).not.toContain(env.PLATFORM_DB_HOST);
    expect(message).not.toContain(env.PLATFORM_DB_NAME);
    expect(JSON.stringify(output)).not.toContain('mysql://');
    expect(JSON.stringify(output)).not.toContain('stack-only-secret-marker');
  });

  test('dry-run keyset-pages each source table with a fixed batch and writes no links', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1' };
    const member = { id: 'member-row-1', familySubscriptionId: family.id, userId: 'member-1' };
    const invitation = { id: 'invitation-1', familySubscriptionId: family.id, recipientUserId: 'recipient-1' };
    const page = (row) => jest.fn(async ({ where }) => String(where.id[require('sequelize').Op.gt]) === '' ? [row] : []);
    const models = {
      FamilySubscription: { findAll: page(family) },
      FamilyMember: { findAll: page(member) },
      FamilyInvitation: { findAll: page(invitation) },
    };
    TenantDbManager.getConnection.mockResolvedValue({
      models,
      sequelize: { getQueryInterface: () => ({ showAllTables: async () => ['family_subscriptions', 'family_members', 'family_invitations'] }) },
    });
    const result = await backfillFamilyTenantLinks({ tenants: [{ id: 'org-1', connectionStringEncrypted: 'test-only' }] });
    expect(BATCH_SIZE).toBe(500);
    for (const model of [models.FamilySubscription, models.FamilyMember, models.FamilyInvitation]) {
      expect(model.findAll).toHaveBeenCalledWith(expect.objectContaining({ limit: 500, raw: true, order: [['id', 'ASC']] }));
      expect(model.findAll.mock.calls[0][0].where.id[require('sequelize').Op.gt]).toBe('');
    }
    expect(result).toMatchObject({ tenantsScanned: 1, familyRowsScanned: 1, memberRowsScanned: 1, invitationRowsScanned: 1, userReferencesScanned: 4, tenantErrors: 0 });
    expect(links.rememberMany).not.toHaveBeenCalled();
  });

  test('apply passes one bounded idempotent batch to the link writer', async () => {
    const models = {
      FamilySubscription: { findAll: jest.fn(async ({ where }) => String(where.id[require('sequelize').Op.gt]) === ''
        ? [{ id: 'family-1', primaryUserId: 'payer-1', status: 'PENDING', paymentId: null }] : []) },
      FamilyMember: { findAll: jest.fn(async () => []) },
      FamilyInvitation: { findAll: jest.fn(async () => []) },
    };
    TenantDbManager.getConnection.mockResolvedValue({
      models,
      sequelize: { getQueryInterface: () => ({ showAllTables: async () => ['family_subscriptions', 'family_members', 'family_invitations'] }) },
    });
    const result = await backfillFamilyTenantLinks({ apply: true, tenants: [{ id: 'org-1', connectionStringEncrypted: 'test-only' }] });
    expect(links.rememberMany).toHaveBeenCalledWith([{ userId: 'payer-1', organizationId: 'org-1', familyId: 'family-1' }]);
    expect(result.linkRowsConsidered).toBe(1);
    expect(result.draftRowsScanned).toBe(1);
  });
});
