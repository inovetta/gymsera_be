jest.mock('../../src/services/subscription.service', () => ({ priceFirstPayment: jest.fn(async () => ({ joiningMinor: 0, securityMinor: 0 })) }));
jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: jest.fn(async () => true) }));
jest.mock('../../src/models/platform', () => ({
  User: {
    sequelize: { where: jest.fn(), fn: jest.fn(), col: jest.fn() },
    findOne: jest.fn(async () => ({ id: 'replacement-user', fullName: 'Replacement Person' })),
    findByPk: jest.fn(async () => ({ fullName: 'Departing Person' })),
  },
}));

const familyMembers = require('../../src/services/family-members.service');
const { User } = require('../../src/models/platform');

describe('NEW-434 replacement quote', () => {
  test('quotes an accepted, verified replacement and preserves the remaining family term', async () => {
    const endDate = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
    const oldMember = { id: 'family-member-old', familySubscriptionId: 'family-1', branchId: 'branch-1', slotNumber: 2, userId: 'old-user', relationship: 'SIBLING', state: 'ACTIVE', memberSubscriptionId: 'old-subscription' };
    const replacement = { id: 'family-member-new', familySubscriptionId: 'family-1', branchId: 'branch-1', slotNumber: 3, userId: 'replacement-user', relationship: 'SIBLING', state: 'ACCEPTED', memberSubscriptionId: null };
    const oldSubscription = { id: 'old-subscription', userId: 'old-user', branchId: 'branch-1', status: 'ACTIVE', membershipPlanId: 'membership-plan-1', pricingOptionId: 'family-option-1', startDate: '2026-01-01', endDate };
    const family = { id: 'family-1', branchId: 'branch-1', status: 'ACTIVE', familyPlanId: 'family-plan-1', primaryUserId: 'payer-1' };
    const option = { id: 'family-option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE', durationUnit: 'MONTH', durationValue: 1, price: 5000, currency: 'PKR', get: () => ({ durationUnit: 'MONTH', durationValue: 1, price: 5000, currency: 'PKR', membershipType: 'FAMILY', status: 'ACTIVE' }) };
    const quoteRows = [];
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMember: {
        findOne: jest.fn(async ({ where }) => where.id === oldMember.id ? oldMember : replacement),
        findAll: jest.fn(async () => [oldMember, replacement]),
      },
      FamilyInvitation: { findOne: jest.fn(async () => ({ status: 'ACCEPTED' })) },
      MemberSubscription: { findOne: jest.fn(async ({ where }) => where.id ? oldSubscription : null) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'family-plan-1', status: 'ACTIVE', pricingOptionId: option.id, updatedAt: new Date() })) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ ...option, get: option.get })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false, updatedAt: new Date() })) },
      Branch: { findOne: jest.fn(async () => ({ id: 'branch-1', currency: 'PKR', timezone: 'Asia/Karachi' })) },
      MembershipPricingDiscountRule: { findAll: jest.fn(async () => []) },
      MembershipPriceQuote: { create: jest.fn(async (row) => quoteRows.push(row)) },
    };
    User.findOne.mockResolvedValue({ id: 'replacement-user', fullName: 'Replacement Person' });
    User.findByPk.mockResolvedValue({ fullName: 'Departing Person' });
    const req = { user: { id: 'staff-1' }, grants: { has: (key) => ['members.create', 'members.create.direct', 'members.pii.view'].includes(key) }, tenantDb: { models } };

    const result = await familyMembers.quoteReplaceMember(req, family.id, oldMember.id, {
      replacement: { identityType: 'EXISTING_USER', email: 'replacement@example.test' }, relationship: 'SIBLING',
    });

    expect(result).toMatchObject({ familyId: family.id, oldMember: { familyMemberId: oldMember.id }, replacement: { familyMemberId: replacement.id }, period: { endDate }, allowedActions: { apply: { allowed: true }, request: { allowed: true } } });
    expect(quoteRows).toHaveLength(1);
    expect(quoteRows[0].pricingSnapshot).toMatchObject({ operation: 'FAMILY_MEMBER_REPLACE', oldMemberSubscriptionId: oldSubscription.id, newMemberId: 'replacement-user', replacementSlotNumber: 3 });
    expect(User.findOne).toHaveBeenCalled();
  });

  test('rejects invalid relationship values', async () => {
    await expect(familyMembers.quoteReplaceMember({}, 'family-1', 'member-1', { relationship: 'COUSIN' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
  });
});
