const familyPlans = require('../../src/services/family-plan.service');
const membershipPlansController = require('../../src/controllers/membership-plans.controller');

describe('NEW-434 staff family plans for sale', () => {
  afterEach(() => jest.restoreAllMocks());

  test('returns only active plans with selling fields and server rule summaries', async () => {
    jest.spyOn(membershipPlansController, 'assertPlanAudienceScope').mockResolvedValue(true);
    const familyPlan = {
      id: 'family-plan-1', name: 'Household', branchId: 'branch-1', pricingOptionId: 'option-1', capacity: 4,
      minMembers: 2, maxMembers: 4, allowUnderfilledActivation: false,
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 5000, perAdditionalAmount: 1500 }],
    };
    const req = { query: { forSale: 'true' }, grants: { isOwner: true }, tenantDb: { models: {
      FamilyMembershipPlan: { findAll: jest.fn(async () => [familyPlan]) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ membershipPlanId: 'plan-1' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1' })) },
      Branch: { findOne: jest.fn(async () => ({ currency: 'PKR' })) },
    } } };

    await expect(familyPlans.list(req, {})).resolves.toEqual([{
      id: 'family-plan-1', name: 'Household', branchId: 'branch-1', pricingOptionId: 'option-1', capacity: 4,
      minMembers: 2, maxMembers: 4, allowUnderfilledActivation: false, pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: familyPlan.pricingRules,
      summary: ['PKR 5,000 for the first member + PKR 1,500 per additional member / month'],
    }]);
    expect(req.tenantDb.models.FamilyMembershipPlan.findAll).toHaveBeenCalledWith(expect.objectContaining({ where: { status: 'ACTIVE' } }));
  });
});
