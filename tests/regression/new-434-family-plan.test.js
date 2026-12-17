const familyPlans = require('../../src/services/family-plan.service');
const { getPermission } = require('../../src/constants/permissions');

const valid = {
  branchId: 'branch-1', pricingOptionId: 'option-1', name: 'Household', capacity: 4,
  minMembers: 2, maxMembers: 4, pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
  pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 1000, perAdditionalAmount: 500 }],
};

describe('NEW-434 family plan configuration', () => {
  test('catalogues family plan management as a branch permission and keeps checkout tier separate', () => {
    expect(getPermission('family.manage').tiers).toEqual(['D', 'D', 'D', 'D', 'x', 'x', 'x']);
    expect(getPermission('family.manage').approvable).toBe(false);
    expect(getPermission('subscriptions.create').approvable).toBe(true);
  });

  test('rejects invalid member bounds and overlapping or incomplete percentage ranges', () => {
    expect(() => familyPlans.validateRules({ ...valid, minMembers: 0 })).toThrow();
    expect(() => familyPlans.validateRules({
      ...valid, pricingMethod: 'PERCENT_BY_SIZE',
      pricingRules: [{ minMembers: 2, maxMembers: 3, percent: 10 }, { minMembers: 3, maxMembers: 4, percent: 15 }],
    })).toThrow();
    expect(() => familyPlans.validateRules({
      ...valid, pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION',
      pricingRules: [{ memberCount: 2, durationUnit: 'MONTH', durationValue: 1, amount: 0 }],
    })).toThrow();
  });

  test('creates only from an active FAMILY option whose ordinary membership plan belongs to the selected branch', async () => {
    const create = jest.fn(async (row) => row);
    const req = {
      user: { id: 'staff-1', isOwner: true }, grants: { has: (key) => key === 'family.manage' },
      tenantDb: { models: {
        Branch: { findOne: async () => ({ id: 'branch-1', businessId: 'business-1' }) },
        MembershipPricingOption: { findOne: async () => ({ id: 'option-1', membershipPlanId: 'plan-1' }) },
        MembershipPlan: { findOne: async () => ({ id: 'plan-1' }) },
        FamilyMembershipPlan: { create },
      } },
    };
    await familyPlans.create(req, valid);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      branchId: 'branch-1', pricingOptionId: 'option-1', createdBy: 'staff-1', name: 'Household',
    }));
    req.tenantDb.models.MembershipPlan.findOne = async () => null;
    await expect(familyPlans.create(req, valid)).rejects.toMatchObject({ code: 'family_pricing_option_branch_mismatch' });
  });

  test('hides a plan in a different branch even when a tenant has a valid family grant', () => {
    expect(() => familyPlans.assertPlanBranch({ branchId: 'branch-a', grants: { has: () => true, isOwner: false } }, { branchId: 'branch-b' }))
      .toThrow(expect.objectContaining({ statusCode: 404 }));
  });
});
