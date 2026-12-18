const familyInvitations = require('../../src/services/family-invitation.service');

jest.mock('../../src/models/platform', () => ({
  User: { findByPk: jest.fn(async (id) => ({ id, fullName: 'Sam Member', email: 'sam.private@example.test' })) },
}));

describe('NEW-434 payer family draft reads', () => {
  const reqFor = (models) => ({ user: { id: 'payer-1' }, tenantDb: { models, sequelize: models.sequelize } });

  test('lists only the payer’s unpaid pending drafts', async () => {
    const models = {
      FamilySubscription: { findAll: jest.fn(async () => [
      { id: 'draft-1', status: 'PENDING', familyPlanId: 'plan-1', branchId: 'branch-1', createdAt: '2026-12-01' },
      { id: 'active-1', status: 'ACTIVE' },
      { id: 'paid-pending', status: 'PENDING', paymentId: 'payment-1' },
      ]) },
      FamilyInvitation: { findAll: jest.fn(async () => []) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ pricingOptionId: 'option-1' })) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ membershipPlanId: 'membership-plan-1' })) },
      Branch: { findOne: jest.fn(async () => ({ businessId: 'business-1' })) },
      FamilyMember: { findAll: jest.fn(async () => [
        { slotNumber: 1, state: 'ACCEPTED' }, { slotNumber: 2, state: 'INVITED' },
      ]) },
      sequelize: { transaction: jest.fn() },
    };
    await expect(familyInvitations.listFamilies(reqFor(models))).resolves.toEqual([
      { familyId: 'draft-1', state: 'PENDING', isDraft: true, familyPlanId: 'plan-1', branchId: 'branch-1', businessId: 'business-1', membershipPlanId: 'membership-plan-1', pricingOptionId: 'option-1', memberCount: 2, createdAt: '2026-12-01', allowedActions: {
        quote: { allowed: true, reasonCode: null }, cancel: { allowed: false, reasonCode: 'family_payment_not_created' }, renew: { allowed: false, reasonCode: 'family_not_active' },
      } },
    ]);
  });

  test('returns resumable slots without raw account IDs or email', async () => {
    const family = { id: 'draft-1', status: 'PENDING', primaryUserId: 'payer-1', payerUserId: 'payer-1', familyPlanId: 'plan-1' };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyInvitation: { findOne: jest.fn(async () => ({ id: 'invite-1' })), findAll: jest.fn(async () => []) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ name: 'Family Gold', pricingOptionId: 'option-1' })) },
      FamilyMember: { findAll: jest.fn(async () => [{ id: 'slot-2', slotNumber: 2, state: 'INVITED', relationship: 'SPOUSE', userId: 'private-user-id', memberSubscriptionId: null }]) },
      sequelize: { transaction: jest.fn() },
    };
    const result = await familyInvitations.getFamily(reqFor(models), 'draft-1');
    expect(result.family).toMatchObject({ id: 'draft-1', state: 'PENDING', planName: 'Family Gold', pricingOptionId: 'option-1', memberCount: 1 });
    expect(result.members[0]).toMatchObject({
      familyMemberId: 'slot-2', slotNumber: 2, state: 'INVITED', relationship: 'SPOUSE', invitationId: 'invite-1',
      displayName: 'Sam Member', emailMasked: 's***@example.test',
    });
    expect(JSON.stringify(result)).not.toContain('private-user-id');
    expect(JSON.stringify(result)).not.toContain('sam.private@example.test');
    expect(result.members[0].allowedActions.invite).toEqual({ allowed: false, reasonCode: 'slot_unavailable' });
  });
});
