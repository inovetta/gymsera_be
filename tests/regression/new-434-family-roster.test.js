let mockGenderScope = 'BOTH';
let mockPermissions = [];
jest.mock('../../src/services/access.service', () => ({
  ownerGrants: jest.fn(() => ({ genderScope: 'BOTH', has: () => true, keys: () => ['*'] })),
  resolve: jest.fn(async () => ({ genderScope: mockGenderScope, has: (key) => mockPermissions.includes(key), keys: () => mockPermissions })),
}));
jest.mock('../../src/utils/branchAccess.utils', () => ({ hasAllBranches: jest.fn(async () => false) }));
jest.mock('../../src/services/member-gender-scope.service', () => ({
  assertInScope: jest.fn(async (_db, { memberId, genderScope }) => {
    if ((genderScope === 'MALE_ONLY' && memberId === 'female') || (genderScope === 'FEMALE_ONLY' && memberId === 'male')) {
      const error = new Error('Member not found'); error.statusCode = 404; throw error;
    }
  }),
}));
jest.mock('../../src/models/platform', () => ({ User: { findAll: jest.fn(async ({ where }) => where.id[require('sequelize').Op.in].map((id) => ({ id, fullName: `${id} name` }))) } }));

const roster = require('../../src/services/family-roster.service');
const { User } = require('../../src/models/platform');

const row = (data) => ({ ...data, toJSON: () => ({ ...data }) });
const family = { id: 'family', branchId: 'branch', familyPlanId: 'family-plan', primaryUserId: 'male', payerUserId: 'male', status: 'ACTIVE', paymentId: 'payment', invoiceId: 'invoice', createdAt: new Date('2026-01-01') };
const primary = row({ id: 'fm-1', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 1, userId: 'male', relationship: 'PRIMARY', state: 'ACTIVE', memberSubscriptionId: 'sub-1' });
const relative = row({ id: 'fm-2', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 2, userId: 'female', relationship: 'SIBLING', state: 'ACTIVE', memberSubscriptionId: 'sub-2' });

const DEFAULT_PERMISSIONS = ['family.view', 'members.pii.view', 'payments.view', 'payments.refund', 'subscriptions.pause', 'subscriptions.pause.direct', 'subscriptions.cancel', 'subscriptions.create', 'family.manage', 'members.create', 'members.create.direct'];
const makeReq = (genderScope = 'BOTH', permissions = DEFAULT_PERMISSIONS) => {
  mockGenderScope = genderScope;
  mockPermissions = permissions;
  const grants = { genderScope, has: (key) => permissions.includes(key), keys: () => permissions };
  return {
    grants, branchId: 'branch', permittedBranchIds: null, user: { id: 'staff' },
    tenantDb: { organizationId: 'org', models: {
      FamilySubscription: { findAll: jest.fn(async () => [family]), findOne: jest.fn(async () => family) },
      FamilyMember: { findAll: jest.fn(async () => [primary, relative]) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'family-plan', name: 'Family Plan', pricingOptionId: 'option' })) },
      MemberSubscription: { findOne: jest.fn(async ({ where }) => ({ id: where.id, userId: where.userId, branchId: where.branchId, status: 'ACTIVE' })) },
    } },
  };
};

beforeEach(() => jest.clearAllMocks());

describe('NEW-434 staff family roster', () => {
  test('returns documented family and member shapes with explicit action objects', async () => {
    const result = await roster.detail(makeReq(), family.id);
    expect(result.family).toMatchObject({ id: 'family', state: 'ACTIVE', familyPlanId: 'family-plan', planName: 'Family Plan', pricingOptionId: 'option', primaryUserId: 'male', primaryName: 'male name', primarySubscriptionId: 'sub-1', paymentId: 'payment', invoiceId: 'invoice', memberCount: 2, branchId: 'branch' });
    expect(result.members[0]).toMatchObject({ familyMemberId: 'fm-1', slotNumber: 1, displayName: 'male name', relationship: 'PRIMARY', state: 'ACTIVE', status: 'ACTIVE', memberSubscriptionId: 'sub-1', branchId: 'branch' });
    expect(result.members[0].allowedActions.renew).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    expect(result.family.allowedActions.renew).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.cancel).toEqual({ allowed: true, reasonCode: null });
    expect(result.members[1].allowedActions.freeze).toEqual({ allowed: true, reasonCode: null });
    expect(result.members[1].allowedActions.remove).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.add).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.invite).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect(result.members[1].allowedActions.replace).toEqual({ allowed: true, reasonCode: null });
    expect(Object.values(result.members[0].allowedActions).every((value) => typeof value.allowed === 'boolean' && Object.hasOwn(value, 'reasonCode'))).toBe(true);
  });

  test('active family actions reflect route state and permission requirements', async () => {
    const req = makeReq();
    const result = await roster.detail(req, family.id);
    const primary = result.members[0].allowedActions;
    const relative = result.members[1].allowedActions;
    expect(primary.replace).toEqual({ allowed: false, reasonCode: 'primary_member' });
    expect(primary.freeze).toEqual({ allowed: true, reasonCode: null });
    expect(relative.add).toEqual({ allowed: false, reasonCode: 'not_applicable' });
    expect(relative.replace).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
  });

  test('separates direct desk/freeze tiers and does not require payment view for refund quote', async () => {
    const permissions = ['family.view', 'family.manage', 'members.create', 'subscriptions.pause', 'payments.refund'];
    const result = await roster.detail(makeReq('BOTH', permissions), family.id);
    expect(result.family.allowedActions.add).toEqual({ allowed: true, reasonCode: null });
    expect(result.family.allowedActions.invite).toEqual({ allowed: false, reasonCode: 'permission_denied' });
    expect(result.family.allowedActions.refund).toEqual({ allowed: true, reasonCode: null });
    expect(result.members[1].allowedActions.replace).toEqual({ allowed: true, reasonCode: null });
    expect(result.members[1].allowedActions.freeze).toEqual({ allowed: false, reasonCode: 'permission_denied' });
  });

  test('filters restricted members and their counts; hides a family whose primary is out of scope', async () => {
    const result = await roster.list(makeReq('MALE_ONLY'), { branchId: 'branch' });
    expect(result.families).toHaveLength(1);
    expect(result.families[0].memberCount).toBe(1);
    const lookedUpUserIds = User.findAll.mock.calls[0][0].where.id[require('sequelize').Op.in];
    expect(lookedUpUserIds).toEqual(['male']);

    const req = makeReq('FEMALE_ONLY');
    await expect(roster.detail(req, family.id)).rejects.toMatchObject({ statusCode: 404, code: 'family_not_found' });
  });
});
