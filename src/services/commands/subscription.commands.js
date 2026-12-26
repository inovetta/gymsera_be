/**
 * Approvable commands for the Subscriptions module.
 *
 * Each maps onto an existing subscription.service call, so the approval engine
 * gains nothing to maintain and loses no behaviour.
 */
const { register } = require('./index');
const { createError } = require('../../utils/response.utils');
const { assertAtBranch } = require('../../utils/branchAccess.utils');

const requireSubscription = async (ctx, payload) => {
  if (!payload || !payload.subscriptionId) {
    throw createError('A subscription is required', 400);
  }
  const { MemberSubscription } = ctx.tenantDb.models;
  const sub = await MemberSubscription.findByPk(payload.subscriptionId);
  if (!sub) throw createError('That subscription no longer exists', 409);
  return sub;
};

const requireLivePlan = async (ctx, planId) => {
  if (!planId) throw createError('A plan is required', 400);
  return require('../plan-availability.service').getPlan(ctx.tenantDb.models, planId);
};

register({
  actionKey: 'subscriptions.create',
  summarize: (p) => `Renew — ${p.memberName || p.memberUserId || 'member'}`,
  validate: async (ctx, payload) => {
    const sub = await requireSubscription(ctx, payload);
    assertAtBranch(ctx.branchId, sub.branchId, 'That subscription');
    if (payload.startDate) {
      const branch = await ctx.tenantDb.models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone'] });
      const today = require('../ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      const isRequestTier = !ctx.approvalId && ctx.grants?.tierFor?.('subscriptions.create') === 'REQUEST';
      if (payload.startDate < today && !isRequestTier
        && !ctx.grants?.isOwner && !ctx.grants?.has?.('subscriptions.set_start_date')) {
        throw createError('You do not have permission to set a past membership start date.', 403, 'permission_denied');
      }
    }
    if (payload.familySubscriptionId) {
      if (!payload.quoteId) throw createError('A family renewal quote is required', 400, 'quote_required');
      await require('../family-renewal.service').validateActionRequest(ctx, payload, sub);
      return;
    }
    await requireLivePlan(ctx, payload.planId || sub.membershipPlanId);
    // NEW-369: refused when asked, not only when it would run.
    require('../subscription.service').assertNotAwaitingFirstPayment(sub);
    const renewalFields = ['pricingOptionId', 'membershipType', 'quoteId'];
    if (renewalFields.some((field) => Object.prototype.hasOwnProperty.call(payload, field))) {
      const option = payload.pricingOptionId && await require('../plan-availability.service').getPricingOption(ctx.tenantDb.models, payload.pricingOptionId);
      if (option && (option.membershipPlanId !== (payload.planId || sub.membershipPlanId) || option.membershipType !== payload.membershipType)) {
        throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
      }
      const quote = payload.quoteId && await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: {
        quoteId: payload.quoteId,
        userId: sub.userId,
        branchId: sub.branchId,
        membershipPlanId: payload.planId || sub.membershipPlanId,
        pricingOptionId: payload.pricingOptionId,
        membershipType: payload.membershipType,
        consumedAt: null,
      } });
      if (!option || !quote || new Date(quote.expiresAt) <= new Date() || quote.pricingSnapshot?.operation !== 'RENEW') {
        throw createError('This quote expired or no longer matches the current renewal. Request a new quote.', 409, 'stale_quote');
      }
    }
  },
  execute: async (ctx, payload) => {
    if (payload.familySubscriptionId) {
      const idempotencyKey = `family-renewal-${payload.quoteId}`;
      return require('../family-renewal.service').createPendingPayment(
        { tenantDb: ctx.tenantDb }, payload.familySubscriptionId, { quoteId: payload.quoteId, idempotencyKey }
      );
    }
    const subscriptionService = require('../subscription.service');
    // planId/startDate are optional — omitted, renew() extends the current plan
    // from the current end date, which is what a plain "Renew" action means.
    // Passed, it doubles as a renew-with-a-different-plan action, matching what
    // subscriptionService.renew already supports.
    // Approved (or DIRECT-tier) staff action: applies at once (NEW-40). Only a
    // member's own renewal waits for its payment.
    // Host Renew creates the next period's pending payment. It must not grant a
    // free period; collection activates it and applies the dates exactly once.
    // NEW-40: a host-approved staff renewal is an immediate entitlement change.
    // Member self-renewal remains payment-gated in subscription.service.js.
    return subscriptionService.renew(payload.memberUserId, payload.subscriptionId, payload.planId || null, payload.startDate || null, {
      approvedByHost: true,
      reason: payload.reason || null,
      pricingOptionId: payload.pricingOptionId || null,
      membershipType: payload.membershipType || 'INDIVIDUAL',
      quoteId: payload.quoteId || null,
    });
  },
});

register({
  actionKey: 'subscriptions.plan.change',
  summarize: (p) => `Change plan — ${p.memberName || p.memberUserId || 'member'}${p.newPlanName ? ` → ${p.newPlanName}` : ''}`,
  validate: async (ctx, payload) => {
    const sub = await requireSubscription(ctx, payload);
    assertAtBranch(ctx.branchId, sub.branchId, 'That subscription');
    await requireLivePlan(ctx, payload.newPlanId);
  },
  execute: async (_ctx, payload) => {
    const subscriptionService = require('../subscription.service');
    // `upgrade` is a plan change with proration; the caller says which it wants.
    return payload.isUpgrade
      // Approved (or DIRECT-tier) staff action: applies at once, like a
      // host-approved staff upgrade (FLOW-08). Only a member's own upgrade waits.
      ? subscriptionService.upgradeSubscription(payload.memberUserId, payload.subscriptionId, payload.newPlanId, { approvedByHost: true })
      : subscriptionService.changePlan(payload.memberUserId, payload.subscriptionId, payload.newPlanId);
  },
});

// NEW-250: staff freeze and cancel. Before these, the CMS and the app sent staff to the member
// routes /subscriptions/:id/freeze|cancel, which only find the caller's own subscription (NEW-08),
// so every staff Freeze / Cancel answered 404. The rules are the member routes' rules
// (assertFreezable / assertCancellable), checked here and again under the row lock.
const requireSubscriptionAtBranch = async (ctx, payload) => {
  const sub = await requireSubscription(ctx, payload);
  // The grants were resolved for ctx.branchId: the row must be at that branch.
  if (ctx.branchId && sub.branchId && sub.branchId !== ctx.branchId) {
    throw createError('That subscription belongs to another branch', 409);
  }
  return sub;
};

register({
  actionKey: 'subscriptions.pause',
  summarize: (p) => `Freeze — ${p.memberName || 'member'} (${p.freezeFrom} to ${p.freezeTo})`,
  validate: async (ctx, payload) => {
    if (!payload.freezeFrom || !payload.freezeTo) throw createError('freezeFrom and freezeTo are required', 400);
    const hasFamilyContext = Boolean(payload.familySubscriptionId || payload.familyMemberId);
    if (hasFamilyContext) {
      const reason = String(payload.reason || '').trim();
      if (reason.length < 10 || reason.length > 500) throw createError('reason must contain 10 to 500 characters', 422, 'validation_failed');
    }
    const sub = await requireSubscriptionAtBranch(ctx, payload);
    if (payload.familySubscriptionId || payload.familyMemberId) {
      const member = payload.familyMemberId && await ctx.tenantDb.models.FamilyMember.findOne({ where: {
        id: payload.familyMemberId,
        familySubscriptionId: payload.familySubscriptionId,
        memberSubscriptionId: sub.id,
        branchId: sub.branchId,
      }, order: [['id', 'ASC']] });
      if (!member) throw createError('That family member subscription does not match', 409, 'family_member_not_found');
    }
    await require('../membership-lifecycle.service').validateFreeze(ctx.tenantDb, sub, payload.freezeFrom,
      Math.max(1, require('../membership-lifecycle.service').daysBetween(payload.freezeFrom, payload.freezeTo)), payload.reason || 'Staff freeze');
  },
  execute: async (ctx, payload) => {
    const subscriptionService = require('../subscription.service');
    const result = await subscriptionService.staffFreeze(ctx.tenantDb, payload.subscriptionId, payload, ctx);
    if (payload.familySubscriptionId) {
      await require('../family-lifecycle.service').refreshFamilyStateForSubscription(ctx.tenantDb, payload.subscriptionId);
      if (result.status === 'FROZEN') {
        await require('../family-notifications.service').notifyFamilyEvent(ctx.tenantDb, payload.familySubscriptionId, 'family_member_frozen', {
          familyMemberId: payload.familyMemberId, memberSubscriptionId: payload.subscriptionId,
        });
      }
    }
    return result;
  },
});

register({
  actionKey: 'subscriptions.cancel',
  summarize: (p) => `Cancel subscription — ${p.memberName || 'member'}`,
  validate: async (ctx, payload) => {
    const sub = await requireSubscriptionAtBranch(ctx, payload);
    if (payload.familySubscriptionId) {
      const reason = String(payload.reason || '').trim();
      if (reason.length < 10 || reason.length > 500) throw createError('reason must contain 10 to 500 characters', 422, 'validation_failed');
      await require('../family-cancel.service').validateAction(ctx, payload, sub);
      return;
    }
    require('../subscription.service').assertCancellable(sub);
  },
  execute: async (ctx, payload) => {
    if (payload.familySubscriptionId) {
      return require('../family-cancel.service').cancel(ctx.tenantDb, payload.familySubscriptionId, {
        actorUserId: ctx.userId, reason: payload.reason, genderScope: ctx.grants?.genderScope,
      });
    }
    const subscriptionService = require('../subscription.service');
    return subscriptionService.staffCancel(ctx.tenantDb, payload.subscriptionId, {
      voidReason: payload.voidReason,
      deferPaymentVoid: payload.deferPaymentVoid === true,
    });
  },
});
