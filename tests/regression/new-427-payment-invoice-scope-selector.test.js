const { selectAuthoritativeSubscriptions } = require('../../src/services/member-gender-scope.service');

const { daysFromToday } = require('../harness/dates');

describe('NEW-427 shared member scope selector for payment and invoice ownership', () => {
  const currentEnd = daysFromToday(30);
  const rows = [
    { userId: 'male-1', branchId: 'branch-1', gymGender: 'MALE', endDate: currentEnd, activatedAt: daysFromToday(0) },
    { userId: 'male-1', branchId: 'branch-1', gymGender: null, endDate: daysFromToday(-30), activatedAt: daysFromToday(-335) },
    { userId: 'female-1', branchId: 'branch-1', gymGender: 'FEMALE', endDate: currentEnd, activatedAt: daysFromToday(0) },
  ];

  test('chooses current membership before exposing associated financial records', () => {
    expect(selectAuthoritativeSubscriptions(rows, { branchId: 'branch-1', genderScope: 'FEMALE_ONLY' }))
      .toEqual([rows[2]]);
  });
});
