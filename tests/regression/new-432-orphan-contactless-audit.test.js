const { countOrphanContactlessUsers, BATCH_SIZE } = require('../../scripts/list-orphan-contactless-users');

test('contactless audit scans in bounded batches and returns counts without identities or writes', async () => {
  const users = [{ id: 'member-with-profile' }, { id: 'member-with-subscription' }, { id: 'orphan-user' }];
  const tenant = { id: 'tenant-1', connectionStringEncrypted: 'encrypted-placeholder' };
  const profileRows = [{ userId: 'member-with-profile' }];
  const subscriptionRows = [{ userId: 'member-with-subscription' }];
  const platformLinks = [{ userId: 'member-with-profile' }];
  const selectCalls = [];
  const tenantDbManager = {
    getConnection: jest.fn().mockResolvedValue({
      models: {
        MemberProfile: { findAll: jest.fn(async (options) => { selectCalls.push(['profiles', options]); return profileRows; }) },
        MemberSubscription: { findAll: jest.fn(async (options) => { selectCalls.push(['subscriptions', options]); return subscriptionRows; }) },
      },
    }),
    release: jest.fn().mockResolvedValue(undefined),
  };
  const result = await countOrphanContactlessUsers({
    User: { findAll: jest.fn().mockResolvedValue(users) },
    Tenant: { findAll: jest.fn().mockResolvedValue([tenant]) },
    UserGymMembership: { findAll: jest.fn().mockResolvedValue(platformLinks) },
    tenantDbManager,
  });

  expect(BATCH_SIZE).toBe(250);
  expect(result).toEqual({
    dryRun: true,
    contactlessUsersScanned: 3,
    contactlessUsersWithoutTenantRows: 1,
    tenantRowsMissingPlatformIndex: 1,
    provisionedTenantsScanned: 1,
  });
  expect(JSON.stringify(result)).not.toMatch(/member-with-profile|member-with-subscription|orphan-user|encrypted-placeholder/);
  expect(selectCalls).toHaveLength(2);
  for (const [, options] of selectCalls) expect(options.attributes).toEqual(['userId']);
  expect(tenantDbManager.release).toHaveBeenCalledWith('tenant-1');
});
