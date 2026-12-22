jest.mock('../../src/models/platform', () => ({
  User: {
    findOne: jest.fn(async () => ({ id: 'invitee-1', fullName: 'Invitee One' })),
    findByPk: jest.fn(async () => ({ id: 'invitee-1', fullName: 'Invitee One' })),
    sequelize: { where: jest.fn(() => ({})), fn: jest.fn(() => ({})), col: jest.fn(() => ({})) },
  },
}));
jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: jest.fn(async () => true) }));
jest.mock('../../src/services/subscription.service', () => ({ priceFirstPayment: jest.fn(async () => ({ joiningMinor: 0, securityMinor: 0 })) }));

const familyMembers = require('../../src/services/family-members.service');
const { priceFirstPayment } = require('../../src/services/subscription.service');
const { assertAudience } = require('../../src/services/membership-audience.service');

const makeModels = ({ slotState = 'ACCEPTED' } = {}) => {
  const today = new Date().toISOString().slice(0, 10);
  const endDate = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const primary = { id: 'primary-sub', userId: 'payer-1', branchId: 'branch-1', status: 'ACTIVE', startDate: today, endDate };
  const familyPlan = {
    id: 'family-plan-1', branchId: 'branch-1', pricingOptionId: 'option-1', maxMembers: 4, capacity: 4,
    pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL', pricingRules: [{ primaryAmount: 100, perAdditionalAmount: 40, durationUnit: 'MONTH', durationValue: 1 }],
    updatedAt: new Date(),
  };
  const option = {
    id: 'option-1', membershipPlanId: 'membership-plan-1', durationUnit: 'MONTH', durationValue: 1,
    price: 100, currency: 'USD', updatedAt: new Date(), get: () => ({ id: 'option-1', label: 'Monthly family', durationUnit: 'MONTH', durationValue: 1, price: 100, currency: 'USD' }),
  };
  const membershipPlan = { id: 'membership-plan-1', price: 100, joiningFee: 0, securityFee: 0, updatedAt: new Date() };
  const roster = [
    { id: 'family-member-1', slotNumber: 1, state: 'ACTIVE', userId: 'payer-1', memberSubscriptionId: primary.id },
    { id: 'family-member-2', slotNumber: 2, state: slotState, userId: 'invitee-1', memberSubscriptionId: null, relationship: 'SPOUSE' },
  ];
  return {
    family: { id: 'family-1', status: 'ACTIVE', familyPlanId: familyPlan.id, branchId: 'branch-1', primaryUserId: 'payer-1' },
    primary, roster,
    models: {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE', familyPlanId: familyPlan.id, branchId: 'branch-1', primaryUserId: 'payer-1' })) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => familyPlan) },
      FamilyMember: { findAll: jest.fn(async () => roster) },
      MembershipPricingOption: { findOne: jest.fn(async () => option) },
      MembershipPricingDiscountRule: { findAll: jest.fn(async () => []) },
      MembershipPlan: { findOne: jest.fn(async () => membershipPlan) },
      MemberSubscription: { findOne: jest.fn(async ({ where }) => (where.id === primary.id ? primary : null)) },
      MembershipPriceQuote: { create: jest.fn(async (quote) => quote) },
      Branch: { findByPk: jest.fn(async () => ({ timezone: 'UTC', currency: 'USD' })) },
    },
  };
};

const request = (models, grants = ['members.create', 'members.create.direct', 'members.pii.view']) => ({
  tenantDb: { models }, user: { id: 'staff-1' },
  grants: { has: (permission) => grants.includes(permission) },
});

beforeEach(() => jest.clearAllMocks());

describe('NEW-434 active family member-add quote', () => {
  test('prices only the additional member for the remaining active period', async () => {
    const { models } = makeModels();
    const result = await familyMembers.quoteAddMember(request(models), 'family-1', {
      identityType: 'EXISTING_USER', slotNumber: 2, email: 'INVITEE@example.test', relationship: 'SPOUSE',
    });

    expect(result).toMatchObject({
      member: { familyMemberId: 'family-member-2', slotNumber: 2, displayName: 'Invitee One', relationship: 'SPOUSE' },
      period: { startDate: new Date().toISOString().slice(0, 10) },
      allowedActions: { apply: { allowed: true, reasonCode: null }, request: { allowed: true, reasonCode: null } },
    });
    expect(result.total).toBeGreaterThan(0);
    expect(models.MembershipPriceQuote.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'payer-1', memberId: 'payer-1', membershipType: 'FAMILY',
      pricingSnapshot: expect.objectContaining({ operation: 'FAMILY_MEMBER_ADD', familyId: 'family-1', memberId: 'invitee-1' }),
    }));
    expect(assertAudience.mock.calls.map((call) => call[2])).toEqual(['payer-1', 'invitee-1']);
    expect(priceFirstPayment).toHaveBeenCalledWith(models, expect.objectContaining({ id: 'membership-plan-1' }), 'invitee-1', 'branch-1');
  });

  test('checks payer and added member independently so payer gender is never reused for the roster member', async () => {
    const { models } = makeModels();
    assertAudience.mockImplementation(async (_models, _plan, userId) => {
      if (userId === 'invitee-1') {
        const error = new Error('This member does not match the plan audience.');
        error.statusCode = 409; error.code = 'plan_audience_mismatch'; throw error;
      }
      return true;
    });
    try {
      await expect(familyMembers.quoteAddMember(request(models), 'family-1', {
        identityType: 'EXISTING_USER', slotNumber: 2, email: 'invitee@example.test', relationship: 'SPOUSE',
      })).rejects.toMatchObject({ statusCode: 409, code: 'plan_audience_mismatch' });
    } finally { assertAudience.mockImplementation(async () => true); }
    expect(assertAudience.mock.calls.map((call) => call[2])).toEqual(['payer-1', 'invitee-1']);
    expect(models.MembershipPriceQuote.create).not.toHaveBeenCalled();
  });

  test('rejects a member slot without accepted invitation or desk consent', async () => {
    const { models } = makeModels({ slotState: 'INVITED' });
    await expect(familyMembers.quoteAddMember(request(models), 'family-1', {
      identityType: 'EXISTING_USER', slotNumber: 2, email: 'invitee@example.test', relationship: 'SPOUSE',
    })).rejects.toMatchObject({ statusCode: 409, code: 'family_members_not_ready', data: { familyId: 'family-1', slots: [{ slotNumber: 2, state: 'INVITED' }] } });
    expect(models.MembershipPriceQuote.create).not.toHaveBeenCalled();
  });

  test('requires staff review when an additional member lowers the configured package price', async () => {
    const { models } = makeModels();
    models.FamilyMembershipPlan.findOne.mockResolvedValue({
      id: 'family-plan-1', branchId: 'branch-1', pricingOptionId: 'option-1', maxMembers: 4, capacity: 4,
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION',
      pricingRules: [
        { memberCount: 1, amount: 1000, durationUnit: 'MONTH', durationValue: 1 },
        { memberCount: 2, amount: 500, durationUnit: 'MONTH', durationValue: 1 },
      ], updatedAt: new Date(),
    });
    await expect(familyMembers.quoteAddMember(request(models), 'family-1', {
      identityType: 'EXISTING_USER', slotNumber: 2, email: 'invitee@example.test', relationship: 'SPOUSE',
    })).rejects.toMatchObject({ statusCode: 409, code: 'family_price_adjustment_required' });
    expect(models.MembershipPriceQuote.create).not.toHaveBeenCalled();
  });
});
