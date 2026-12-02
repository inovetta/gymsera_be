const { READ_QUERIES, classifyPlans } = require('../../scripts/report-host-plan-anomalies');

test('every data query is SELECT-only', () => {
  for (const sql of Object.values(READ_QUERIES)) {
    expect(sql.trim().toUpperCase().startsWith('SELECT ')).toBe(true);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP)\b/i);
  }
});

test('reports only threshold matches, and joining-fee zero only for a matched Become Host plan', () => {
  const reports = classifyPlans({
    organizationId: 'org-1',
    businesses: [{ id: 'gym-first' }, { id: 'gym-later' }],
    firstBranchDraft: {
      packages: [{ name: 'Starter', price: 2500, joiningFee: 0, durationType: 'MONTHLY', durationValue: 1 }],
    },
    plans: [
      { id: 'onboarding-zero', businessId: 'gym-first', name: 'Starter', price: 2500, joiningFee: 0, durationType: 'MONTHLY', durationValue: 1 },
      { id: 'later-zero', businessId: 'gym-later', name: 'Starter', price: 2500, joiningFee: 0, durationType: 'MONTHLY', durationValue: 1 },
      { id: 'quarter-ok', businessId: 'gym-first', durationType: 'QUARTERLY', durationValue: 4 },
      { id: 'quarter-bad', businessId: 'gym-first', durationType: 'QUARTERLY', durationValue: 5 },
      { id: 'year-bad', businessId: 'gym-first', durationType: 'YEARLY', durationValue: 2 },
      { id: 'week-bad', businessId: 'gym-later', durationType: 'WEEKLY', durationValue: 13 },
      { id: 'day-bad', businessId: 'gym-later', durationType: 'DAILY', durationValue: 14 },
    ],
  });
  const first = reports.find((r) => r.gymId === 'gym-first');
  const later = reports.find((r) => r.gymId === 'gym-later');
  expect(first.planIds).toEqual({
    joiningFeeZeroBecomeHost: ['onboarding-zero'],
    quarterlyDurationAbove4: ['quarter-bad'],
    yearlyDurationAbove1: ['year-bad'],
    weeklyOrDailyDurationAbove12: [],
  });
  expect(later.planIds.joiningFeeZeroBecomeHost).toEqual([]);
  expect(later.planIds.weeklyOrDailyDurationAbove12).toEqual(['day-bad', 'week-bad']);
  expect(first.counts).toEqual({
    joiningFeeZeroBecomeHost: 1,
    quarterlyDurationAbove4: 1,
    yearlyDurationAbove1: 1,
    weeklyOrDailyDurationAbove12: 0,
  });
});

test('report rows contain identifiers, counts and plan IDs but no names, people or connections', () => {
  const [row] = classifyPlans({
    organizationId: 'org-safe',
    businesses: [{ id: 'gym-safe' }],
    firstBranchDraft: { packages: [] },
    plans: [],
  });
  expect(Object.keys(row).sort()).toEqual(['counts', 'gymId', 'organizationId', 'planIds']);
  expect(JSON.stringify(row)).not.toMatch(/name|email|phone|connection|secret|password/i);
});
