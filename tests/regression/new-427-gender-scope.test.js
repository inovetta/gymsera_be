const { MIGRATIONS, TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');
const { getPermission } = require('../../src/constants/permissions');
const accessService = require('../../src/services/access.service');
const fs = require('fs');
const path = require('path');
const genderScope = require('../../src/services/member-gender-scope.service');
const memberRouteRegistry = require('../../src/guards/member-gender-scope.registry');
const teamService = require('../../src/services/team.service');

describe('NEW-427 staff member gender scope contract', () => {
  test('adds migration 037 for a per-assignment branch scope with BOTH default', () => {
    const migration = MIGRATIONS.find((item) => item.version === 37);
    expect(TARGET_SCHEMA_VERSION).toBeGreaterThanOrEqual(37);
    expect(migration.name).toBe('037_staff_member_gender_scope');
    expect(migration.up.toString()).toMatch(/gender_scope/);
    expect(migration.up.toString()).toMatch(/BOTH/);
  });

  test('publishes the scope-management permission to Owner and Org Admin only by default', () => {
    expect(getPermission('members.gender_scope.manage').tiers).toEqual(['F', 'F', 'x', 'x', 'x', 'x', 'x']);
  });

  test('resolved grants carry a genderScope capability and preserve owner immunity', () => {
    expect(accessService.ownerGrants().genderScope).toBe('BOTH');
    expect(accessService.Grants.prototype.toJSON.toString()).toMatch(/genderScope/);
    expect(accessService.Grants.fromJSON({ genderScope: 'MALE_ONLY' }).genderScope).toBe('MALE_ONLY');
  });

  test('publishes the client capability and error contract', () => {
    const docs = fs.readFileSync(path.join(__dirname, '../../docs/changes/NEW-427.md'), 'utf8');
    expect(docs).toContain('callerCapabilities');
    expect(docs).toContain('genderScope');
    expect(docs).toContain('gender_out_of_scope');
    expect(docs).toContain('404');
  });

  test.each([
    ['BOTH', 'MALE', true], ['BOTH', 'FEMALE', true], ['BOTH', null, true],
    ['MALE_ONLY', 'MALE', true], ['MALE_ONLY', 'FEMALE', false], ['MALE_ONLY', null, true],
    ['FEMALE_ONLY', 'MALE', false], ['FEMALE_ONLY', 'FEMALE', true], ['FEMALE_ONLY', null, true],
  ])('enforces scope matrix %s/%s', (setting, memberGender, expected) => {
    expect(genderScope.allows(setting, memberGender)).toBe(expected);
  });

  test('requires an explicit member-returning route registry', () => {
    expect(memberRouteRegistry).toEqual(expect.arrayContaining([
      'gyms.members.list', 'host.members.list', 'users.member.detail', 'attendance.member.history',
    ]));
  });

  test('does not make ordinary assignment reads reject Org Admins', () => {
    expect(teamService.getAssignment.toString()).not.toContain('gender_scope_immutable');
    expect(teamService.setGenderScope.toString()).toContain('gender_scope_immutable');
  });
});
