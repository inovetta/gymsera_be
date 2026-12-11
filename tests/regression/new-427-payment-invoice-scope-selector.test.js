const { selectAuthoritativeSubscriptions } = require('../../src/services/member-gender-scope.service');

describe('NEW-427 shared member scope selector for payment and invoice ownership', () => {
  const rows = [
    { userId: 'male-1', branchId: 'branch-1', gymGender: 'MALE', endDate: '2027-01-10', activatedAt: '2026-12-01' },
    { userId: 'male-1', branchId: 'branch-1', gymGender: null, endDate: '2027-01-02', activatedAt: '2026-01-01' },
    { userId: 'female-1', branchId: 'branch-1', gymGender: 'FEMALE', endDate: '2027-01-10', activatedAt: '2026-12-01' },
  ];

  test('chooses current membership before exposing associated financial records', () => {
    expect(selectAuthoritativeSubscriptions(rows, { branchId: 'branch-1', genderScope: 'FEMALE_ONLY' }))
      .toEqual([rows[2]]);
  });
});
