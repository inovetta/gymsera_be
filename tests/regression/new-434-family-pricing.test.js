const familyPurchase = require('../../src/services/family-purchase.service');
const { toMinorUnits } = require('../../src/utils/money.utils');

describe('NEW-434 family pricing calculations', () => {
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
