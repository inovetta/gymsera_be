jest.mock('../../src/models/platform', () => ({ Tenant: { findAll: jest.fn() } }));
jest.mock('../../src/database/TenantDbManager', () => ({ getConnection: jest.fn(), releaseAll: jest.fn() }));
jest.mock('../../src/services/family-tenant-link.service', () => ({ rememberMany: jest.fn(async (entries) => entries.length) }));

const TenantDbManager = require('../../src/database/TenantDbManager');
const links = require('../../src/services/family-tenant-link.service');
const { backfillFamilyTenantLinks, BATCH_SIZE } = require('../../src/scripts/backfill-family-tenant-links');

describe('NEW-434 family tenant link backfill', () => {
  beforeEach(() => jest.clearAllMocks());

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
