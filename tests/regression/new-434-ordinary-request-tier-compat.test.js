jest.mock('../../src/services/subscription.service', () => ({
  assertNotAwaitingFirstPayment: jest.fn(),
}));
jest.mock('../../src/services/membership-lifecycle.service', () => ({
  validateFreeze: jest.fn(async () => ({ approvedDays: 3 })),
  daysBetween: jest.fn(() => 3),
}));

const commands = require('../../src/services/commands');
const subscriptionService = require('../../src/services/subscription.service');
const lifecycle = require('../../src/services/membership-lifecycle.service');
const dateFromNow = (days) => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

describe('NEW-434 preserves ordinary subscription request-tier payloads', () => {
  const subscription = { id: 'sub-1', branchId: 'branch-1', status: 'ACTIVE', membershipPlanId: 'plan-1', pricingOptionId: 'option-1' };
  const ctx = { branchId: 'branch-1', tenantDb: { models: {
    MemberSubscription: { findByPk: jest.fn(async () => subscription) },
    MembershipPlan: { findByPk: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', isDeactivated: false })) },
    MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'plan-1', membershipType: 'INDIVIDUAL', status: 'ACTIVE' })) },
  } } };

  beforeEach(() => jest.clearAllMocks());

  test('subscriptions.create validates the existing ordinary payload without family fields', async () => {
    const command = commands.get('subscriptions.create');
    await expect(command.validate(ctx, { subscriptionId: subscription.id, memberUserId: 'member-1' })).resolves.toBeUndefined();
    expect(subscriptionService.assertNotAwaitingFirstPayment).toHaveBeenCalledWith(subscription);
    expect(ctx.tenantDb.models.MembershipPlan.findByPk).toHaveBeenCalledWith(subscription.membershipPlanId, {});
  });

  test('subscriptions.pause accepts the existing ordinary payload without family fields or reason', async () => {
    const command = commands.get('subscriptions.pause');
    const payload = {
      subscriptionId: subscription.id,
      memberUserId: 'member-1',
      freezeFrom: dateFromNow(1),
      freezeTo: dateFromNow(4),
    };
    await expect(command.validate(ctx, payload)).resolves.toBeUndefined();
    expect(lifecycle.validateFreeze).toHaveBeenCalledWith(
      ctx.tenantDb, subscription, payload.freezeFrom, 3, 'Staff freeze',
    );
  });
});
