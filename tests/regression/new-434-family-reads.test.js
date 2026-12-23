const familyInvitations = require('../../src/services/family-invitation.service');
const familyController = require('../../src/controllers/family-invitations.controller');

jest.mock('../../src/models/platform', () => ({
  User: {
    findByPk: jest.fn(async (id) => ({ id, fullName: 'Sam Member', email: 'sam.private@example.test' })),
    findAll: jest.fn(async ({ where }) => [{ id: 'payer-1', fullName: 'Sam Member' }, { id: 'payer-2', fullName: 'Taylor North' }].filter((user) => where.id[require('sequelize').Op.in].includes(user.id))),
  },
}));

describe('NEW-434 family list and payer draft reads', () => {
  const reqFor = (models, userId = 'payer-1') => ({ user: { id: userId }, tenantDb: { models, sequelize: models.sequelize } });

  const familyRows = () => [
    { id: 'draft-1', primaryUserId: 'payer-1', status: 'PENDING', familyPlanId: 'plan-1', branchId: 'branch-1', paymentId: null, createdAt: new Date(Date.now() - 86400000) },
    { id: 'paid-1', primaryUserId: 'payer-1', status: 'ACTIVE', familyPlanId: 'plan-1', branchId: 'branch-1', paymentId: 'payment-1', createdAt: new Date() },
    { id: 'member-family', primaryUserId: 'payer-2', status: 'ACTIVE', familyPlanId: 'plan-2', branchId: 'branch-2', paymentId: 'payment-2', createdAt: new Date(Date.now() - 2 * 86400000) },
    { id: 'cancelled-member-family', primaryUserId: 'payer-2', status: 'CANCELLED', familyPlanId: 'plan-2', branchId: 'branch-2', paymentId: 'payment-3', createdAt: new Date(Date.now() - 3 * 86400000) },
  ];
  const createModels = (ownRows = [], subscriptionStatuses = {}) => {
    const allFamilies = familyRows();
    const models = {
      FamilySubscription: {
        findAll: jest.fn(async ({ where }) => allFamilies.filter((family) => where.id[require('sequelize').Op.in].includes(family.id))),
        findAndCountAll: jest.fn(async ({ where, limit, offset }) => {
          const ors = where[require('sequelize').Op.or];
          const ownerId = ors.find((clause) => clause.primaryUserId)?.primaryUserId;
          const memberClause = ors.find((clause) => clause.id);
          const memberIds = memberClause?.id[require('sequelize').Op.in] || [];
          const matching = allFamilies.filter((family) => family.primaryUserId === ownerId || memberIds.includes(family.id))
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt) || left.id.localeCompare(right.id));
          return { count: matching.length, rows: matching.slice(offset, offset + limit) };
        }),
      },
      FamilyInvitation: { findAll: jest.fn(async () => []) },
      FamilyMembershipPlan: { findAll: jest.fn(async () => [
        { id: 'plan-1', name: 'Family Gold', pricingOptionId: 'option-1' },
        { id: 'plan-2', name: 'Family Silver', pricingOptionId: 'option-2' },
      ]) },
      MembershipPricingOption: { findAll: jest.fn(async () => [
        { id: 'option-1', membershipPlanId: 'membership-plan-1' },
        { id: 'option-2', membershipPlanId: 'membership-plan-2' },
      ]) },
      Branch: { findAll: jest.fn(async () => [
        { id: 'branch-1', branchName: 'Downtown', businessId: 'business-1' },
        { id: 'branch-2', branchName: 'North Branch', businessId: 'business-2' },
      ]) },
      FamilyMember: {
        findAll: jest.fn(async ({ where }) => where.userId ? ownRows : allFamilies
          .filter((family) => where.familySubscriptionId[require('sequelize').Op.in].includes(family.id))
          .map((family) => ({ familySubscriptionId: family.id, memberCount: 1 }))),
        count: jest.fn(async ({ where }) => where.userId ? ownRows.length : allFamilies.length),
      },
      MemberSubscription: { findAll: jest.fn(async ({ where }) => where.id[require('sequelize').Op.in]
        .filter((id) => subscriptionStatuses[id]).map((id) => ({ id, status: subscriptionStatuses[id] }))) },
      sequelize: { transaction: jest.fn() },
    };
    return models;
  };

  test('payer sees paid families and drafts newest first with safe display fields and pagination', async () => {
    const models = createModels([
      { id: 'payer-draft-row', familySubscriptionId: 'draft-1', state: 'ACCEPTED', memberSubscriptionId: null },
      { id: 'payer-active-row', familySubscriptionId: 'paid-1', state: 'ACTIVE', memberSubscriptionId: 'payer-sub-active' },
    ], { 'payer-sub-active': 'ACTIVE' });
    const result = await familyInvitations.listFamilies(reqFor(models), { page: 1, limit: 20, offset: 0 });
    expect(result.total).toBe(2);
    expect(result.families.map((family) => family.familyId)).toEqual(['paid-1', 'draft-1']);
    expect(result.families[0]).toMatchObject({
      state: 'ACTIVE', isDraft: false, role: 'PAYER', planName: 'Family Gold', branchName: 'Downtown',
      primaryName: 'Sam M.', membershipPlanId: 'membership-plan-1', pricingOptionId: 'option-1', businessId: 'business-1',
      myFamilyMemberId: 'payer-active-row', allowedActions: { qr: { allowed: true, reasonCode: null } },
    });
    expect(result.families[1]).toMatchObject({
      isDraft: true, role: 'PAYER', memberCount: 1, myFamilyMemberId: 'payer-draft-row',
      allowedActions: { qr: { allowed: false, reasonCode: 'member_not_active' } },
    });
    expect(models.FamilySubscription.findAndCountAll).toHaveBeenCalledWith(expect.objectContaining({ limit: 20, offset: 0 }));
    expect(JSON.stringify(result)).not.toContain('sam.private@example.test');
    expect(JSON.stringify(result)).not.toContain('payer-1');
  });

  test('accepted member sees only current eligible family rows', async () => {
    const models = createModels([
      { id: 'member-own-row', familySubscriptionId: 'member-family', state: 'ACTIVE', memberSubscriptionId: 'member-sub-active' },
      { id: 'member-ended-row', familySubscriptionId: 'cancelled-member-family', state: 'REMOVED', memberSubscriptionId: 'member-sub-ended' },
    ], { 'member-sub-active': 'ACTIVE', 'member-sub-ended': 'CANCELLED' });
    const result = await familyInvitations.listFamilies(reqFor(models, 'member-1'), { page: 1, limit: 20, offset: 0 });
    expect(result.families.map((family) => family.familyId)).toEqual(['member-family']);
    expect(result.families.every((family) => family.role === 'MEMBER' && family.isDraft === false)).toBe(true);
    expect(result.families[0]).toMatchObject({
      planName: 'Family Silver', branchName: 'North Branch', primaryName: 'Taylor N.', myFamilyMemberId: 'member-own-row',
      allowedActions: { qr: { allowed: true, reasonCode: null } },
    });
    expect(JSON.stringify(result)).not.toContain('another-member-row-id');
    expect(JSON.stringify(result)).not.toContain('payer-2');
    expect(JSON.stringify(result)).not.toContain('email');
  });

  test('frozen member subscription cannot advertise QR access', async () => {
    const models = createModels([
      { id: 'member-frozen-row', familySubscriptionId: 'member-family', state: 'ACTIVE', memberSubscriptionId: 'member-sub-frozen' },
    ], { 'member-sub-frozen': 'FROZEN' });
    const result = await familyInvitations.listFamilies(reqFor(models, 'member-1'), { page: 1, limit: 20, offset: 0 });
    expect(result.families).toHaveLength(1);
    expect(result.families[0]).toMatchObject({
      myFamilyMemberId: 'member-frozen-row',
      allowedActions: { qr: { allowed: false, reasonCode: 'member_frozen' } },
    });
  });

  test('outsider receives no payer or member family rows', async () => {
    const models = createModels();
    const result = await familyInvitations.listFamilies(reqFor(models, 'outsider-1'), { page: 1, limit: 20, offset: 0 });
    expect(result.families).toHaveLength(0);
    expect(result.total).toBe(0);
    expect(result.families.some((family) => family.myFamilyMemberId)).toBe(false);
  });

  test('family list controller returns the standard pagination envelope', async () => {
    const listSpy = jest.spyOn(familyInvitations, 'listFamilies').mockResolvedValue({ families: [{ familyId: 'family-1' }], total: 7 });
    const res = {
      req: { originalUrl: '/api/v1/me/families?page=2&limit=3' },
      status: jest.fn(function setStatus() { return this; }),
      json: jest.fn(function json(body) { this.body = body; return this; }),
    };
    await familyController.listFamilies({ query: { page: '2', limit: '3' } }, res, jest.fn());
    expect(listSpy).toHaveBeenCalledWith(expect.any(Object), { page: 2, limit: 3, offset: 3 });
    expect(res.body.data.families).toEqual([{ familyId: 'family-1' }]);
    expect(res.body.pagination).toEqual({ total: 7, page: 2, limit: 3, totalPages: 3 });
    listSpy.mockRestore();
  });

  test('returns resumable slots without raw account IDs or email', async () => {
    const family = { id: 'draft-1', status: 'PENDING', primaryUserId: 'payer-1', payerUserId: 'payer-1', familyPlanId: 'plan-1' };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyInvitation: { findOne: jest.fn(async () => ({ id: 'invite-1' })), findAll: jest.fn(async () => []) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ name: 'Family Gold', pricingOptionId: 'option-1' })) },
      Branch: { findByPk: jest.fn(async () => ({ id: 'branch-1', businessId: 'business-1' })) },
      FamilyMember: {
        findOne: jest.fn(async () => ({ id: 'slot-2', slotNumber: 2, state: 'ACCEPTED', relationship: 'SPOUSE', userId: 'member-2', memberSubscriptionId: null })),
        findAll: jest.fn(async () => [{ id: 'slot-2', slotNumber: 2, state: 'INVITED', relationship: 'SPOUSE', userId: 'private-user-id', memberSubscriptionId: null }]),
        count: jest.fn(async () => 2),
      },
      sequelize: { transaction: jest.fn() },
    };
    const result = await familyInvitations.getFamily(reqFor(models, 'member-2'), 'draft-1');
    expect(result.family).toMatchObject({ id: 'draft-1', state: 'PENDING', planName: 'Family Gold', pricingOptionId: 'option-1', memberCount: 2 });
    expect(result.members[0]).toMatchObject({ familyMemberId: 'slot-2', slotNumber: 2, state: 'ACCEPTED', relationship: 'SPOUSE' });
    expect(result.members[0]).not.toHaveProperty('invitationId');
    expect(result.members[0]).not.toHaveProperty('displayName');
    expect(result.members[0]).not.toHaveProperty('emailMasked');
    expect(result.family.primaryName).toBe('Sam M.');
    expect(result.family).not.toHaveProperty('paymentId');
    expect(result.family).not.toHaveProperty('invoiceId');
    expect(JSON.stringify(result)).not.toContain('private-user-id');
    expect(JSON.stringify(result)).not.toContain('sam.private@example.test');
    expect(result.members[0].allowedActions.invite).toEqual({ allowed: false, reasonCode: 'member_not_owned' });
  });

  test('multi-gym family listing fetches each exact top window and separates paging from partial results', async () => {
    const models = createModels();
    models.FamilySubscription.findAndCountAll = jest.fn(async () => ({ count: 150, rows: [] }));
    const tenantDb = { models, sequelize: models.sequelize, organizationId: 'org-1' };
    const result = await familyInvitations.listFamilies({ ...reqFor(models), familyTenantDbs: [tenantDb, { ...tenantDb, organizationId: 'org-2' }] }, { page: 1, limit: 20, offset: 0 });
    expect(models.FamilySubscription.findAndCountAll).toHaveBeenCalledTimes(2);
    expect(models.FamilySubscription.findAndCountAll.mock.calls.map(([args]) => args.limit)).toEqual([20, 20]);
    const ownRosterCalls = models.FamilyMember.findAll.mock.calls.filter(([args]) => args.where.userId);
    expect(ownRosterCalls.map(([args]) => args.limit)).toEqual([20, 20]);
    expect(result.total).toBe(300);
    expect(result.partial).toBe(false);
    expect(result.hasMore).toBe(true);
    expect(result.families).toHaveLength(0);
  });
});
