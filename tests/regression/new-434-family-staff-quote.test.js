jest.mock('../../src/services/family-purchase.service', () => ({ quote: jest.fn(async () => ({ quoteId: 'quote-1', total: 9000 })) }));
const fs = require('fs');

const familyStaff = require('../../src/services/family-staff.service');
const familyPurchase = require('../../src/services/family-purchase.service');

describe('NEW-434 staff family quote', () => {
  test('is registered with an explicit request body key allow-list', () => {
    const source = fs.readFileSync(require.resolve('../../src/routes/host-families.routes'), 'utf8');
    expect(source).toContain('router.post(\'/families/staff/quote\'');
    expect(source).toContain('validate.allowBody([\'familyId\', \'familyPlanId\', \'pricingOptionId\', \'branchId\', \'primaryMemberId\', \'members\', \'concession\'])');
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
    expect(familyPurchase.quote).toHaveBeenCalledWith(req, { familyId: 'family-1', pricingOptionId: 'option-1', concession: undefined, staffContext: true });
  });

  test('rejects attempts to quote a missing or non-pending family at a branch', async () => {
    const req = { user: { id: 'staff-1' }, grants: { has: () => true }, tenantDb: { models: { FamilySubscription: { findOne: jest.fn(async () => null) } } } };
    await expect(familyStaff.quote(req, { familyId: 'missing', branchId: 'branch-1' })).rejects.toMatchObject({ statusCode: 404, code: 'family_not_found' });
  });
});
