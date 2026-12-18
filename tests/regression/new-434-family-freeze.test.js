jest.mock('../../src/services/subscription.service', () => ({
  staffFreeze: jest.fn(async () => ({ id: 'subscription-1', status: 'FROZEN' })),
}));
jest.mock('../../src/services/membership-lifecycle.service', () => ({
  validateFreeze: jest.fn(async () => ({ approvedDays: 3 })),
  daysBetween: jest.fn(() => 3),
}));
jest.mock('../../src/services/family-lifecycle.service', () => ({
  refreshFamilyStateForSubscription: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE' })),
}));
jest.mock('../../src/services/family-notifications.service', () => ({ notifyFamilyEvent: jest.fn(async () => {}) }));

const commands = require('../../src/services/commands');
const subscriptionService = require('../../src/services/subscription.service');
const familyLifecycle = require('../../src/services/family-lifecycle.service');
const familyNotifications = require('../../src/services/family-notifications.service');
const registry = require('../../src/guards/member-gender-scope.registry');
const dateFromNow = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

describe('NEW-434 per-member family freeze', () => {
  const sub = { id: 'subscription-1', userId: 'member-1', branchId: 'branch-1', status: 'ACTIVE' };
  let ctx;
  beforeEach(() => {
    jest.clearAllMocks();
    ctx = { branchId: 'branch-1', tenantDb: { models: {
      MemberSubscription: { findByPk: jest.fn(async () => sub) },
      FamilyMember: { findOne: jest.fn(async () => ({ id: 'member-row-1', familySubscriptionId: 'family-1', memberSubscriptionId: sub.id, branchId: sub.branchId })) },
    } } };
  });

  test('request-tier action validates exact family, member, subscription and branch linkage', async () => {
    const command = commands.get('subscriptions.pause');
    await command.validate(ctx, { subscriptionId: sub.id, familySubscriptionId: 'family-1', familyMemberId: 'member-row-1', freezeFrom: dateFromNow(1), freezeTo: dateFromNow(4), reason: 'Member requested a short pause.' });
    expect(ctx.tenantDb.models.FamilyMember.findOne).toHaveBeenCalledWith({ where: {
      id: 'member-row-1', familySubscriptionId: 'family-1', memberSubscriptionId: sub.id, branchId: sub.branchId,
    }, order: [['id', 'ASC']] });
  });

  test('request-tier action refuses an unlinked family member and refreshes family state after approval', async () => {
    const command = commands.get('subscriptions.pause');
    ctx.tenantDb.models.FamilyMember.findOne.mockResolvedValue(null);
    await expect(command.validate(ctx, { subscriptionId: sub.id, familySubscriptionId: 'family-1', familyMemberId: 'wrong-row', freezeFrom: dateFromNow(1), freezeTo: dateFromNow(4), reason: 'Member requested a short pause.' }))
      .rejects.toMatchObject({ code: 'family_member_not_found', statusCode: 409 });

    ctx.tenantDb.models.FamilyMember.findOne.mockResolvedValue({ id: 'member-row-1' });
    await command.execute(ctx, { subscriptionId: sub.id, familySubscriptionId: 'family-1', familyMemberId: 'member-row-1' });
    expect(subscriptionService.staffFreeze).toHaveBeenCalledWith(ctx.tenantDb, sub.id, expect.objectContaining({ familyMemberId: 'member-row-1' }), ctx);
    expect(familyLifecycle.refreshFamilyStateForSubscription).toHaveBeenCalledWith(ctx.tenantDb, sub.id);
    expect(familyNotifications.notifyFamilyEvent).toHaveBeenCalledWith(ctx.tenantDb, 'family-1', 'family_member_frozen', expect.objectContaining({ memberSubscriptionId: sub.id }));
  });

  test('direct family freeze is explicitly registered for a scoped direct pause tier', () => {
    expect(registry.classification['host.family.member.freeze']).toMatchObject({ kind: 'scoped', permissionKey: 'subscriptions.pause', tier: 'DIRECT' });
  });
});
