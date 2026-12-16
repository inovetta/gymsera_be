const { normalizeLegacyDuration, durationLabel, effectiveMonthlyMinor, calculateQuote } = require('../../src/services/membership-pricing.service');

describe('NEW-432 central pricing engine', () => {
  test.each([['DAILY', 1, 'DAY', 1], ['WEEKLY', 2, 'WEEK', 2], ['MONTHLY', 1, 'MONTH', 1], ['QUARTERLY', 2, 'MONTH', 6], ['YEARLY', 3, 'YEAR', 3]])('legacy %s maps to canonical units', (type, value, unit, expected) => {
    expect(normalizeLegacyDuration(type, value)).toEqual({ durationUnit: unit, durationValue: expected });
  });
  test('duration labels and effective monthly are server derived only for month options', () => {
    expect(durationLabel({ durationUnit: 'MONTH', durationValue: 3 })).toBe('3 months');
    expect(effectiveMonthlyMinor(10000, { durationUnit: 'MONTH', durationValue: 3 })).toBe(3333);
    expect(effectiveMonthlyMinor(10000, { durationUnit: 'WEEK', durationValue: 1 })).toBeNull();
  });
  test('takes the single highest eligible option/manual discount, rounded half up per candidate', () => {
    const q = calculateQuote({ option: { label: 'Monthly', durationUnit: 'MONTH', durationValue: 1, price: '4000.00', currency: 'PKR' },
      discountCandidates: [
        { eligibilityKind: 'OPTION_DURATION', kind: 'PERCENT', value: 10 },
        { eligibilityKind: 'MANUAL_CONCESSION', kind: 'FIXED', value: '500.00', reason: 'Approved member retention concession' },
      ] });
    expect(q.discountTotal).toBe(500);
    expect(q.total).toBe(3500);
    expect(q.lines.map((line) => line.type)).toEqual(['MEMBERSHIP', 'DISCOUNT']);
  });
  test('keeps joining fee and security deposit distinct and sends explicit no-tax state', () => {
    const q = calculateQuote({ option: { durationUnit: 'DAY', durationValue: 1, price: 12, currency: 'PKR' }, joiningFeeIncluded: true, joiningFeeMinor: 250, securityDepositMinor: 1000 });
    expect(q.joiningFeeIncluded).toBe(true);
    expect(q.taxLine).toBeNull();
    expect(q.lines.map((line) => line.type)).toEqual(['MEMBERSHIP', 'JOINING_FEE', 'SECURITY_DEPOSIT']);
    expect(q.total).toBe(24.5);
  });
  test('manual concession requires a reason and unknown eligibility is rejected', () => {
    const option = { durationUnit: 'MONTH', durationValue: 1, price: 100, currency: 'PKR' };
    expect(() => calculateQuote({ option, discountCandidates: [{ eligibilityKind: 'MANUAL_CONCESSION', kind: 'FIXED', value: 1 }] })).toThrow(expect.objectContaining({ code: 'manual_concession_reason_required' }));
    expect(() => calculateQuote({ option, discountCandidates: [{ eligibilityKind: 'PROMO_CODE', kind: 'FIXED', value: 1 }] })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
  });
});
