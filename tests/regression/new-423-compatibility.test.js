const { mergeBranchLedgers } = require('../../src/services/ledger.service');

describe('NEW-423 additive compatibility shapes', () => {
  test('044f6fc ledger fields keep their types while new buckets are additive', () => {
    const result = mergeBranchLedgers([{
      branchId: 'b1', branchName: 'Main', businessDate: '2026-12-04', isMissed: false,
      totals: {
        expected: 27000, collected: 27000, verified: 24000, pending: 3000, variance: 3000,
        awaitingVerification: { count: 1, amount: 3000 },
        verifiedBucket: { count: 2, amount: 24000 },
        totalBucket: { count: 3, amount: 27000 },
      },
      byMethod: { CASH: 27000 }, byCollector: [], payments: [],
    }]);
    expect(typeof result.totals.expected).toBe('number');
    expect(typeof result.totals.collected).toBe('number');
    expect(typeof result.totals.verified).toBe('number');
    expect(typeof result.totals.pending).toBe('number');
    expect(typeof result.totals.variance).toBe('number');
    expect(typeof result.totals.total).toBe('number');
    expect(result.totals).toMatchObject({
      awaitingVerification: { count: 1, amount: 3000 },
      verifiedBucket: { count: 2, amount: 24000 },
      totalBucket: { count: 3, amount: 27000 },
      total: 27000,
    });
  });
});
