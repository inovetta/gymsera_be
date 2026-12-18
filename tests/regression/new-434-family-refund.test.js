jest.mock('../../src/services/subscription-refund.service', () => ({
  quote: jest.fn(async (_tenantDb, subscription) => ({ subscriptionId: subscription.id, eligible: true, suggestedAmount: '15.00', paymentId: 'payment-primary' })),
}));

const familyRefund = require('../../src/services/family-refund.service');
const refundService = require('../../src/services/subscription-refund.service');
const registry = require('../../src/guards/member-gender-scope.registry');

describe('NEW-434 family refund quote', () => {
  test('delegates eligibility and amount to the ordinary refund policy for the primary subscription only', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1', branchId: 'branch-1' };
    const primary = { id: 'family-member-1', slotNumber: 1, branchId: 'branch-1', memberSubscriptionId: 'sub-primary' };
    const subscription = { id: 'sub-primary', userId: 'payer-1', branchId: 'branch-1' };
    const req = { family, grants: { tierFor: jest.fn(() => 'REQUEST') }, tenantDb: { models: {
      FamilyMember: { findOne: jest.fn(async () => primary) },
      MemberSubscription: { findOne: jest.fn(async () => subscription) },
    } } };
    await expect(familyRefund.quote(req, family.id)).resolves.toEqual({ subscriptionId: 'sub-primary', eligible: true, suggestedAmount: '15.00', paymentId: 'payment-primary', refundTier: 'REQUEST' });
    expect(req.tenantDb.models.FamilyMember.findOne).toHaveBeenCalledWith({ where: { familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 1 }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
    expect(req.tenantDb.models.MemberSubscription.findOne).toHaveBeenCalledWith({ where: { id: 'sub-primary', userId: 'payer-1', branchId: 'branch-1' }, order: [['id', 'ASC']] });
    expect(refundService.quote).toHaveBeenCalledWith(req.tenantDb, subscription);
  });

  test('refuses a missing primary link instead of quoting another member payment', async () => {
    const req = { family: { id: 'family-1', branchId: 'branch-1' }, tenantDb: { models: {
      FamilyMember: { findOne: jest.fn(async () => null) }, MemberSubscription: { findOne: jest.fn() },
    } } };
    await expect(familyRefund.quote(req, 'family-1')).rejects.toMatchObject({ code: 'family_primary_subscription_missing', statusCode: 409 });
    expect(req.tenantDb.models.MemberSubscription.findOne).not.toHaveBeenCalled();
  });

  test('refund quote is an explicit NEW-427 scoped staff route', () => {
    expect(registry.classification['host.family.refund-quote']).toMatchObject({ kind: 'scoped', permissionKey: 'payments.refund', tier: 'DIRECT' });
  });
});
