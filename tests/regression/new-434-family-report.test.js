jest.mock('../../src/services/member-gender-scope.service', () => ({
  assertInScope: jest.fn(async (_db, { memberId, genderScope }) => {
    if ((genderScope === 'MALE_ONLY' && memberId === 'female-member') || (genderScope === 'FEMALE_ONLY' && memberId === 'male-member')) {
      const error = new Error('Member not found'); error.statusCode = 404; throw error;
    }
  }),
}));

const familyReport = require('../../src/services/family-report.service');
const memberScope = require('../../src/services/member-gender-scope.service');
const dateFromNow = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const makeContext = () => {
  const families = [
    { id: 'family-1', familyPlanId: 'plan-1', branchId: 'branch-1', status: 'ACTIVE', createdAt: new Date() },
    { id: 'family-2', familyPlanId: 'plan-2', branchId: 'branch-1', status: 'PENDING', createdAt: new Date() },
  ];
  const members = {
    'family-1': [
      { id: 'fm-1', slotNumber: 1, userId: 'male-member', memberSubscriptionId: 'sub-1' },
      { id: 'fm-2', slotNumber: 2, userId: 'female-member', memberSubscriptionId: 'sub-2' },
    ],
    'family-2': [{ id: 'fm-3', slotNumber: 1, userId: 'male-member', memberSubscriptionId: 'sub-3' }],
  };
  const tenantDb = { models: {
    FamilySubscription: { findAll: jest.fn(async () => families) },
    FamilyMember: { findAll: jest.fn(async ({ where }) => members[where.familySubscriptionId]) },
    FamilyMembershipPlan: { findOne: jest.fn(async ({ where }) => ({ id: where.id, name: where.id === 'plan-1' ? 'Gold Family' : 'Silver Family' })) },
    MemberSubscription: { findOne: jest.fn(async ({ where }) => ({ id: where.id, branchId: where.branchId })) },
    Payment: { findAll: jest.fn(async ({ where }) => where.referenceEntityId === 'sub-1'
      ? [{ id: 'pay-1', status: 'COMPLETED', amount: '100.00' }, { id: 'pay-2', status: 'PENDING', amount: '25.00' }]
      : []) },
  } };
  return { req: { tenantDb, familyReportBranchIds: ['branch-1'], familyReportGenderScopes: { 'branch-1': 'BOTH' } }, families, tenantDb };
};

describe('NEW-434 family report', () => {
  beforeEach(() => jest.clearAllMocks());

  test('returns documented status and plan groups with one payment counted once', async () => {
    const { req } = makeContext();
    const result = await familyReport.report(req, { groupBy: 'status' });
    expect(result).toMatchObject({ familySubscriptions: 2, memberCount: 3, paymentCount: 2, collectedAmount: 100, pendingAmount: 25 });
    expect(result.rows).toEqual([
      { key: 'ACTIVE', label: 'ACTIVE', familySubscriptions: 1, memberCount: 2, paymentCount: 2, collectedAmount: 100, pendingAmount: 25 },
      { key: 'PENDING', label: 'PENDING', familySubscriptions: 1, memberCount: 1, paymentCount: 0, collectedAmount: 0, pendingAmount: 0 },
    ]);
    const byPlan = await familyReport.report(req, { groupBy: 'plan' });
    expect(byPlan.rows.find((row) => row.key === 'plan-1')).toMatchObject({ label: 'Gold Family', familySubscriptions: 1, memberCount: 2, paymentCount: 2 });
  });

  test('hides a whole family when any current member is outside caller gender scope', async () => {
    const { req } = makeContext();
    req.familyReportGenderScopes['branch-1'] = 'MALE_ONLY';
    const result = await familyReport.report(req, { groupBy: 'status' });
    expect(result.familySubscriptions).toBe(1);
    expect(result.memberCount).toBe(1);
    expect(memberScope.assertInScope).toHaveBeenCalled();
  });

  test('validates groupBy and date ordering', async () => {
    const { req } = makeContext();
    await expect(familyReport.report(req, { groupBy: 'member' })).rejects.toMatchObject({ code: 'validation_failed', statusCode: 422 });
    await expect(familyReport.report(req, { from: dateFromNow(2), to: dateFromNow(1) })).rejects.toMatchObject({ code: 'validation_failed', statusCode: 422 });
  });
});
