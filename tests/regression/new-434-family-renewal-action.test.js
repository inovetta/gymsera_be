jest.mock('../../src/services/family-renewal.service', () => ({
  validateActionRequest: jest.fn(async () => ({ id: 'family-1' })),
  createPendingPayment: jest.fn(async () => ({ familyId: 'family-1', payment: { id: 'payment-1' } })),
}));
jest.mock('../../src/services/subscription.service', () => ({
  assertNotAwaitingFirstPayment: jest.fn(),
  renew: jest.fn(async () => ({ applied: true })),
}));
jest.mock('../../src/utils/branchAccess.utils', () => ({ assertAtBranch: jest.fn() }));

const commands = require('../../src/services/commands');
const familyRenewal = require('../../src/services/family-renewal.service');
const subscriptionService = require('../../src/services/subscription.service');

describe('NEW-434 family renewal action request', () => {
  const command = commands.get('subscriptions.create');
  const subscription = { id: 'primary-subscription', userId: 'payer-1', branchId: 'branch-1', membershipPlanId: 'plan-1' };
  const ctx = {
    branchId: 'branch-1', tenantDb: { models: {
      MemberSubscription: { findByPk: jest.fn(async () => subscription) },
      MembershipPlan: { findByPk: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', isDeactivated: false })) },
    } },
    grants: { genderScope: 'BOTH' },
  };

  beforeEach(() => jest.clearAllMocks());

  test('validates family id and quote, then creates the same payment after action approval', async () => {
    const payload = { subscriptionId: subscription.id, familySubscriptionId: 'family-1', quoteId: 'quote-1' };
    await command.validate(ctx, payload);
    expect(familyRenewal.validateActionRequest).toHaveBeenCalledWith(ctx, payload, subscription);
    await expect(command.execute(ctx, payload)).resolves.toMatchObject({ familyId: 'family-1', payment: { id: 'payment-1' } });
    expect(familyRenewal.createPendingPayment).toHaveBeenCalledWith({ tenantDb: ctx.tenantDb }, 'family-1', {
      quoteId: 'quote-1', idempotencyKey: `family-renewal-${payload.quoteId}`,
    });
    expect(subscriptionService.renew).not.toHaveBeenCalled();
  });

  test('ordinary subscription renewal continues through the existing service', async () => {
    const payload = { subscriptionId: subscription.id, memberUserId: subscription.userId };
    await command.validate(ctx, payload);
    await command.execute(ctx, payload);
    expect(subscriptionService.assertNotAwaitingFirstPayment).toHaveBeenCalledWith(subscription);
    expect(subscriptionService.renew).toHaveBeenCalledWith(subscription.userId, subscription.id, null, null, {
      approvedByHost: true, reason: null, pricingOptionId: null, membershipType: 'INDIVIDUAL', quoteId: null,
    });
    expect(familyRenewal.createPendingPayment).not.toHaveBeenCalled();
  });

  test.each([
    [{ id: 'plan-1', status: 'INACTIVE', isDeactivated: false }],
    [{ id: 'plan-1', status: 'ACTIVE', isDeactivated: true }],
  ])('refuses approval execution for a non-saleable target plan', async (plan) => {
    const invalidCtx = { ...ctx, tenantDb: { models: {
      ...ctx.tenantDb.models,
      MembershipPlan: { findByPk: jest.fn(async () => plan) },
    } } };
    await expect(command.validate(invalidCtx, { subscriptionId: subscription.id, memberUserId: subscription.userId }))
      .rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
  });

  test('refuses a renewal approval carrying an inactive pricing option', async () => {
    const invalidCtx = { ...ctx, tenantDb: { models: {
      ...ctx.tenantDb.models,
      MembershipPricingOption: { findByPk: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'plan-1', membershipType: 'INDIVIDUAL', status: 'INACTIVE' })) },
      MembershipPriceQuote: { findOne: jest.fn() },
    } } };
    await expect(command.validate(invalidCtx, {
      subscriptionId: subscription.id, memberUserId: subscription.userId,
      pricingOptionId: 'option-1', membershipType: 'INDIVIDUAL', quoteId: 'quote-1',
    })).rejects.toMatchObject({ statusCode: 422, code: 'plan_not_available' });
  });

  test('passes a quoted pricing option and custom period through to renewal', async () => {
    const payload = {
      subscriptionId: subscription.id, memberUserId: subscription.userId, planId: 'plan-1',
      startDate: '2026-12-20', reason: 'Delayed enrollment correction',
      pricingOptionId: 'option-3-month', membershipType: 'INDIVIDUAL', quoteId: 'renew-quote-1',
    };
    await command.execute(ctx, payload);
    expect(subscriptionService.renew).toHaveBeenCalledWith(subscription.userId, subscription.id, 'plan-1', '2026-12-20', {
      approvedByHost: true, reason: 'Delayed enrollment correction',
      pricingOptionId: 'option-3-month', membershipType: 'INDIVIDUAL', quoteId: 'renew-quote-1',
    });
    expect(familyRenewal.createPendingPayment).not.toHaveBeenCalled();
  });
});
