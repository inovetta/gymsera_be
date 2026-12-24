const familyLifecycle = require('../../src/services/family-lifecycle.service');
const { User } = require('../../src/models/platform');

const dateFromNow = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const setup = ({ filled = 2, minimum = 2 } = {}) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const family = {
    id: 'family-1', familyPlanId: 'plan-family-1', branchId: 'branch-1', primaryUserId: 'user-1', status: 'PENDING',
    update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options?.transaction; }),
  };
  const members = Array.from({ length: filled }, (_, index) => ({
    id: `family-member-${index + 1}`, familySubscriptionId: family.id, branchId: family.branchId,
    slotNumber: index + 1, userId: `user-${index + 1}`, memberSubscriptionId: `sub-${index + 1}`, state: 'READY',
    ...(index > 0 ? { acceptedAt: new Date() } : {}),
    update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options.transaction; }),
  }));
  const subscriptions = members.map((member) => ({
    id: member.memberSubscriptionId, userId: member.userId, branchId: family.branchId, status: 'PENDING', gymGender: 'FEMALE', startDate: dateFromNow(-1), endDate: dateFromNow(29),
  }));
  const models = {
    FamilyMember: {
      findOne: jest.fn(async () => members[0]),
      findAll: jest.fn(async () => members),
    },
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-family-1', branchId: 'branch-1', pricingOptionId: 'option-1', minMembers: minimum, maxMembers: 2, capacity: 2, allowUnderfilledActivation: true })) },
    MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1' })) },
    MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', audience: 'EVERYONE' })) },
    FamilyMemberConsent: { findAll: jest.fn(async () => []) },
    MemberProfile: { findOne: jest.fn(async ({ where }) => ({ gender: where.userId === 'user-2' ? 'MALE' : 'FEMALE' })) },
    MemberSubscription: { findAll: jest.fn(async () => subscriptions) },
  };
  return { tenantDb: { models }, transaction, family, members, subscriptions };
};

describe('NEW-434 family linked subscription lifecycle', () => {
  test('locks family before member when resolving a subscription relationship', async () => {
    const ctx = setup();
    const lockTrace = [];
    ctx.tenantDb.models.FamilyMember.findOne.mockImplementation(async (options) => {
      lockTrace.push(['member', Boolean(options.lock)]);
      return ctx.members[0];
    });
    ctx.tenantDb.models.FamilySubscription.findOne.mockImplementation(async (options) => {
      lockTrace.push(['family', Boolean(options.lock)]);
      return ctx.family;
    });

    await familyLifecycle.familyForSubscription(ctx.tenantDb.models, 'sub-1', ctx.transaction);

    expect(lockTrace).toEqual([['member', false], ['family', true], ['member', true]]);
  });

  test('family remains active while one linked member remains active', async () => {
    const ctx = setup();
    ctx.family.status = 'ACTIVE';
    ctx.tenantDb.models.MemberSubscription.findAll = jest.fn(async () => [
      { id: 'sub-1', status: 'FROZEN' }, { id: 'sub-2', status: 'ACTIVE' },
    ]);
    await familyLifecycle.refreshFamilyStateForSubscription(ctx.tenantDb, 'sub-1');
    expect(ctx.family.status).toBe('ACTIVE');
    expect(ctx.family.update).not.toHaveBeenCalled();
  });

  test('family becomes frozen only after every non-removed linked member is frozen', async () => {
    const ctx = setup();
    ctx.family.status = 'ACTIVE';
    ctx.tenantDb.models.MemberSubscription.findAll = jest.fn(async () => [
      { id: 'sub-1', status: 'FROZEN' }, { id: 'sub-2', status: 'FROZEN' },
    ]);
    await familyLifecycle.refreshFamilyStateForSubscription(ctx.tenantDb, 'sub-1');
    expect(ctx.family.status).toBe('FROZEN');
    expect(ctx.family.update).toHaveBeenCalledWith({ status: 'FROZEN' }, undefined);
  });

  test('family expires when every linked subscription is expired or cancelled', async () => {
    const ctx = setup();
    ctx.family.status = 'ACTIVE';
    ctx.tenantDb.models.FamilyInvitation = { update: jest.fn(async () => [1]) };
    ctx.tenantDb.models.FamilyMember.update = jest.fn(async () => [1]);
    ctx.tenantDb.models.MemberSubscription.findAll = jest.fn(async () => [
      { id: 'sub-1', status: 'EXPIRED' }, { id: 'sub-2', status: 'CANCELLED' },
    ]);
    await familyLifecycle.refreshFamilyStateForSubscription(ctx.tenantDb, 'sub-1');
    expect(ctx.family.status).toBe('EXPIRED');
    expect(ctx.tenantDb.models.FamilyInvitation.update).toHaveBeenCalledWith({ status: 'EXPIRED' }, expect.objectContaining({ where: { familySubscriptionId: ctx.family.id, status: 'INVITED' } }));
    expect(ctx.tenantDb.models.FamilyMember.update).toHaveBeenCalledWith({ state: 'EXPIRED' }, expect.objectContaining({ where: { familySubscriptionId: ctx.family.id, state: 'INVITED' } }));
  });

  test('activates primary and additional member subscriptions in the same transaction', async () => {
    const ctx = setup();
    const activateSubscription = jest.fn(async (_tenantDb, _id, tx) => expect(tx).toBe(ctx.transaction));

    const family = await familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', {
      transaction: ctx.transaction, activateSubscription,
    });

    expect(activateSubscription.mock.calls.map((call) => call[1])).toEqual(['sub-1', 'sub-2']);
    expect(ctx.members.every((row) => row.state === 'ACTIVE' && row.transaction === ctx.transaction)).toBe(true);
    expect(family.status).toBe('ACTIVE');
    expect(family.transaction).toBe(ctx.transaction);
  });

  test('refuses to activate an under-minimum family before activating any subscription', async () => {
    const ctx = setup({ filled: 1, minimum: 2 });
    const activateSubscription = jest.fn();

    await expect(familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', {
      transaction: ctx.transaction, activateSubscription,
    })).rejects.toMatchObject({ code: 'family_minimum_not_met', statusCode: 409 });

    expect(activateSubscription).not.toHaveBeenCalled();
    expect(ctx.family.update).not.toHaveBeenCalled();
  });

  test('rechecks account gender for each linked member before activation', async () => {
    const ctx = setup();
    ctx.tenantDb.models.MembershipPlan.findOne = jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', audience: 'WOMEN' }));
    ctx.tenantDb.models.MemberProfile.findOne = jest.fn(async () => ({ gender: 'FEMALE' }));
    const accountLookup = jest.spyOn(User, 'findByPk').mockImplementation(async (id) => ({ id, gender: id === 'user-1' ? 'FEMALE' : 'MALE', contactless: false, claimedAt: null }));
    const activateSubscription = jest.fn();

    try {
      await expect(familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', {
        transaction: ctx.transaction, activateSubscription,
      })).rejects.toMatchObject({ code: 'plan_audience_mismatch', statusCode: 409 });
    } finally { accountLookup.mockRestore(); }

    expect(activateSubscription).not.toHaveBeenCalled();
  });

  test('uses a non-account family member tenant profile gender when checking audience', async () => {
    const ctx = setup();
    ctx.tenantDb.models.MembershipPlan.findOne = jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', audience: 'WOMEN' }));
    ctx.tenantDb.models.MemberProfile.findOne = jest.fn(async ({ where }) => ({ gender: where.userId === 'user-1' ? 'FEMALE' : 'FEMALE' }));
    const accountLookup = jest.spyOn(User, 'findByPk').mockImplementation(async (id) => id === 'user-1'
      ? ({ id, gender: 'FEMALE', contactless: false, claimedAt: null }) : null);
    const activateSubscription = jest.fn();
    try {
      await familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', { transaction: ctx.transaction, activateSubscription });
    } finally { accountLookup.mockRestore(); }
    expect(activateSubscription.mock.calls.map((call) => call[1])).toEqual(['sub-1', 'sub-2']);
  });

  test('fails closed when account gender lookup is unavailable during family activation', async () => {
    const ctx = setup();
    ctx.tenantDb.models.MembershipPlan.findOne = jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', audience: 'WOMEN' }));
    const accountLookup = jest.spyOn(User, 'findByPk').mockRejectedValue(new Error('platform unavailable'));
    const activateSubscription = jest.fn();
    try {
      await expect(familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', {
        transaction: ctx.transaction, activateSubscription,
      })).rejects.toMatchObject({ code: 'gender_lookup_unavailable', statusCode: 503 });
    } finally { accountLookup.mockRestore(); }
    expect(activateSubscription).not.toHaveBeenCalled();
  });

  test('refuses a contactless member without active desk consent', async () => {
    const ctx = setup();
    ctx.members[1].userId = null;
    ctx.members[1].contactlessMemberId = 'user-2';
    const activateSubscription = jest.fn();

    await expect(familyLifecycle.activateGroup(ctx.tenantDb, 'sub-1', {
      transaction: ctx.transaction, activateSubscription,
    })).rejects.toMatchObject({ code: 'family_member_identity_incomplete', statusCode: 409 });

    expect(activateSubscription).not.toHaveBeenCalled();
  });

  test('releases every pending linked subscription and invitation as one group', async () => {
    const ctx = setup();
    const events = { create: jest.fn(async () => ({})) };
    const invitations = { update: jest.fn(async () => [1]) };
    const subscriptions = ctx.subscriptions.map((row) => ({
      ...row, update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options.transaction; }),
    }));
    ctx.tenantDb.models.MemberSubscription.findAll = jest.fn(async () => subscriptions);
    ctx.tenantDb.models.FamilyInvitation = invitations;
    ctx.tenantDb.models.FamilyRosterEvent = events;
    const released = await familyLifecycle.releasePendingGroup(ctx.tenantDb, 'sub-1', {
      transaction: ctx.transaction, actorUserId: 'staff-1', reason: 'Payment was refused at reception.',
    });
    expect(subscriptions.every((row) => row.status === 'CANCELLED' && row.transaction === ctx.transaction)).toBe(true);
    expect(ctx.members.every((row) => row.state === 'REMOVED' && row.transaction === ctx.transaction)).toBe(true);
    expect(ctx.family.status).toBe('CANCELLED');
    expect(invitations.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'REMOVED' }), expect.objectContaining({ transaction: ctx.transaction }));
    expect(events.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'FAMILY_PAYMENT_REJECTED', actorUserId: 'staff-1' }), { transaction: ctx.transaction });
    expect(released.subscriptionIds).toEqual(['sub-1', 'sub-2']);
  });

  test('cancels the entire active family on a full primary payment refund', async () => {
    const ctx = setup();
    ctx.family.status = 'ACTIVE';
    ctx.members.forEach((row) => { row.state = 'ACTIVE'; });
    const subscriptions = ctx.subscriptions.map((row) => ({
      ...row, status: 'ACTIVE', update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options.transaction; }),
    }));
    ctx.tenantDb.models.MemberSubscription.findAll = jest.fn(async () => subscriptions);
    ctx.tenantDb.models.FamilyInvitation = { update: jest.fn(async () => [0]) };
    ctx.tenantDb.models.FamilyRosterEvent = { create: jest.fn(async () => ({})) };
    const result = await familyLifecycle.cancelRefundedGroup(ctx.tenantDb, 'sub-1', {
      transaction: ctx.transaction, actorUserId: 'staff-1', reason: 'Full primary payment refund approved.',
    });
    expect(subscriptions.every((row) => row.status === 'CANCELLED' && row.transaction === ctx.transaction)).toBe(true);
    expect(ctx.members.every((row) => row.state === 'REMOVED')).toBe(true);
    expect(ctx.family.status).toBe('CANCELLED');
    expect(ctx.tenantDb.models.FamilyRosterEvent.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'FAMILY_FULL_REFUND' }), { transaction: ctx.transaction });
    expect(result.subscriptionIds).toEqual(['sub-1', 'sub-2']);
  });
});
