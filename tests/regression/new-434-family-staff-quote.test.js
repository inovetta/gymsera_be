jest.mock('../../src/services/family-purchase.service', () => ({
  quote: jest.fn(async () => ({ quoteId: 'quote-1', total: 9000 })),
  checkout: jest.fn(async () => ({ payment: { id: 'payment-1', method: 'CASH', status: 'PENDING' }, invoice: { id: 'invoice-1' } })),
}));
jest.mock('../../src/services/payment.service', () => ({
  collectionAction: jest.fn(async () => ({ collected: true })),
  withJoiningFeeWaiverContract: jest.fn(async (_tenantDb, payment) => ({
    ...payment,
    familyId: 'family-1',
    targetType: 'FAMILY',
    allowedActions: {
      waiveJoiningFee: { allowed: false, reasonCode: 'permission_denied' },
      requestJoiningFeeWaiver: { allowed: false, reasonCode: 'permission_denied' },
    },
  })),
}));
const fs = require('fs');

const familyStaff = require('../../src/services/family-staff.service');
const familyPurchase = require('../../src/services/family-purchase.service');
const paymentService = require('../../src/services/payment.service');

describe('NEW-434 staff family quote', () => {
  test('is registered with an explicit request body key allow-list', () => {
    const source = fs.readFileSync(require.resolve('../../src/routes/host-families.routes'), 'utf8');
    expect(source).toContain('router.post(\'/families/staff/quote\'');
    expect(source).toContain('validate.allowBody([\'familyId\', \'familyPlanId\', \'pricingOptionId\', \'branchId\', \'primaryMemberId\', \'members\', \'concession\', \'waiveJoiningFee\', \'waiverReason\'])');
    expect(source).toContain('router.post(\'/families/staff\'');
    expect(source).toContain('validate.allowBody([\'quoteId\', \'idempotencyKey\', \'paymentCollected\', \'collectionMethod\'])');
  });

  test('reuses a pending family draft and returns familyId plus structured direct/request actions', async () => {
    const req = {
      user: { id: 'staff-1' }, grants: { has: (permission) => permission === 'members.create' },
      tenantDb: { models: { FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', primaryUserId: 'payer-1' })) } } },
    };
    await expect(familyStaff.quote(req, { familyId: 'family-1', branchId: 'branch-1', pricingOptionId: 'option-1' })).resolves.toEqual({
      quoteId: 'quote-1', total: 9000, familyId: 'family-1',
      allowedActions: {
        apply: { allowed: false, reasonCode: 'permission_denied' },
        request: { allowed: true, reasonCode: null },
      },
    });
    expect(familyPurchase.quote).toHaveBeenCalledWith(req, { familyId: 'family-1', pricingOptionId: 'option-1', concession: undefined, staffContext: true, waiveJoiningFee: false, waiverReason: undefined });
  });

  test('forwards the explicit joining-fee waiver and reason to the shared family quote', async () => {
    const req = {
      user: { id: 'staff-1' }, grants: { has: (permission) => permission === 'members.create' || permission === 'payments.waive_joining_fee' },
      tenantDb: { models: { FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', primaryUserId: 'payer-1' })) } } },
    };
    await familyStaff.quote(req, { familyId: 'family-1', branchId: 'branch-1', pricingOptionId: 'option-1', waiveJoiningFee: true, waiverReason: 'Owner approved the joining fee waiver.' });
    expect(familyPurchase.quote).toHaveBeenCalledWith(req, {
      familyId: 'family-1', pricingOptionId: 'option-1', concession: undefined, staffContext: true,
      waiveJoiningFee: true, waiverReason: 'Owner approved the joining fee waiver.',
    });
  });

  test('rejects attempts to quote a missing or non-pending family at a branch', async () => {
    const req = { user: { id: 'staff-1' }, grants: { has: () => true }, tenantDb: { models: { FamilySubscription: { findOne: jest.fn(async () => null) } } } };
    await expect(familyStaff.quote(req, { familyId: 'missing', branchId: 'branch-1' })).rejects.toMatchObject({ statusCode: 404, code: 'family_not_found' });
  });

  test('direct checkout preserves one payment and records the selected collection method through the payment service', async () => {
    const req = {
      user: { id: 'staff-1' }, branchId: 'branch-1', grants: { has: (permission) => permission === 'payments.record.direct' },
      tenantDb: { models: {
        MembershipPriceQuote: { findOne: jest.fn(async () => ({ pricingSnapshot: { familyId: 'family-1' } })) },
        FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', primaryUserId: 'payer-1' })) },
        Payment: { findByPk: jest.fn(async () => ({ id: 'payment-1', method: 'CASH', status: 'STAFF_COLLECTED' })) },
      } },
    };
    const response = await familyStaff.checkout(req, { quoteId: 'quote-1', idempotencyKey: 'staff-family-checkout-1', paymentCollected: true, collectionMethod: 'CASH' });
    expect(familyPurchase.checkout).toHaveBeenCalledWith(expect.objectContaining({ user: expect.objectContaining({ id: 'payer-1' }) }), {
      familyId: 'family-1', quoteId: 'quote-1', idempotencyKey: 'staff-family-checkout-1', collectionMethod: 'CASH',
    });
    expect(paymentService.collectionAction).toHaveBeenCalledWith(req.tenantDb, ['payment-1'], 'staff-1', 'CASH');
    expect(response.payment).toMatchObject({
      method: 'CASH', status: 'STAFF_COLLECTED', familyId: 'family-1', targetType: 'FAMILY',
      allowedActions: {
        waiveJoiningFee: { allowed: false, reasonCode: 'permission_denied' },
        requestJoiningFeeWaiver: { allowed: false, reasonCode: 'permission_denied' },
      },
    });
    expect(response).not.toHaveProperty('bankInstructions');
  });
});
