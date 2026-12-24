const mockCreateNotification = jest.fn(async (value) => value);
const mockSendEmail = jest.fn(async () => true);
const mockAssertInScope = jest.fn(async (_db, { memberId, genderScope }) => {
  if (genderScope === 'MALE_ONLY' && memberId === 'female-member') {
    const error = new Error('Member not found'); error.statusCode = 404; throw error;
  }
});
jest.mock('../../src/services/notifications.service', () => ({ createNotification: (...args) => mockCreateNotification(...args) }));
jest.mock('../../src/services/email.service', () => ({ sendFamilyInvitationUpdateEmail: (...args) => mockSendEmail(...args) }));
jest.mock('../../src/services/member-gender-scope.service', () => ({ assertInScope: (...args) => mockAssertInScope(...args) }));
jest.mock('../../src/services/access.service', () => ({ resolve: jest.fn(async (_db, _org, userId) => ({ has: (key) => key === 'family.view', genderScope: userId === 'hidden-staff' ? 'MALE_ONLY' : 'BOTH' })) }));
jest.mock('../../src/models/platform', () => ({
  User: { findByPk: jest.fn(async () => ({ email: 'verified@example.invalid', isVerified: true, contactless: false, loginDisabled: false })) },
  Tenant: { findByPk: jest.fn(async () => null) },
}));

const { notifyFamilyEvent } = require('../../src/services/family-notifications.service');

describe('NEW-434 family lifecycle notifications', () => {
  beforeEach(() => { jest.clearAllMocks(); });

  test('notifies payer, members, and visible branch staff with privacy-safe deep links and metadata', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1', branchId: 'branch-1', familyPlanId: 'plan-1' };
    const members = [
      { id: 'family-member-1', slotNumber: 1, userId: 'payer-1', state: 'ACTIVE' },
      { id: 'family-member-2', slotNumber: 2, userId: 'female-member', state: 'ACTIVE' },
      { id: 'family-member-old', slotNumber: 3, userId: 'former-member', state: 'REMOVED' },
    ];
    const tenantDb = { organizationId: 'org-1', models: {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMember: { findAll: jest.fn(async () => members) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ name: 'Family Gold' })) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
      RoleAssignment: { findAll: jest.fn(async () => [
        { userId: 'visible-staff', scopeType: 'BRANCH', branchLinks: [{ branchId: family.branchId }] },
        { userId: 'hidden-staff', scopeType: 'BRANCH', branchLinks: [{ branchId: family.branchId }] },
      ]) },
      RoleAssignmentBranch: {},
    } };
    await notifyFamilyEvent(tenantDb, family.id, 'family_member_added', { familyMemberId: 'family-member-2', memberSubscriptionId: 'sub-2' });
    const calls = mockCreateNotification.mock.calls.map(([value]) => value);
    expect(calls.map((value) => value.userId).sort()).toEqual(['female-member', 'payer-1', 'visible-staff']);
    expect(calls.filter((value) => value.role === 'staff')).toHaveLength(1);
    expect(calls.find((value) => value.role === 'staff').deepLink).toBe('/host/families/family-1?businessId=business-1&branchId=branch-1');
    expect(calls.filter((value) => value.role === 'traveler').every((value) => value.deepLink === '/traveler/families/family-1?businessId=business-1&branchId=branch-1')).toBe(true);
    expect(calls.every((value) => value.metadataJson.event === 'family_member_added' && value.metadataJson.planName === 'Family Gold'
      && value.metadataJson.organizationId === 'org-1' && value.metadataJson.businessId === 'business-1' && value.metadataJson.branchId === 'branch-1')).toBe(true);
    expect(calls.every((value) => !Object.keys(value.metadataJson).some((key) => /email|phone|contact|token|fingerprint|pin|account/i.test(key)))).toBe(true);
    expect(calls.some((value) => value.userId === 'hidden-staff')).toBe(false);
    expect(calls.some((value) => value.userId === 'former-member')).toBe(false);
    expect(mockSendEmail).toHaveBeenCalledWith('verified@example.invalid', 'family_member_added', 'Family Gold', 'Family Gold', family.id, { businessId: 'business-1', branchId: 'branch-1' });
  });

  test('notifies a removed participant about removal without including removed users in future events', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1', branchId: 'branch-1', familyPlanId: 'plan-1' };
    const tenantDb = { organizationId: 'org-1', models: {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMember: { findAll: jest.fn(async () => [{ id: 'old-member', userId: 'former-member', state: 'REMOVED' }]) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ name: 'Family Gold' })) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
    } };
    await notifyFamilyEvent(tenantDb, family.id, 'family_member_removed', { memberUserId: 'former-member' });
    expect(mockCreateNotification.mock.calls.map(([value]) => value.userId).sort()).toEqual(['former-member', 'payer-1']);
  });
});
