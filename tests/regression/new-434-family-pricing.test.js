const familyPurchase = require('../../src/services/family-purchase.service');
const { toMinorUnits } = require('../../src/utils/money.utils');

describe('NEW-434 family pricing calculations', () => {
  test('requires the individual joining-fee permission and a meaningful waiver reason', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1', status: 'PENDING', paymentId: null };
    const req = { user: { id: 'staff-1' }, grants: { has: () => false }, tenantDb: { models: { FamilySubscription: { findOne: jest.fn(async () => family) } } } };
    await expect(familyPurchase.quote(req, { familyId: family.id, staffContext: true, waiveJoiningFee: true, waiverReason: 'Approved waiver reason' }))
      .rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });
    req.grants.has = (permission) => permission === 'payments.waive_joining_fee';
    await expect(familyPurchase.quote(req, { familyId: family.id, staffContext: true, waiveJoiningFee: true, waiverReason: 'short' }))
      .rejects.toMatchObject({ statusCode: 422, code: 'joining_fee_waiver_reason_required' });
  });

  test('checkout refuses an unaccepted invitation and returns the exact not-ready slots', async () => {
    const family = { id: 'family-1', primaryUserId: 'payer-1', status: 'PENDING', paymentId: null, quoteId: 'quote-1' };
    const quoteRow = { quoteId: 'quote-1', expiresAt: new Date(Date.now() + 60_000), consumedAt: null };
    const roster = [
      { id: 'slot-1', slotNumber: 1, userId: 'payer-1', state: 'ACCEPTED' },
      { id: 'slot-2', slotNumber: 2, userId: 'invitee-1', state: 'INVITED' },
    ];
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      MembershipPriceQuote: { findOne: jest.fn(async () => quoteRow) },
      FamilyMember: { findAll: jest.fn(async () => roster) },
    };
    const req = {
      user: { id: 'payer-1' },
      tenantDb: { models, sequelize: { transaction: (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } }) } },
    };

    await expect(familyPurchase.checkout(req, { familyId: family.id, quoteId: quoteRow.quoteId, idempotencyKey: 'checkout-key-123' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'family_members_not_ready', data: { familyId: 'family-1', slots: [{ slotNumber: 2, state: 'INVITED' }] } });
  });

  test('applies percentage-by-size to the full regular per-member total using minor-unit rounding', () => {
    const familyPlan = { pricingMethod: 'PERCENT_BY_SIZE', pricingRules: [{ minMembers: 2, maxMembers: 4, percent: 15 }] };
    expect(familyPurchase.calculateFamilyBaseMinor(familyPlan, { price: 4000 }, 4)).toBe(toMinorUnits(13600));
  });

  test('selects exact fixed size and duration, and computes primary plus additional prices', () => {
    expect(familyPurchase.calculateFamilyBaseMinor({
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION',
      pricingRules: [{ memberCount: 3, durationUnit: 'MONTH', durationValue: 3, amount: 12000 }],
    }, { durationUnit: 'MONTH', durationValue: 3 }, 3)).toBe(toMinorUnits(12000));
    expect(familyPurchase.calculateFamilyBaseMinor({
      pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL',
      pricingRules: [{ durationUnit: 'MONTH', durationValue: 1, primaryAmount: 5000, perAdditionalAmount: 1500 }],
    }, { durationUnit: 'MONTH', durationValue: 1 }, 4)).toBe(toMinorUnits(9500));
  });

  test('refuses missing exact size and duration rules and keeps invoice line splits exact', () => {
    expect(() => familyPurchase.calculateFamilyBaseMinor({
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', pricingRules: [],
    }, { durationUnit: 'MONTH', durationValue: 1 }, 3)).toThrow(expect.objectContaining({ code: 'family_price_size_missing' }));
    const split = familyPurchase.splitMinorUnits(1001, 3);
    expect(split).toEqual([334, 334, 333]);
    expect(split.reduce((sum, amount) => sum + amount, 0)).toBe(1001);
  });

  test('allows slot gaps but requires unique slots and the primary in slot one', () => {
    expect(familyPurchase.validSlots([{ slotNumber: 1 }, { slotNumber: 2 }, { slotNumber: 3 }], 3)).toBe(true);
    expect(familyPurchase.validSlots([{ slotNumber: 1 }, { slotNumber: 3 }], 3)).toBe(true);
    expect(familyPurchase.validSlots([{ slotNumber: 1 }, { slotNumber: 1 }], 3)).toBe(false);
    expect(familyPurchase.validSlots([{ slotNumber: 2 }], 3)).toBe(false);
  });
});
