const { MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');
const { getPermission } = require('../../src/constants/permissions');

describe('NEW-426 gym-managed member gender contract', () => {
  test('uses the next tenant migration and never backfills profile gender', () => {
    const migration = MIGRATIONS.find((item) => item.version === 36);
    expect(TARGET_SCHEMA_VERSION).toBe(36);
    expect(migration.name).toBe('036_add_member_gym_gender');
    expect(migration.up.toString()).toMatch(/gym_gender/);
    expect(migration.up.toString()).not.toMatch(/member_profiles|profile.*gender|UPDATE\s+member_subscriptions/i);
  });

  test('catalogues branch-scoped view and manage permissions with the requested defaults', () => {
    expect(getPermission('members.gender.view').tiers).toEqual(['F', 'F', 'F', 'F', 'V', 'x', 'x']);
    expect(getPermission('members.gender.manage').tiers).toEqual(['F', 'F', 'F', 'F', 'x', 'x', 'x']);
  });
});
