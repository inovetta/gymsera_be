const crypto = require('crypto');
const { Op } = require('sequelize');
const { GymListing, Tenant, UserGymMembership, User } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { createError, buildPagination } = require('../utils/response.utils');
const { SubscriptionStatus } = require('../constants/subscription-status');
const { PaymentStatus, InvoiceStatus } = require('../constants/payment-status');
const {
  toMinorUnits,
  fromMinorUnits,
  toMajorUnitsNumber,
  compareMoney,
  subtractMoney,
} = require('../utils/money.utils');
const notificationsService = require('./notifications.service');
const emailService = require('./email.service');
const planAvailability = require('./plan-availability.service');

// ── Helpers ───────────────────────────────────────────────────────────────────

const LIFECYCLE_ACTION_STATUSES = Object.freeze({
  renew: new Set(['ACTIVE', 'EXPIRED', 'FROZEN']),
  changePlan: new Set(['ACTIVE', 'FROZEN', 'EXPIRED']),
  upgrade: new Set(['ACTIVE', 'FROZEN']),
});

const lifecycleActionAvailability = (action, status) => {
  const allowed = LIFECYCLE_ACTION_STATUSES[action]?.has(String(status || '').toUpperCase()) === true;
  return { allowed, reasonCode: allowed ? null : 'invalid_state' };
};

const assertLifecycleActionAllowed = (action, subscription) => {
  const availability = lifecycleActionAvailability(action, subscription?.status);
  if (!availability.allowed) throw createError(`This subscription state does not allow ${action}.`, 409, availability.reasonCode);
  return true;
};

const assertUpgradePlanAvailableAtBranch = async (models, subscription, targetPlan, targetOption = null, { allowPrivate = false } = {}) => {
  planAvailability.assertPlanAvailable(targetPlan);
  const branch = subscription.branchId && await models.Branch.findByPk(subscription.branchId, { attributes: ['id', 'businessId', 'status'] });
  const planOfferedHere = branch && branch.status === 'ACTIVE'
    && (targetPlan.branchId ? targetPlan.branchId === branch.id : targetPlan.businessId === branch.businessId);
  if (!planOfferedHere || (!allowPrivate && !targetPlan.isPublic)) throw createError('This membership plan is not available at this branch.', 404, 'plan_not_available');
  if (targetOption) {
    planAvailability.assertPricingOptionAvailable(targetOption);
    if (targetOption.membershipPlanId !== targetPlan.id) throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
  }
  return { branch };
};

/**
 * Calculate the subscription end date from a start date and plan duration.
 * Returns an ISO date string (YYYY-MM-DD).
 */
const { addPlanDuration } = require('../utils/business-date.utils');
const _calcEndDate = addPlanDuration;

// Validate an explicitly requested renewal start before mutating the current
// entitlement. A renewal may begin on/after the current period end (or today
// once that period has ended), never inside an already settled period.
const validateRenewalStartDate = async (models, sub, requestedStartDate, reason = null, transaction = null) => {
  if (!requestedStartDate) return null;
  const opts = transaction ? { transaction } : {};
  const branch = sub.branchId ? await models.Branch.findByPk(sub.branchId, { ...opts, attributes: ['id', 'timezone'] }) : null;
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const { addDays } = require('../utils/business-date.utils');
  const value = String(requestedStartDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw createError('startDate must be an ISO date (YYYY-MM-DD)', 422, 'validation_failed');
  if (value < today) {
    if (!reason || String(reason).trim().length < 10) throw createError('A reason of at least 10 characters is required for a custom start date', 422, 'reason_required');
    if (value < addDays(today, -30)) throw createError('The start date is more than 30 days old', 422, 'start_date_too_old');
  }
  require('../utils/business-date.utils').assertStartDateWithinWindow(value, today);
  if (sub.endDate && value < String(sub.endDate).slice(0, 10)) {
    throw createError('The start date overlaps the member’s previous period', 422, 'start_date_overlaps_previous_period');
  }
  const plan = await models.MembershipPlan.findByPk(sub.membershipPlanId, opts);
  if (!plan) return null;
  const endDate = _calcEndDate(value, plan.durationType, plan.durationValue);
  if (value < today && endDate < today) throw createError('The resulting period has already ended', 422, 'period_already_ended');
  return { startDate: value, endDate };
};

/**
 * Return the immutable period a payment is intended to settle.  For a renewal
 * request, calculate the next period without changing the subscription.  This
 * is intentionally date-based and never uses updatedAt.
 */
const paymentPeriodFor = async (models, subscription, planId = null, transaction = null, requestedStartDate = null) => {
  if (!subscription) return { startDate: null, endDate: null };
  const opts = transaction ? { transaction } : {};
  const plan = await models.MembershipPlan.findByPk(planId || subscription.membershipPlanId, opts);
  if (!plan) return { startDate: subscription.startDate, endDate: subscription.endDate };
  if (!planId && !requestedStartDate) return { startDate: subscription.startDate, endDate: subscription.endDate };
  const branch = subscription.branchId
    ? await models.Branch.findByPk(subscription.branchId, { ...opts, attributes: ['id', 'timezone'] })
    : null;
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const startDate = requestedStartDate || (subscription.endDate && String(subscription.endDate) > today
    ? String(subscription.endDate).slice(0, 10)
    : today);
  return { startDate, endDate: _calcEndDate(startDate, plan.durationType, plan.durationValue) };
};

const { getNextInvoiceNumber } = require('./invoice-sequence.service');

// Payments a member has started for a subscription that nobody has settled yet.
const LIVE_PAYMENT_STATUSES = [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED];
const legacyPaymentStatus = (status) => {
  if (status === PaymentStatus.CANCELLED) return PaymentStatus.FAILED;
  if (status === PaymentStatus.STAFF_COLLECTED) return PaymentStatus.PENDING;
  return status;
};

/**
 * Generate a unique QR token for a new subscription.
 */
const _generateQrToken = () => `GE-${crypto.randomBytes(20).toString('hex').toUpperCase()}`;

const assertIndividualCheckout = (membershipType) => {
  if (membershipType === 'FAMILY') {
    throw createError('Family pricing must use the family quote and checkout flow.', 409, 'family_checkout_required');
  }
};

/**
 * Resolve tenant DB from a GymListing UUID.
 * Returns { models, organizationId, encryptedConnStr }.
 */
const _resolveTenant = async (businessId) => {
  let listing = await GymListing.findOne({
    where: { id: businessId, status: 'ACTIVE' },
    attributes: ['id', 'organizationId', 'name'],
  });

  let organizationId = listing ? listing.organizationId : null;

  if (!listing) {
    // If listing not found, it could be a branch ID directly
    const tenants = await Tenant.findAll({
      where: { status: 'ACTIVE' },
      attributes: ['id', 'connectionStringEncrypted'],
    });

    for (const t of tenants) {
      try {
        if (!t.connectionStringEncrypted || t.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
        const tenantDb = await TenantDbManager.getConnection(t.id, t.connectionStringEncrypted);
        const { Branch } = tenantDb.models;
        const branch = await Branch.findByPk(businessId);
        if (branch) {
          organizationId = t.id;
          if (branch.businessId) {
            listing = await GymListing.findOne({
              where: { id: branch.businessId, status: 'ACTIVE' },
              attributes: ['id', 'organizationId', 'name'],
            });
          }
          break;
        }
      } catch (err) {
        // Ignore
      }
    }
  }

  if (!organizationId) throw createError('Gym not found or not active', 404);

  if (!listing) {
    listing = await GymListing.findOne({
      where: { organizationId, status: 'ACTIVE' },
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      attributes: ['id', 'organizationId', 'name'],
    });
  }
  if (!listing) throw createError('Gym listing not found or not active', 404);

  const tenant = await Tenant.findOne({
    where: { id: organizationId, status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted', 'ownerUserId'],
  });
  if (!tenant) throw createError('Gym tenant is not available', 503);

  const tenantDb = await TenantDbManager.getConnection(
    tenant.id,
    tenant.connectionStringEncrypted
  );
  return { models: tenantDb.models, tenantDb, organizationId: tenant.id, gymListing: listing };
};

/**
 * Resolve tenant DB from a subscriptionId via the Platform cross-tenant index.
 * Tries subscriptionId field first; falls back to matching by UserGymMembership.id
 * to handle cases where the client sends the membership record's own PK.
 */
const _resolveBySubscriptionId = async (subscriptionId, userId) => {
  let index = await UserGymMembership.findOne({ where: { subscriptionId, userId } });
  if (!index) {
    index = await UserGymMembership.findOne({ where: { id: subscriptionId, userId } });
  }

  if (!index) throw createError('Subscription not found', 404, 'subscription_not_found');

  // Use the real MemberSubscription UUID stored in the index; fall back to the
  // passed value only if the field was never populated (older records).
  const resolvedSubscriptionId = index.subscriptionId || subscriptionId;

  const tenant = await Tenant.findOne({
    where: { id: index.organizationId, status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted'],
  });
  if (!tenant) throw createError('Gym tenant is not available', 503);

  const tenantDb = await TenantDbManager.getConnection(
    tenant.id,
    tenant.connectionStringEncrypted
  );
  return { models: tenantDb.models, index, resolvedSubscriptionId, tenantDb, organizationId: tenant.id };
};

/**
 * Server price of a membership's first payment, in integer minor units:
 * plan price + security fee + joining fee (waived when the member already had
 * a non-pending membership at this branch). The client never sends a price.
 */
const priceFirstPayment = async (models, plan, userId, branchId, { waiveJoiningFee = false, transaction = null } = {}) => {
  const currentBranch = branchId ? await models.Branch.findByPk(branchId, { attributes: ['id', 'businessId'], ...(transaction ? { transaction } : {}) }) : null;
  const businessBranches = currentBranch ? await models.Branch.findAll({ where: { businessId: currentBranch.businessId }, attributes: ['id'], ...(transaction ? { transaction } : {}) }) : [];
  const hasPreviousSubscription = await models.MemberSubscription.findOne({
    where: { userId, branchId: { [Op.in]: businessBranches.map((row) => row.id) }, status: { [Op.not]: SubscriptionStatus.PENDING } },
    ...(transaction ? { transaction } : {}),
  });
  const subtotalMinor = toMinorUnits(plan.price);
  const planJoiningMinor = toMinorUnits(plan.joiningFee || 0);
  const isNewMember = !hasPreviousSubscription;
  const joiningFeeWaived = isNewMember && waiveJoiningFee === true && planJoiningMinor > 0;
  const joiningMinor = hasPreviousSubscription || joiningFeeWaived ? 0 : planJoiningMinor;
  const securityMinor = toMinorUnits(plan.securityFee || 0);
  return {
    subtotalMinor,
    joiningMinor,
    securityMinor,
    totalAmountMinor: subtotalMinor + joiningMinor + securityMinor,
    isNewMember,
    joiningFeeWaived,
    waivedJoiningMinor: joiningFeeWaived ? planJoiningMinor : 0,
  };
};

/**
 * NEW-163 (P7c item 8): a traveller books only a plan the branch offers to travellers: shown to
 * travellers (isPublic) and either this branch's own plan or a gym-wide plan (branchId null) of the
 * same gym. Before, any ACTIVE plan id was accepted, so a hidden plan or another branch's plan could
 * be booked by sending its id.
 */
const assertPlanBookableAt = (plan, branch) => {
  const offeredHere = plan.branchId ? plan.branchId === branch.id : plan.businessId === branch.businessId;
  if (!plan.isPublic || !offeredHere) {
    throw createError('This plan is not available at this branch.', 404, 'plan_not_available');
  }
};

// ── GET /subscriptions/quote ──────────────────────────────────────────────────
/**
 * BUG-34 / NEW-150: what POST /subscriptions will charge this traveller, so the order
 * screen shows the server's price (no platform fee, R-74; no promo code) instead of its own.
 */
const quoteFirstPayment = async (userId, { planId, businessId, branchId, pricingOptionId = null, membershipType = 'INDIVIDUAL', startDate = null, reason = null, referralInvitationId = null, referralPartnerId = null, referralReason = null, tenantDb: suppliedTenantDb = null, concession = null, actorId = null, req = null, newMember = null, waiveJoiningFee = false, waiverReason = null }) => {
  assertIndividualCheckout(membershipType);
  const resolved = suppliedTenantDb ? { tenantDb: suppliedTenantDb, models: suppliedTenantDb.models } : await _resolveTenant(businessId);
  const { models, tenantDb } = resolved;

  const plan = await models.MembershipPlan.findByPk(planId);
  if (!plan) throw createError('Membership plan not found.', 404, 'plan_not_found');
  planAvailability.assertPlanAvailable(plan);
  let gymGender = newMember?.gymGender || null;
  if (suppliedTenantDb && userId && !gymGender && models.MemberSubscription) {
    const existingMembership = await models.MemberSubscription.findOne({ where: { userId, branchId }, attributes: ['gymGender'], order: [['updatedAt', 'DESC']] });
    gymGender = existingMembership?.gymGender || null;
  }
  await require('./membership-audience.service').assertAudience(models, plan, userId, { staffManaged: Boolean(suppliedTenantDb), gymGender });
  const branch = await models.Branch.findOne({ where: { id: branchId, status: 'ACTIVE' } });
  if (!branch) throw createError('Branch not found or inactive', 404);
  if (!suppliedTenantDb) {
    assertPlanBookableAt(plan, branch);
    await require('./discovery.service').assertBranchBookable(branch.id);
  }

  if (pricingOptionId) {
    const option = await planAvailability.getPricingOption(models, pricingOptionId);
    if (option.membershipPlanId !== plan.id || option.membershipType !== membershipType) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    const today = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
    require('./membership-pricing.service').assertOptionSellableAt(option, today);
    const rules = await models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: option.id, status: 'ACTIVE' } });
    const priced = await priceFirstPayment(models, plan, userId, branch.id, { waiveJoiningFee });
    const discountCandidates = rules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value }));
    if (concession) {
      if (!String(concession.reason || '').trim() || String(concession.reason).trim().length > 500) throw createError('A reason is required for a manual concession.', 422, 'manual_concession_reason_required');
      if (!['PERCENT', 'FIXED_AMOUNT'].includes(concession.type) || !Number.isFinite(Number(concession.value)) || Number(concession.value) < 0 || (concession.type === 'PERCENT' && Number(concession.value) > 100)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
      discountCandidates.push({ eligibilityKind: 'MANUAL_CONCESSION', kind: concession.type === 'PERCENT' ? 'PERCENT' : 'FIXED', value: concession.value, reason: String(concession.reason).trim() });
    }
    let referralBinding = null;
    let referralUnavailable = false;
    if (referralInvitationId) {
      try {
        referralBinding = await require('./referral.service').candidateForQuote(tenantDb, userId, referralInvitationId, { businessId: branch.businessId, branchId: branch.id, pricingOptionId: option.id, membershipType });
        discountCandidates.push(referralBinding.candidate);
      } catch (err) {
        if (!String(err.code || '').startsWith('referral_')) throw err;
        referralUnavailable = true;
      }
    }
    if (referralPartnerId) {
      if (referralInvitationId) throw createError('Invitation and desk partner cannot be combined.', 400, 'validation_failed');
      referralBinding = await require('./referral.service').createDeskQuoteUse(tenantDb, actorId, referralPartnerId, referralReason, { businessId: branch.businessId, branchId: branch.id, pricingOptionId: option.id, membershipType, memberId: userId });
      discountCandidates.push(referralBinding.candidate);
    }
    const quote = require('./membership-pricing.service').calculateQuote({
      option: { ...option.get({ plain: true }), currency: branch.currency || 'PKR' }, joiningFeeIncluded: priced.joiningMinor > 0,
      joiningFeeMinor: priced.joiningMinor, securityDepositMinor: priced.securityMinor,
      discountCandidates,
      maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
    });
    if (priced.joiningFeeWaived) quote.lines.push({ type: 'JOINING_FEE', description: 'Joining fee (waived)', quantity: 1, unitAmount: toMajorUnitsNumber(toMinorUnits(plan.joiningFee || 0)), amount: 0, waived: true });
    const requestedStartDate = startDate ? String(startDate) : today;
    const canonicalStartDate = /^\d{4}-\d{2}-\d{2}$/.test(requestedStartDate)
      ? new Date(`${requestedStartDate}T00:00:00.000Z`).toISOString().slice(0, 10)
      : null;
    if (canonicalStartDate !== requestedStartDate) throw createError('startDate must be an ISO date (YYYY-MM-DD)', 422, 'validation_failed');
    if (requestedStartDate < today) {
      const { addDays } = require('../utils/business-date.utils');
      if (!reason || String(reason).trim().length < 10) throw createError('A reason of at least 10 characters is required for a custom start date', 422, 'reason_required');
      if (requestedStartDate < addDays(today, -30)) throw createError('The start date is more than 30 days old', 422, 'start_date_too_old');
    }
    require('../utils/business-date.utils').assertStartDateWithinWindow(requestedStartDate, today);
    const durationType = { DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' }[option.durationUnit];
    const periodEndDate = _calcEndDate(requestedStartDate, durationType, option.durationValue);
    if (requestedStartDate < today && periodEndDate < today) throw createError('The resulting period has already ended', 422, 'period_already_ended');
    const period = { startDate: requestedStartDate, endDate: periodEndDate };
    const quoteId = require('crypto').randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const intendedMemberHash = newMember ? require('crypto').createHash('sha256').update([newMember.email || '', newMember.phone || '', String(newMember.fullName || '').trim().toLowerCase()].map((v) => String(v).trim().toLowerCase()).join('|')).digest('hex') : null;
    const referralDiscountLine = quote.lines.find((line) => line.type === 'DISCOUNT' && line.metadata?.eligibilityKind === 'REFERRAL');
    if (referralBinding && !referralDiscountLine) {
      if (referralBinding.source === 'DESK') {
        await tenantDb.sequelize.transaction(async (transaction) => {
          const invitation = await models.ReferralInvitation.findByPk(referralBinding.invitation.id, { transaction, lock: transaction.LOCK.UPDATE });
          if (invitation?.status === 'PENDING') {
            invitation.status = 'CANCELLED'; invitation.releasedAt = new Date(); await invitation.save({ transaction });
            await require('./referral.service').event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: 'INVITATION_CANCELLED', actorId, reason: 'The referral discount was not selected.' }, transaction);
          }
        });
      }
      referralBinding = null;
      referralUnavailable = true;
    }
    const referralDiscountMinor = referralDiscountLine ? Math.abs(toMinorUnits(referralDiscountLine.amount)) : 0;
    const referralSnapshot = referralBinding ? { partnerId: referralBinding.partner.id, invitationId: referralBinding.invitation.id, rule: referralBinding.invitation.pricingRuleSnapshot || require('./referral.service').effectiveDiscount(referralBinding.partner, referralBinding.programme), discountMinor: referralDiscountMinor, source: referralBinding.source || 'INVITATION', ...(referralBinding.reason ? { reason: referralBinding.reason, actorId } : {}) } : null;
    if (referralBinding?.source === 'DESK') {
      referralBinding.invitation.reason = referralBinding.reason;
      await referralBinding.invitation.update({ reason: referralBinding.reason });
      await require('./audit.service').record({ tenantDb, userId: actorId, branchId: branch.id, req }, { action: 'referrals.attach', targetType: 'referral_invitation', targetId: referralBinding.invitation.id, after: { partnerId: referralBinding.partner.id, quoteId, reason: referralBinding.reason } });
    }
    await models.MembershipPriceQuote.create({ quoteId, userId: userId || actorId, memberId: userId || null, branchId: branch.id, membershipPlanId: plan.id, pricingOptionId: option.id, membershipType, currency: branch.currency || 'PKR', amount: quote.total, lines: quote.lines, pricingSnapshot: { ...quote, audience: plan.audience || 'EVERYONE', option: option.get({ plain: true }), period, joiningFeeWaived: priced.joiningFeeWaived, waiverReason: priced.joiningFeeWaived ? String(waiverReason || '').trim() : null, waivedJoiningMinor: priced.waivedJoiningMinor || 0, staffCreated: Boolean(suppliedTenantDb), intendedMemberId: userId || null, intendedMemberHash, referral: referralSnapshot }, expiresAt });
    if (concession) await require('./audit.service').record({ tenantDb, userId: actorId, branchId: branch.id, req }, { action: 'subscriptions.discount.concession.quote', targetType: 'membership_price_quote', targetId: quoteId, after: { memberId: userId || null, planId: plan.id, pricingOptionId: option.id, membershipType, type: concession.type, value: concession.value, amount: quote.selectedDiscount?.amountMinor ?? null, reason: String(concession.reason).trim() } });
    if (priced.joiningFeeWaived) await require('./audit.service').record({ tenantDb, userId: actorId, branchId: branch.id, req }, { action: 'payments.waive_joining_fee.quote', targetType: 'membership_price_quote', targetId: quoteId, after: { memberId: userId || null, planId: plan.id, pricingOptionId: option.id, waivedAmount: toMajorUnitsNumber(priced.waivedJoiningMinor), reason: String(waiverReason || '').trim() } });
    return { ...quote, quoteId, expiresAt, pricingOptionId: option.id, membershipType, joiningFeeWaived: priced.joiningFeeWaived, planId: plan.id, branchId: branch.id, period, ...(referralBinding ? { referral: { eligible: true, ...(referralBinding.source === 'DESK' ? { partnerId: referralBinding.partner.id, source: 'DESK' } : { invitationId: referralBinding.invitation.id }), partnerDisplayName: referralBinding.partnerDisplayName } } : (referralInvitationId || referralPartnerId) && referralUnavailable ? { referral: { eligible: false, messageCode: 'referral_unavailable' } } : {}) };
  }
  const { subtotalMinor, joiningMinor, securityMinor, totalAmountMinor } = await priceFirstPayment(models, plan, userId, branch.id);
  return {
    planId: plan.id,
    branchId: branch.id,
    currency: branch.currency || 'PKR',
    price: toMajorUnitsNumber(subtotalMinor),
    joiningFee: toMajorUnitsNumber(joiningMinor),
    securityFee: toMajorUnitsNumber(securityMinor),
    totalPrice: toMajorUnitsNumber(totalAmountMinor),
  };
};

/**
 * BUG-31: a traveller's request (created by the member) starts on the day the host approves
 * it, in the branch's timezone; the dates written when it was sent were only an estimate.
 * A membership staff entered keeps the start date they chose (null = keep the dates).
 */
const datesOnApproval = async (models, sub, transaction = null, requestedStartDate = null, reason = null) => {
  if (requestedStartDate && sub.status !== 'PENDING') {
    throw createError('A start date can only be set for a pending membership', 422, 'start_date_not_allowed');
  }
  const opts = transaction ? { transaction } : {};
  const plan = await models.MembershipPlan.findByPk(sub.membershipPlanId, opts);
  if (!plan) return null;
  const branch = sub.branchId ? await models.Branch.findByPk(sub.branchId, { ...opts, attributes: ['id', 'timezone'] }) : null;
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch ? branch.timezone : undefined);
  let startDate = today;
  if (requestedStartDate) {
    const [year, month, day] = String(requestedStartDate).split('-').map(Number);
    const canonical = Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)
      ? new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10)
      : null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedStartDate) || canonical !== requestedStartDate) {
      throw createError('startDate must be an ISO date (YYYY-MM-DD)', 422, 'validation_failed');
    }
    const { addDays } = require('../utils/business-date.utils');
    if (requestedStartDate < today && (!reason || String(reason).trim().length < 10)) {
      throw createError('A reason of at least 10 characters is required for a custom start date', 422, 'reason_required');
    }
    if (requestedStartDate < addDays(today, -30)) throw createError('The start date is more than 30 days old', 422, 'start_date_too_old');
    require('../utils/business-date.utils').assertStartDateWithinWindow(requestedStartDate, today);
    const previous = await models.MemberSubscription.findOne({
      where: { userId: sub.userId, branchId: sub.branchId, id: { [Op.ne]: sub.id }, endDate: { [Op.ne]: null } },
      order: [['endDate', 'DESC']], attributes: ['endDate'], ...opts,
    });
    if (previous?.endDate && requestedStartDate < String(previous.endDate).slice(0, 10)) {
      throw createError('The start date overlaps the member’s previous period', 422, 'start_date_overlaps_previous_period');
    }
    startDate = requestedStartDate;
  }
  const pricingSnapshot = await models.MembershipPricingSnapshot?.findOne({ where: { subscriptionId: sub.id }, ...opts });
  const endDate = pricingSnapshot
    ? _calcEndDate(startDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[pricingSnapshot.durationUnit], pricingSnapshot.durationValue)
    : _calcEndDate(startDate, plan.durationType, plan.durationValue);
  if (requestedStartDate && endDate < today) throw createError('The resulting period has already ended', 422, 'period_already_ended');
  return { startDate, endDate };
};

// ── POST /subscriptions ───────────────────────────────────────────────────────
const subscribe = async (userId, { planId, businessId, branchId, autoRenew, sourceChannel, pricingOptionId = null, membershipType = 'INDIVIDUAL', quoteId = null, referralInvitationId = null }) => {
  assertIndividualCheckout(membershipType);
  const { models, organizationId, gymListing, tenantDb } = await _resolveTenant(businessId);
  const { MemberSubscription, Payment, Invoice } = models;

  const plan = await planAvailability.getPlan(models, planId);
  await require('./membership-audience.service').assertAudience(models, plan, userId, { staffManaged: false });

  let branchIdToUse = branchId;
  if (!branchIdToUse || branchIdToUse === 'branch-1' || branchIdToUse.trim() === '') {
    const firstBranch = await models.Branch.findOne({ where: { status: 'ACTIVE' }, order: [['createdAt', 'ASC']] });
    if (firstBranch) {
      branchIdToUse = firstBranch.id;
    }
  }

  const branch = await models.Branch.findOne({ where: { id: branchIdToUse, status: 'ACTIVE' } });
  if (!branch) throw createError('Branch not found or inactive', 404);
  assertPlanBookableAt(plan, branch);

  let selectedOption = null;
  let boundQuote = null;
  if (pricingOptionId) {
    if (!quoteId || !['INDIVIDUAL', 'FAMILY'].includes(membershipType)) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    selectedOption = await planAvailability.getPricingOption(models, pricingOptionId);
    boundQuote = await models.MembershipPriceQuote.findOne({ where: { quoteId, userId, branchId: branch.id, membershipPlanId: plan.id, pricingOptionId, membershipType, consumedAt: null } });
    if (selectedOption.membershipPlanId !== plan.id || selectedOption.membershipType !== membershipType || !boundQuote || new Date(boundQuote.expiresAt) <= new Date()) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    const referral = boundQuote.pricingSnapshot?.referral;
    if ((referralInvitationId && referral?.invitationId !== referralInvitationId) || (referralInvitationId && !referral)) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }

  // R-83: a locked branch is not live, so the traveller gets the same answer as for any hidden gym.
  await require('./discovery.service').assertBranchBookable(branch.id);
  const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
  assertBranchNotBillingLocked(branch);

  const existing = await MemberSubscription.findOne({
    where: {
      userId,
      branchId: branchIdToUse,
      status: [SubscriptionStatus.ACTIVE, SubscriptionStatus.PENDING, SubscriptionStatus.FROZEN],
    },
  });
  if (existing) throw createError('You already have an active or pending subscription at this branch', 409);

  // GLB-01: the member's start date is today in the branch's timezone, not the server's.
  const startDate = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
  const endDate = selectedOption
    ? _calcEndDate(startDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[selectedOption.durationUnit], selectedOption.durationValue)
    : _calcEndDate(startDate, plan.durationType, plan.durationValue);
  const qrCode = null;

  const quoteReferral = boundQuote?.pricingSnapshot?.referral;
  if (boundQuote && !quoteReferral) {
    const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, { where: { quoteId: boundQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }

  let reservedReferral = null;
  if (quoteReferral?.invitationId) {
    try {
      reservedReferral = await tenantDb.sequelize.transaction(async (transaction) => {
      const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, { where: { quoteId: boundQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } }, transaction });
      if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
      const partner = await models.ReferralPartner.findByPk(quoteReferral.partnerId, { transaction, lock: transaction.LOCK.UPDATE });
      const invitation = await models.ReferralInvitation.findByPk(quoteReferral.invitationId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!partner || !invitation || invitation.status !== 'PENDING' || invitation.businessId !== branch.businessId
        || invitation.partnerId !== partner.id || new Date(invitation.expiresAt) <= new Date()) {
        throw createError('This referral invitation is unavailable.', 409, 'stale_quote');
      }
      const referredUser = await User.findByPk(userId, { attributes: ['id', 'email', 'isVerified', 'status'] });
      const referredHash = referredUser?.email ? require('./referral.service').contactHash(require('./referral.service').normalizeContact({ email: referredUser.email }).value) : null;
      if (!referredUser?.isVerified || referredUser.status !== 'ACTIVE' || invitation.invitedContactType !== 'EMAIL' || invitation.invitedContactHash !== referredHash || partner.userId === userId) {
        throw createError('This referral invitation is unavailable.', 409, 'stale_quote');
      }
      const branches = await models.Branch.findAll({ where: { businessId: branch.businessId }, attributes: ['id'], transaction });
      const membershipHistory = await MemberSubscription.findOne({ where: { userId, branchId: { [Op.in]: branches.map((row) => row.id) } }, attributes: ['id'], transaction });
      const confirmedReferral = await models.ReferralInvitation.findOne({ where: { invitedUserId: userId, businessId: branch.businessId, status: 'CONFIRMED' }, attributes: ['id'], transaction });
      const activeReferral = await models.ReferralInvitation.findOne({ where: { invitedUserId: userId, businessId: branch.businessId, status: 'RESERVED' }, attributes: ['id'], transaction });
      if (membershipHistory || confirmedReferral || activeReferral) throw createError('This referral invitation is unavailable.', 409, 'stale_quote');
      const referralService = require('./referral.service');
      await referralService.assertProgrammeAllowsPartner(models, partner, branch.id, transaction);
      const slots = await referralService.countPartnerSlots(models, partner, { timezone: branch.timezone, transaction });
      if ((slots.totalLimit != null && slots.totalUsed > slots.totalLimit) || (slots.yearlyLimit != null && slots.yearlyUsed > slots.yearlyLimit)) throw createError('This referral partner has reached the referral limit.', 409, 'referral_limit_reached');
      invitation.status = 'RESERVED'; invitation.invitedUserId = userId; invitation.reservedAt = new Date(); invitation.slotDate = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone); invitation.expiresAt = boundQuote.expiresAt;
      await invitation.save({ transaction });
      await referralService.event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: partner.id, invitationId: invitation.id, eventType: 'INVITATION_RESERVED', actorId: userId, metadata: { subscriptionId: null } }, transaction);
        return invitation;
      });
    } catch (err) {
      if (err.name === 'SequelizeUniqueConstraintError') throw createError('This referral invitation is unavailable.', 409, 'referral_invitation_unavailable');
      throw err;
    }
    await require('./referral.service').notifyPartnerJoined(models, reservedReferral.partnerId, reservedReferral.id);
  }

  // Subscription starts PENDING — becomes ACTIVE only after payment is verified
  const subscription = await tenantDb.sequelize.transaction(async (transaction) => {
    await require('./user-gender.service').snapshotTenantGender(tenantDb, userId, transaction);
    return MemberSubscription.create({
    userId,
    branchId: branchIdToUse,
    membershipPlanId: planId,
    pricingOptionId: selectedOption?.id || null,
    membershipType: selectedOption ? membershipType : null,
    startDate,
    endDate,
    status: SubscriptionStatus.PENDING,
    autoRenew: autoRenew ?? false,
    qrCode,
    subscribedAt: new Date(),
    remainingVisits: plan.visitLimit ?? null,
    sourceChannel: sourceChannel ?? 'ONLINE',
    createdBy: userId,
    createdByRole: 'MEMBER',
      newMemberRequest: !(await require('./membership-eligibility.service').hasActivatedSubscription({ models }, userId, branchIdToUse)),
    }, { transaction });
  });

  // Write cross-tenant index (PENDING until payment verified)
  await UserGymMembership.create({
    userId,
    organizationId,
    businessId: gymListing.id,
    branchId: branchIdToUse,
    subscriptionId: subscription.id,
    businessName: gymListing.name,
    planName: plan.name,
    startDate,
    endDate,
    status: SubscriptionStatus.PENDING,
  });

  // Create pending payment + issued invoice
  const legacyPrice = boundQuote ? null : await priceFirstPayment(models, plan, userId, branchIdToUse);
  const subtotalMinor = boundQuote ? toMinorUnits(boundQuote.pricingSnapshot.subtotal) : legacyPrice.subtotalMinor;
  const totalAmount = boundQuote ? fromMinorUnits(toMinorUnits(boundQuote.amount)) : fromMinorUnits(legacyPrice.totalAmountMinor);

  const ledgerService = require('./ledger.service');
  const businessDate = await ledgerService.stampBusinessDate({ models }, branchIdToUse);

  const payment = await Payment.create({
    userId,
    paymentFor: 'MEMBERSHIP',
    referenceEntityId: subscription.id,
    branchId: branchIdToUse,
    method: 'BANK_TRANSFER',
    amount: totalAmount,
    currency: branch.currency || 'PKR',
    status: PaymentStatus.PENDING,
    businessDate,
    periodStartDate: startDate,
    periodEndDate: endDate,
    expiresAt: require('./payment.service').memberPaymentExpiresAt(),
  });
  if (reservedReferral) {
    await reservedReferral.update({ subscriptionId: subscription.id, paymentId: payment.id, expiresAt: payment.expiresAt || boundQuote.expiresAt });
  }

  const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const invoiceNo = await getNextInvoiceNumber(models.Invoice.sequelize, branchIdToUse);
  const invoice = await Invoice.create({
    userId,
    invoiceNo,
    invoiceType: 'MEMBERSHIP',
    referenceEntityId: subscription.id,
    branchId: branchIdToUse,
    subtotal: fromMinorUnits(subtotalMinor),
    discountAmount: boundQuote ? fromMinorUnits(toMinorUnits(boundQuote.pricingSnapshot.discountTotal || 0)) : '0.00',
    taxAmount: boundQuote && boundQuote.pricingSnapshot.taxLine ? boundQuote.pricingSnapshot.taxLine.amount : '0.00',
    totalAmount,
    dueDate,
    status: InvoiceStatus.ISSUED,
  });

  if (boundQuote) {
    for (const line of boundQuote.lines || []) await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: boundQuote.currency, snapshot: line });
    await models.MembershipPricingSnapshot.create({ subscriptionId: subscription.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: boundQuote.quoteId, pricingOptionId: selectedOption.id, membershipType, durationUnit: selectedOption.durationUnit, durationValue: selectedOption.durationValue, audience: plan.audience || 'EVERYONE', unitAmount: selectedOption.price, effectiveMonthly: boundQuote.pricingSnapshot.effectiveMonthly, joiningFeeIncluded: Boolean(boundQuote.pricingSnapshot.joiningFeeIncluded), lines: boundQuote.lines, currency: boundQuote.currency });
  }

  // Create unified in-app notifications
  try {
    const notificationsService = require('./notifications.service');
    const travelerUser = await User.findByPk(userId);
    const travelerName = travelerUser ? travelerUser.fullName : 'Traveler';

    // 1. Recipient: Traveler
    await notificationsService.createNotification({
      userId,
      role: 'traveler',
      type: 'subscription_pending',
      title: 'Subscription Pending',
      message: 'Subscription submitted — awaiting verification. We\'ll notify you once it\'s confirmed.',
      deepLink: '/traveler/subscriptions',
      metadataJson: { subscriptionId: subscription.id, ...(boundQuote ? { pricingOptionId: selectedOption.id, membershipType, durationLabel: boundQuote.pricingSnapshot.durationLabel, joiningFeeIncluded: Boolean(boundQuote.pricingSnapshot.joiningFeeIncluded) } : {}) },
    });

    // 2. Recipient: Host
    const { Tenant } = require('../models/platform');
    const tenant = await Tenant.findByPk(organizationId);
    if (tenant && tenant.ownerUserId) {
      await notificationsService.createNotification({
        userId: tenant.ownerUserId,
        role: 'host',
        type: 'subscription_pending',
        title: 'New Subscription Request',
        message: `New subscription request from ${travelerName} for ${plan.name} at ${gymListing.name}.`,
        deepLink: `/host/operations?tab=subscriptions&filter=PENDING&subscriptionId=${subscription.id}`,
        metadataJson: {
          subscriptionId: subscription.id,
          branchId: branchIdToUse,
          userId,
          customerId: userId,
          customerName: travelerName,
          planName: plan.name,
          ...(boundQuote ? { pricingOptionId: selectedOption.id, membershipType, durationLabel: boundQuote.pricingSnapshot.durationLabel, joiningFeeIncluded: Boolean(boundQuote.pricingSnapshot.joiningFeeIncluded) } : {}),
        },
      });
    }
  } catch (notifErr) {
    console.warn('[Notification Error] Failed to create subscription pending notifications:', notifErr.message);
  }


  return { subscription, qrCode, payment, invoice };
};

// ── GET /me/subscriptions ─────────────────────────────────────────────────────
const listMySubscriptions = async (userId, { status, page, limit, offset }) => {
  const where = { userId };
  if (status) where.status = status;

  const { count, rows } = await UserGymMembership.findAndCountAll({
    where,
    order: [['createdAt', 'DESC']],
    limit,
    offset,
  });

  const enriched = await Promise.all(rows.map(async (row) => {
    try {
      const tenant = await Tenant.findByPk(row.organizationId, { attributes: ['id', 'connectionStringEncrypted'] });
      if (!tenant?.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') return row;
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const sub = await tenantDb.models.MemberSubscription.findByPk(row.subscriptionId || row.id);
      if (!sub) return row;
      const lifecycle = await require('./membership-lifecycle.service').describe(tenantDb, sub);
      for (const [key, value] of Object.entries(lifecycle)) row.setDataValue(key, value);
      return row;
    } catch (err) { console.warn(`[Subscription] lifecycle enrichment skipped: ${err.message}`); return row; }
  }));
  return { memberships: enriched, pagination: buildPagination(count, page, limit) };
};

// ── POST /subscriptions/:id/freeze ────────────────────────────────────────────
const freeze = async (userId, subscriptionId, optsOrFrom, maybeTo, requestContext = {}) => {
  const freezeFrom = typeof optsOrFrom === 'object' && optsOrFrom !== null ? optsOrFrom.freezeFrom : optsOrFrom;
  const freezeTo = typeof optsOrFrom === 'object' && optsOrFrom !== null ? optsOrFrom.freezeTo : maybeTo;
  const startDate = typeof optsOrFrom === 'object' && optsOrFrom !== null ? (optsOrFrom.startDate || freezeFrom) : freezeFrom;

  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const sub = await models.MemberSubscription.findByPk(resolvedSubscriptionId);
  if (!sub) throw createError('Subscription not found in tenant database', 404, 'subscription_not_found');
  return require('./membership-lifecycle.service').requestFreeze({ models }, sub, {
    freezeFrom, freezeTo, startDate,
    days: optsOrFrom && typeof optsOrFrom === 'object' && optsOrFrom.days,
    reason: optsOrFrom && typeof optsOrFrom === 'object' ? optsOrFrom.reason : null,
  }, { ...requestContext, tenantDb: { models }, index, idempotencyKey: requestContext.idempotencyKey });
};

/**
 * The freeze rule (FLOW-06, spec §12.3): only an ACTIVE subscription, only on a plan that allows
 * freezing, at most the plan's freezeLimitDays. Returns the frozen days. Shared by the member route
 * and the staff command `subscriptions.pause` (NEW-250), so there is one rule.
 */
const assertFreezable = async (models, sub, freezeFrom, freezeTo, transaction = null) => {
  if (sub.status !== SubscriptionStatus.ACTIVE) {
    throw createError(`Cannot freeze a subscription with status: ${sub.status}`, 409);
  }
  const plan = await models.MembershipPlan.findByPk(sub.membershipPlanId, { transaction });
  if (plan && plan.freezeLimitDays === 0) {
    throw createError('This plan does not allow freezing', 400);
  }
  const startEpoch = new Date(freezeFrom).getTime();
  const endEpoch = new Date(freezeTo).getTime();
  const freezeDays = Math.max(1, Math.round((endEpoch - startEpoch) / 86400000));
  if (plan && freezeDays > plan.freezeLimitDays) {
    throw createError(`Freeze duration exceeds the plan limit of ${plan.freezeLimitDays} days`, 400);
  }
  return freezeDays;
};

/** The cancel rule: anything not already CANCELLED or EXPIRED, at once. Shared like assertFreezable. */
const assertCancellable = (sub) => {
  if ([SubscriptionStatus.CANCELLED, SubscriptionStatus.EXPIRED].includes(sub.status)) {
    throw createError(`Subscription is already ${sub.status.toLowerCase()}`, 409);
  }
};

/** Platform index (UserGymMembership) follows the tenant row: the given index row, else by subscriptionId. */
const _syncIndex = async (subscriptionId, fields, index = null) => {
  if (index) return index.update(fields);
  return UserGymMembership.update(fields, { where: { subscriptionId } });
};

/**
 * Freeze one tenant row under a row lock, so two identical requests cannot both pass the ACTIVE
 * check and extend the end date twice. The device sync runs from the model hook after commit.
 */
const _freezeRow = async (models, subscriptionId, freezeFrom, freezeTo, { index = null, notFound = 'Subscription not found' } = {}) => {
  const { MemberSubscription } = models;
  const sub = await MemberSubscription.sequelize.transaction(async (transaction) => {
    const row = await MemberSubscription.findByPk(subscriptionId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw createError(notFound, 404);
    const freezeDays = await assertFreezable(models, row, freezeFrom, freezeTo, transaction);

    // Extend endDate by the frozen days (spec §12.3, FLOW-06)
    const curEndDate = new Date(row.endDate);
    curEndDate.setDate(curEndDate.getDate() + freezeDays);
    const extendedEndDate = curEndDate.toISOString().split('T')[0];

    await row.update({ status: SubscriptionStatus.FROZEN, freezeFrom, freezeTo, endDate: extendedEndDate }, { transaction });
    return row;
  });

  await _syncIndex(sub.id, { status: SubscriptionStatus.FROZEN, endDate: sub.endDate }, index);
  return sub.reload();
};

/**
 * Cancel one tenant row under a row lock (see _freezeRow). `withinTransaction(transaction, row)` runs
 * after the cancel in the same transaction (NEW-253: the refund); if it throws, nothing is cancelled.
 */
const _cancelRow = async (models, subscriptionId, {
  index = null,
  notFound = 'Subscription not found',
  withinTransaction = null,
  voidReason = null,
  deferPaymentVoid = false,
} = {}) => {
  const { MemberSubscription, Payment, Invoice } = models;
  const sub = await MemberSubscription.sequelize.transaction(async (transaction) => {
    const row = await MemberSubscription.findByPk(subscriptionId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!row) throw createError(notFound, 404);
    assertCancellable(row);
    const payment = Payment && await Payment.findOne({
      where: { referenceEntityId: subscriptionId, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['PENDING', 'STAFF_COLLECTED', 'COMPLETED'] } },
      order: [['createdAt', 'DESC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    await row.update({ status: SubscriptionStatus.CANCELLED, cancelledAt: new Date() }, { transaction });
    if (withinTransaction) await withinTransaction(transaction, row);
    // Cancellation only voids money that was never collected. Collected or
    // completed money remains a ledger fact; refunds use their existing flow.
    if (payment && payment.status === 'PENDING' && !deferPaymentVoid && !withinTransaction) {
      await payment.reload({ transaction });
      if (payment.status === 'PENDING') {
        await payment.update({
          status: 'CANCELLED',
          notes: `${payment.notes ? `${payment.notes}\n` : ''}Voided on membership cancellation: ${String(voidReason || 'Uncollected payment voided').trim()}`,
        }, { transaction });
      }
      if (Invoice) {
        await Invoice.update({ status: InvoiceStatus.CANCELLED }, { where: { referenceEntityId: subscriptionId, status: InvoiceStatus.ISSUED }, transaction });
      }
      try {
        await require('./audit.service').record(
          { tenantDb: { models }, userId: null, roleKey: 'SYSTEM', branchId: row.branchId },
          { action: 'payments.cancelled_on_subscription_cancel', targetType: 'Payment', targetId: payment.id, after: { status: 'CANCELLED', reason: String(voidReason || 'Uncollected payment voided').trim() } }
        );
      } catch (_) { /* cancellation remains authoritative if audit storage is unavailable */ }
    }
    return row;
  });

  await _syncIndex(sub.id, { status: SubscriptionStatus.CANCELLED }, index);
  await models.MembershipReminder?.update({ status: 'CANCELLED' }, { where: { subscriptionId: sub.id } });
  return sub.reload();
};

// NEW-429: transaction participant for the member cancel-and-refund operation.
// Caller has already locked the subscription row and will insert RefundRequest
// in the same transaction; collected money is preserved for the refund ledger flow.
const cancelForRefund = async (tenantDb, subscriptionId, transaction) => {
  const { MemberSubscription, Payment, Invoice } = tenantDb.models;
  const sub = await MemberSubscription.findByPk(subscriptionId, { transaction, lock: transaction.LOCK.UPDATE });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if ([SubscriptionStatus.CANCELLED, SubscriptionStatus.EXPIRED].includes(sub.status)) throw createError('This membership cannot be cancelled for refund', 409, 'refund_membership_not_cancellable');
  await sub.update({ status: SubscriptionStatus.CANCELLED, cancelledAt: new Date() }, { transaction });
  const pending = await Payment.findAll({ where: { referenceEntityId: subscriptionId, paymentFor: 'MEMBERSHIP', status: 'PENDING' }, transaction, lock: transaction.LOCK.UPDATE });
  for (const payment of pending) await payment.update({ status: 'CANCELLED', notes: `${payment.notes || ''}\nCancelled with member refund request` }, { transaction });
  if (Invoice) await Invoice.update({ status: InvoiceStatus.CANCELLED }, { where: { referenceEntityId: subscriptionId, status: InvoiceStatus.ISSUED }, transaction });
  if (tenantDb.models.MembershipFreeze) await tenantDb.models.MembershipFreeze.update({ status: 'WITHDRAWN', pendingSubscriptionId: null }, { where: { subscriptionId, status: 'PENDING' }, transaction });
  if (tenantDb.models.MembershipReminder) await tenantDb.models.MembershipReminder.update({ status: 'CANCELLED' }, { where: { subscriptionId }, transaction });
  return sub;
};

/**
 * NEW-250: staff freeze / cancel, from the caller's own tenant database (tenantContext), never
 * through the platform index the member routes use (NEW-08: those only find the caller's own
 * subscriptions). Run by the approval commands `subscriptions.pause` / `subscriptions.cancel`.
 */
const staffFreeze = (tenantDb, subscriptionId, input, actor = {}) =>
  require('./membership-lifecycle.service').staffFreeze(tenantDb, subscriptionId, input, actor);

const staffCancel = (tenantDb, subscriptionId, { withinTransaction = null, voidReason = null, deferPaymentVoid = false } = {}) =>
  _cancelRow(tenantDb.models, subscriptionId, {
    withinTransaction,
    voidReason,
    deferPaymentVoid,
  });

// ── POST /subscriptions/:id/unfreeze ──────────────────────────────────────────
const unfreeze = async (userId, subscriptionId) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { MemberSubscription, Branch } = models;

  const sub = await MemberSubscription.findOne({ where: { id: resolvedSubscriptionId } });
  if (!sub) throw createError('Subscription not found in tenant database', 404, 'subscription_not_found');
  if (sub.status !== SubscriptionStatus.FROZEN) {
    throw createError(`Cannot unfreeze a subscription with status: ${sub.status}`, 409);
  }

  let branchTimezone = 'Asia/Karachi';
  if (sub.branchId) {
    const branch = await Branch.findByPk(sub.branchId);
    if (branch && branch.timezone) branchTimezone = branch.timezone;
  }

  const { computeBusinessDate } = require('./ledger.service');
  const todayInTz = computeBusinessDate(new Date(), branchTimezone);
  const nextStatus = sub.endDate < todayInTz ? SubscriptionStatus.EXPIRED : SubscriptionStatus.ACTIVE;

  await sub.update({
    status: nextStatus,
  });

  await index.update({
    status: nextStatus,
    endDate: sub.endDate,
  });

  return sub.reload();
};

// ── POST /subscriptions/:id/cancel ────────────────────────────────────────────
const cancel = async (userId, subscriptionId) => {
  const { models, index, resolvedSubscriptionId, tenantDb, organizationId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const currentSub = await models.MemberSubscription.findByPk(resolvedSubscriptionId);
  if (!currentSub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (currentSub.status !== SubscriptionStatus.PENDING) throw createError('Cancellation is no longer available. Ask for a refund if you are eligible, or contact the gym.', 403, 'member_cancel_not_allowed');
  const settled = await models.Payment.findOne({ where: { referenceEntityId: currentSub.id, paymentFor: 'MEMBERSHIP', status: { [Op.in]: [PaymentStatus.STAFF_COLLECTED, PaymentStatus.COMPLETED] } } });
  if (settled) throw createError('Cancellation is no longer available. Ask for a refund if you are eligible, or contact the gym.', 403, 'member_cancel_not_allowed');
  const sub = await _cancelRow(models, resolvedSubscriptionId, { index, notFound: 'Subscription not found in tenant database' });
  await models.MembershipFreeze?.update({ status: 'WITHDRAWN', pendingSubscriptionId: null }, { where: { subscriptionId: sub.id, status: 'PENDING' } });
  await models.MembershipReminder?.update({ status: 'CANCELLED' }, { where: { subscriptionId: sub.id } });
  // NEW-336: the host side is told only about a member's own cancel (staffCancel sends nothing). Never throws.
  await require('./member-cancel-notice.service').notifyHostOfMemberCancel({ tenantDb, organizationId, subscription: sub, businessId: index.businessId });
  return sub;
};

/**
 * Extend a subscription by one period of `plan` and make it ACTIVE (FLOW-06
 * dates: from customStartDate, else max(today, endDate) in the branch
 * timezone). Runs only once the renewal is paid for — from verifyPayment, or
 * from the host-approved staff renewal. A cancelled subscription is left alone.
 */
const applyRenewal = async (models, subscriptionId, planId, customStartDate = null, transaction = null, startDateReason = null, durationOverride = null) => {
  const { MemberSubscription } = models;
  const dbOptions = transaction ? { transaction } : {};
  const sub = await MemberSubscription.findByPk(subscriptionId, dbOptions);
  if (!sub || sub.status === SubscriptionStatus.CANCELLED) return null;
  const plan = planAvailability.assertPlanAvailable(await models.MembershipPlan.findByPk(planId, dbOptions));

  // Extend from customStartDate or max(now, sub.endDate) in the branch timezone (FLOW-06)
  let branchTimezone = 'Asia/Karachi';
  if (sub.branchId) {
    const branch = await models.Branch.findByPk(sub.branchId, dbOptions);
    if (branch && branch.timezone) {
      branchTimezone = branch.timezone;
    }
  }

  const { computeBusinessDate } = require('./ledger.service');
  const todayInBranchTz = computeBusinessDate(new Date(), branchTimezone);

  if (customStartDate) await validateRenewalStartDate(models, sub, customStartDate, startDateReason, transaction);

  let defaultBaseDate = todayInBranchTz;
  if (sub.endDate && sub.endDate > todayInBranchTz) {
    defaultBaseDate = sub.endDate;
  }

  const baseDate = customStartDate || defaultBaseDate;
  const newEndDate = durationOverride
    ? _calcEndDate(baseDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[durationOverride.durationUnit], durationOverride.durationValue)
    : _calcEndDate(baseDate, plan.durationType, plan.durationValue);
  const newQr = _generateQrToken();

  await sub.update({
    membershipPlanId: plan.id,
    ...(durationOverride?.pricingOptionId ? { pricingOptionId: durationOverride.pricingOptionId, membershipType: durationOverride.membershipType } : {}),
    status: SubscriptionStatus.ACTIVE,
    startDate: baseDate,
    endDate: newEndDate,
    qrCode: newQr,
    remainingVisits: plan.visitLimit ?? null,
    freezeFrom: null,
    freezeTo: null,
    cancelledAt: null,
  }, dbOptions);
  const index = await UserGymMembership.findOne({ where: { subscriptionId: sub.id } });
  if (index) {
    const syncIndex = () => index.update({
      status: SubscriptionStatus.ACTIVE,
      startDate: baseDate,
      endDate: newEndDate,
      planName: plan.name,
    }).catch((err) => console.warn('[Subscription] Failed to sync platform membership after renewal:', err.message));
    if (transaction) transaction.afterCommit(syncIndex);
    else await syncIndex();
  }

  // Direct notifications (in-app, push, email) never hold the payment
  // transaction or delay its HTTP response.
  const sendRenewalNotifications = async () => { try {
    const user = await User.findByPk(sub.userId, { attributes: ['id', 'email', 'fullName'] });
    if (user) {
      const businessName = (index && index.businessName) || 'your gym';
      // 1. In-app notification, WebSocket broadcast, and FCM push
      await notificationsService.createNotification({
        userId: user.id,
        role: 'traveler',
        type: 'subscription',
        title: 'Subscription Renewed',
        message: `Your ${plan.name} at ${businessName} has been renewed until ${newEndDate}.`,
        deepLink: '/traveler/subscriptions',
        metadataJson: {
          event: 'subscription_renewed',
          subscriptionId: sub.id,
          planName: plan.name,
          businessName,
          endDate: newEndDate,
        },
      }).catch((notifErr) => {
        console.warn('[Notification Error] Failed to create SUBSCRIPTION_RENEWED notification:', notifErr.message);
      });

      // 2. Direct email delivery via SMTP
      await emailService.sendSubscriptionRenewedEmail(
        user.email,
        user.fullName,
        businessName,
        plan.name,
        newEndDate
      ).catch((mailErr) => {
        console.warn('[Email Error] Failed to send SUBSCRIPTION_RENEWED email:', mailErr.message);
      });
    }
  } catch (err) {
    console.warn('[Notification] Failed to dispatch SUBSCRIPTION_RENEWED notification:', err.message);
  } };
  if (transaction) transaction.afterCommit(() => sendRenewalNotifications());
  else await sendRenewalNotifications();

  return { subscription: await sub.reload(), qrCode: newQr };
};

/** A membership that never had its first payment cannot be renewed, by the member or by staff. */
const assertNotAwaitingFirstPayment = (subscription) => {
  if (subscription.status === SubscriptionStatus.PENDING) {
    throw createError('This membership is still waiting for its first payment', 409);
  }
};

const _memberSubscriptionContext = async (userId, subscriptionId) => {
  const resolved = await _resolveBySubscriptionId(subscriptionId, userId);
  const sub = await resolved.models.MemberSubscription.findByPk(resolved.resolvedSubscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (sub.branchId) {
    const branch = await resolved.models.Branch.findByPk(sub.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }
  return { ...resolved, sub };
};

const _staffSubscriptionContext = async ({ tenantDb, branchId }, subscriptionId) => {
  const sub = await tenantDb.models.MemberSubscription.findByPk(subscriptionId);
  if (!sub || (branchId && sub.branchId !== branchId)) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (sub.branchId) {
    const branch = await tenantDb.models.Branch.findByPk(sub.branchId);
    if (branch) require('./branch-billing-lock.service').assertBranchNotBillingLocked(branch);
  }
  return { models: tenantDb.models, tenantDb, sub, resolvedSubscriptionId: sub.id, index: null };
};
const _quoteSubscriptionContext = (userId, subscriptionId, staffContext) => staffContext
  ? _staffSubscriptionContext(staffContext, subscriptionId)
  : _memberSubscriptionContext(userId, subscriptionId);

// Renewal and scheduled change quotes are computed from the tenant's current plan rows.
// Any client-sent price remains informational and is never read by mutation paths.
const quoteRenewal = async (userId, subscriptionId, targetPlanId = null, pricingOptionId = null, membershipType = null, staffContext = null) => {
  const { models, sub } = await _quoteSubscriptionContext(userId, subscriptionId, staffContext);
  assertLifecycleActionAllowed('renew', sub);
  assertNotAwaitingFirstPayment(sub);
  const plan = await planAvailability.getPlan(models, targetPlanId || sub.membershipPlanId);
  await require('./membership-audience.service').assertAudience(models, plan, sub.userId, { staffManaged: Boolean(staffContext), gymGender: sub.gymGender, allowSamePlanRenewal: true, currentPlanId: sub.membershipPlanId });
  let selectedOption = null;
  // NEW-432: when no option is sent, preserve the current option; legacy rows
  // without one fall back to the plan's active default option.
  const optionId = pricingOptionId || sub.pricingOptionId || null;
  const selectedMembershipType = membershipType || sub.membershipType || 'INDIVIDUAL';
  let period = await paymentPeriodFor(models, sub, plan.id);
  let amountMinor = toMinorUnits(plan.price);
  let quoteFields = {};
  if (optionId) {
    selectedOption = await planAvailability.getPricingOption(models, optionId);
    if (selectedOption.membershipPlanId !== plan.id || selectedOption.membershipType !== selectedMembershipType) throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
  } else {
    selectedOption = await models.MembershipPricingOption.findOne({ where: { membershipPlanId: plan.id, membershipType: selectedMembershipType, status: 'ACTIVE' }, order: [['createdAt', 'ASC']] });
  }
  if (selectedOption) {
    amountMinor = toMinorUnits(selectedOption.price);
    const branch = sub.branchId ? await models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone', 'currency'] }) : null;
    const startDate = period.startDate;
    period = { startDate, endDate: _calcEndDate(startDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[selectedOption.durationUnit], selectedOption.durationValue) };
    const calculated = require('./membership-pricing.service').calculateQuote({ option: { ...selectedOption.get({ plain: true }), currency: branch?.currency || 'PKR' } });
    const quoteId = require('crypto').randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await models.MembershipPriceQuote.create({ quoteId, userId: sub.userId, memberId: sub.userId, branchId: sub.branchId, membershipPlanId: plan.id, pricingOptionId: selectedOption.id, membershipType: selectedMembershipType, currency: branch?.currency || 'PKR', amount: calculated.total, lines: calculated.lines, pricingSnapshot: { ...calculated, audience: plan.audience || 'EVERYONE', operation: 'RENEW', option: selectedOption.get({ plain: true }), period }, expiresAt });
    quoteFields = { quoteId, expiresAt, pricingOptionId: selectedOption.id, membershipType: selectedMembershipType, durationLabel: calculated.durationLabel, effectiveMonthly: calculated.effectiveMonthly, lines: calculated.lines, taxLine: null, subtotal: calculated.subtotal, discountTotal: calculated.discountTotal, total: calculated.total };
  }
  return {
    ...quoteFields,
    subscriptionId: sub.id,
    operation: 'RENEW',
    plan: { id: plan.id, name: plan.name, durationType: plan.durationType, durationValue: plan.durationValue },
    amount: toMajorUnitsNumber(amountMinor),
    subtotal: quoteFields.subtotal ?? toMajorUnitsNumber(amountMinor),
    discountTotal: quoteFields.discountTotal ?? 0,
    total: quoteFields.total ?? toMajorUnitsNumber(amountMinor),
    currency: await require('./ledger.service').branchCurrency({ models }, sub.branchId),
    period,
  };
};

const quotePlanChange = async (userId, subscriptionId, newPlanId = null, pricingOptionId = null, membershipType = 'INDIVIDUAL', staffContext = null) => {
  const { models, sub } = await _quoteSubscriptionContext(userId, subscriptionId, staffContext);
  assertLifecycleActionAllowed('changePlan', sub);
  const option = pricingOptionId ? await planAvailability.getPricingOption(models, pricingOptionId) : null;
  const plan = await planAvailability.getPlan(models, newPlanId || option?.membershipPlanId);
  await require('./membership-audience.service').assertAudience(models, plan, sub.userId, { staffManaged: Boolean(staffContext), gymGender: sub.gymGender });
  if (pricingOptionId && (option.membershipPlanId !== plan.id || option.membershipType !== membershipType)) throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
  const amountMinor = toMinorUnits(option ? option.price : plan.price);
  const period = await paymentPeriodFor(models, sub, plan.id);
  let quoteFields = {};
  if (option) {
    const branch = sub.branchId ? await models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone', 'currency'] }) : null;
    const selectedPeriod = { startDate: period.startDate, endDate: _calcEndDate(period.startDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[option.durationUnit], option.durationValue) };
    const calculated = require('./membership-pricing.service').calculateQuote({ option: { ...option.get({ plain: true }), currency: branch?.currency || 'PKR' } });
    const quoteId = require('crypto').randomUUID(); const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await models.MembershipPriceQuote.create({ quoteId, userId: sub.userId, memberId: sub.userId, branchId: sub.branchId, membershipPlanId: plan.id, pricingOptionId: option.id, membershipType, currency: branch?.currency || 'PKR', amount: calculated.total, lines: calculated.lines, pricingSnapshot: { ...calculated, audience: plan.audience || 'EVERYONE', operation: 'CHANGE_PLAN', option: option.get({ plain: true }), period: selectedPeriod }, expiresAt });
    quoteFields = { quoteId, expiresAt, pricingOptionId: option.id, membershipType, durationLabel: calculated.durationLabel, effectiveMonthly: calculated.effectiveMonthly, lines: calculated.lines, taxLine: null, period: selectedPeriod, subtotal: calculated.subtotal, discountTotal: calculated.discountTotal, total: calculated.total };
  }
  return {
    ...quoteFields,
    subscriptionId: sub.id,
    operation: 'CHANGE_PLAN',
    plan: { id: plan.id, name: plan.name, durationType: plan.durationType, durationValue: plan.durationValue },
    amount: toMajorUnitsNumber(amountMinor),
    subtotal: quoteFields.subtotal ?? toMajorUnitsNumber(amountMinor),
    discountTotal: quoteFields.discountTotal ?? 0,
    total: quoteFields.total ?? toMajorUnitsNumber(amountMinor),
    currency: await require('./ledger.service').branchCurrency({ models }, sub.branchId),
    effectiveDate: sub.endDate,
    period,
  };
};

// ── POST /subscriptions/:id/renew ─────────────────────────────────────────────
// Member path (NEW-40): records a PENDING renewal payment at the server price;
// the extension applies only when that payment is verified. `approvedByHost`
// is the host approving a staff renewal request, which applies at once.
const renew = async (userId, subscriptionId, targetPlanId = null, customStartDate = null, { approvedByHost = false, staffManaged = false, reason = null, pricingOptionId = null, membershipType = 'INDIVIDUAL', quoteId = null } = {}) => {
  const { models, resolvedSubscriptionId, sub: resolvedSub } = await _memberSubscriptionContext(userId, subscriptionId);
  const { MemberSubscription, Payment, Invoice } = models;

  const sub = await MemberSubscription.findOne({ where: { id: resolvedSubscriptionId } }) || resolvedSub;
  if (!sub) throw createError('Subscription not found in tenant database', 404, 'subscription_not_found');
  assertLifecycleActionAllowed('renew', sub);

  if (sub.branchId) {
    const branch = await models.Branch.findByPk(sub.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const effectivePlanId = targetPlanId || sub.membershipPlanId;
  const plan = await planAvailability.getPlan(models, effectivePlanId);
  // Older renewal callers omit pricingOptionId. If this is a same-plan
  // renewal, still refuse a stored option that has since been disabled.
  if (!pricingOptionId && !targetPlanId && sub.pricingOptionId) {
    const currentOption = await planAvailability.getPricingOption(models, sub.pricingOptionId);
    if (currentOption.membershipPlanId !== plan.id) throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
  }
  await require('./membership-audience.service').assertAudience(models, plan, sub.userId, { staffManaged: Boolean(approvedByHost || staffManaged), gymGender: sub.gymGender, allowSamePlanRenewal: true, currentPlanId: sub.membershipPlanId });
  let renewalQuote = null;
  let renewalOption = null;
  if (pricingOptionId) {
    renewalOption = await planAvailability.getPricingOption(models, pricingOptionId);
    renewalQuote = quoteId && await models.MembershipPriceQuote.findOne({ where: { quoteId, userId: sub.userId, branchId: sub.branchId, membershipPlanId: plan.id, pricingOptionId, membershipType, consumedAt: null } });
    if (renewalOption.membershipPlanId !== plan.id || renewalOption.membershipType !== membershipType || !renewalQuote || new Date(renewalQuote.expiresAt) <= new Date() || renewalQuote.pricingSnapshot?.operation !== 'RENEW') throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }

  // NEW-369: before the host path too, or a renewal would activate a membership nobody has paid for.
  assertNotAwaitingFirstPayment(sub);

  if (approvedByHost) {
    if (customStartDate) await validateRenewalStartDate(models, sub, customStartDate, reason);
    const durationOverride = renewalOption ? {
      durationUnit: renewalOption.durationUnit,
      durationValue: renewalOption.durationValue,
      pricingOptionId: renewalOption.id,
      membershipType,
    } : null;
    if (renewalQuote) {
      return MemberSubscription.sequelize.transaction(async (transaction) => {
        const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, {
          where: { quoteId: renewalQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } },
          transaction,
        });
        if (claimed !== 1) throw createError('This quote expired or no longer matches the current renewal. Request a new quote.', 409, 'stale_quote');
        return applyRenewal(models, sub.id, plan.id, customStartDate, transaction, reason, durationOverride);
      });
    }
    return applyRenewal(models, sub.id, plan.id, customStartDate, null, reason, durationOverride);
  }

  const openPayment = await Payment.findOne({ where: { referenceEntityId: sub.id, status: LIVE_PAYMENT_STATUSES } });
  if (openPayment) throw createError('This membership already has a payment awaiting verification', 409);

  // One period of the plan, integer minor units (PAY-02). The period is fixed
  // at request time so duplicate-payment protection uses the same identity
  // that verification will later apply.
  const amount = renewalQuote ? fromMinorUnits(toMinorUnits(renewalQuote.amount)) : fromMinorUnits(toMinorUnits(plan.price));
  const businessDate = await require('./ledger.service').stampBusinessDate({ models }, sub.branchId);
  // The member self-renew endpoint historically ignored startDate. Keep that
  // compatibility contract; only staff/host approval paths consume it.
  const paymentPeriod = renewalQuote?.pricingSnapshot?.period || await paymentPeriodFor(models, sub, plan.id);
  if (renewalQuote) {
    const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, { where: { quoteId: renewalQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }
  const payment = await Payment.create({
    userId: sub.userId,
    paymentFor: 'MEMBERSHIP',
    referenceEntityId: sub.id,
    branchId: sub.branchId,
    method: 'BANK_TRANSFER',
    amount,
    currency: await require('./ledger.service').branchCurrency({ models }, sub.branchId),
    status: PaymentStatus.PENDING,
    notes: `Renewal: ${plan.name}`,
    businessDate,
    periodStartDate: paymentPeriod.startDate,
    periodEndDate: paymentPeriod.endDate,
    pendingChangeJson: JSON.stringify({ type: 'RENEW', planId: plan.id, ...(renewalOption ? { pricingOptionId: renewalOption.id, membershipType, durationUnit: renewalOption.durationUnit, durationValue: renewalOption.durationValue } : {}) }),
    expiresAt: require('./payment.service').memberPaymentExpiresAt(),
  });

  const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const invoiceNo = await getNextInvoiceNumber(models.Invoice.sequelize, sub.branchId);
  const invoice = await Invoice.create({
    userId: sub.userId,
    invoiceNo,
    invoiceType: 'MEMBERSHIP',
    referenceEntityId: sub.id,
    branchId: sub.branchId,
    subtotal: amount,
    discountAmount: '0.00',
    taxAmount: '0.00',
    totalAmount: amount,
    dueDate,
    status: InvoiceStatus.ISSUED,
  });

  if (renewalQuote) {
    for (const line of renewalQuote.lines || []) await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: renewalQuote.currency, snapshot: line });
    await models.MembershipPricingSnapshot.create({ subscriptionId: sub.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: renewalQuote.quoteId, pricingOptionId: renewalOption.id, membershipType, durationUnit: renewalOption.durationUnit, durationValue: renewalOption.durationValue, audience: plan.audience || 'EVERYONE', unitAmount: renewalOption.price, effectiveMonthly: renewalQuote.pricingSnapshot.effectiveMonthly, joiningFeeIncluded: false, lines: renewalQuote.lines, currency: renewalQuote.currency });
  }
  return { subscription: sub, qrCode: null, payment, invoice, applied: false };
};

// ── POST /subscriptions/:id/change-plan ──────────────────────────────────────────
const changePlan = async (userId, subscriptionId, newPlanId = null, { pricingOptionId = null, membershipType = 'INDIVIDUAL', quoteId = null, staffManaged = false, collectNow = false } = {}) => {
  const { models, resolvedSubscriptionId, sub: resolvedSub } = await _memberSubscriptionContext(userId, subscriptionId);
  const { MemberSubscription } = models;

  const sub = await MemberSubscription.findOne({ where: { id: resolvedSubscriptionId } }) || resolvedSub;
  if (!sub) throw createError('Subscription not found in tenant database', 404, 'subscription_not_found');
  assertLifecycleActionAllowed('changePlan', sub);

  if (sub.branchId && models.Branch) {
    const branch = await models.Branch.findByPk(sub.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  // Find the new membership plan; a new client may identify it by selected pricing option.
  const option = pricingOptionId ? await planAvailability.getPricingOption(models, pricingOptionId) : null;
  const newPlan = await planAvailability.getPlan(models, newPlanId || option?.membershipPlanId);
  await require('./membership-audience.service').assertAudience(models, newPlan, sub.userId, { staffManaged, gymGender: staffManaged ? sub.gymGender : null });

  let consumedQuote = null;
  if (pricingOptionId) {
    consumedQuote = quoteId && await models.MembershipPriceQuote.findOne({ where: { quoteId, userId: sub.userId, branchId: sub.branchId, membershipPlanId: newPlan.id, pricingOptionId, membershipType, consumedAt: null } });
    if (option.membershipPlanId !== newPlan.id || option.membershipType !== membershipType || !consumedQuote || new Date(consumedQuote.expiresAt) <= new Date() || consumedQuote.pricingSnapshot?.operation !== 'CHANGE_PLAN') throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    if (staffManaged && collectNow && await models.Payment.findOne({ where: { referenceEntityId: sub.id, status: LIVE_PAYMENT_STATUSES } })) throw createError('This membership already has a payment awaiting verification', 409, 'pending_payment_exists');
    const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, { where: { quoteId: consumedQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }
  if (staffManaged && collectNow && consumedQuote && option) {
    const { Payment, Invoice } = models;
    const amount = fromMinorUnits(toMinorUnits(consumedQuote.amount));
    const period = consumedQuote.pricingSnapshot?.period || await paymentPeriodFor(models, sub, newPlan.id);
    const businessDate = await require('./ledger.service').stampBusinessDate({ models }, sub.branchId);
    const payment = await Payment.create({ userId: sub.userId, paymentFor: 'MEMBERSHIP', referenceEntityId: sub.id, branchId: sub.branchId, method: 'CASH', amount, currency: consumedQuote.currency, status: PaymentStatus.PENDING, notes: `Plan change to ${newPlan.name}`, businessDate, periodStartDate: period.startDate, periodEndDate: period.endDate, pendingChangeJson: JSON.stringify({ type: 'CHANGE_PLAN', planId: newPlan.id, pricingOptionId: option.id, membershipType }), expiresAt: require('./payment.service').memberPaymentExpiresAt() });
    const invoiceNo = await getNextInvoiceNumber(Invoice.sequelize, sub.branchId);
    const dueDate = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
    const invoice = await Invoice.create({ userId: sub.userId, invoiceNo, invoiceType: 'MEMBERSHIP', referenceEntityId: sub.id, branchId: sub.branchId, subtotal: amount, discountAmount: 0, taxAmount: 0, totalAmount: amount, dueDate, status: InvoiceStatus.ISSUED });
    for (const line of consumedQuote.lines || []) await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: consumedQuote.currency, snapshot: line });
    await models.MembershipPricingSnapshot.create({ subscriptionId: sub.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: consumedQuote.quoteId, pricingOptionId: option.id, membershipType, durationUnit: option.durationUnit, durationValue: option.durationValue, audience: newPlan.audience || 'EVERYONE', unitAmount: option.price, effectiveMonthly: consumedQuote.pricingSnapshot.effectiveMonthly, joiningFeeIncluded: false, lines: consumedQuote.lines, currency: consumedQuote.currency });
    return { subscription: await sub.reload(), payment, invoice, amount, applied: false };
  }
  await sub.update({ pendingPlanId: newPlan.id, pendingPricingOptionId: option?.id || null, pendingChangeEffectiveDate: sub.endDate });
  return { subscription: await sub.reload() };
};

// ── Staff: list all subscriptions in tenant DB ────────────────────────────────
const listForStaff = async (tenantDb, { status, branchId, branchIds, userId, page, limit, offset, view = null, permissions = {}, genderScopes = null, pricingOptionId = null, durationUnit = null, durationValue = null, membershipType = null, audience = null }) => {
  const { MemberSubscription, MembershipPlan, Branch, Payment } = tenantDb.models;

  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const activeBranchIds = activeBranches.map((b) => b.id);
  const empty = () => ({ subscriptions: [], pagination: buildPagination(0, page, limit), meta: { pendingNewMemberRequests: 0 } });
  if (activeBranchIds.length === 0) {
    return empty();
  }

  const where = {};
  if (view === 'regular') where.newMemberRequest = false;
  if (view === 'new_member_requests') where.newMemberRequest = true;
  if (status) where.status = status;
  if (branchId) {
    if (!activeBranchIds.includes(branchId)) {
      return empty();
    }
    where.branchId = branchId;
  } else if (Array.isArray(branchIds)) {
    const allowed = branchIds.filter((id) => activeBranchIds.includes(id));
    if (allowed.length === 0) return empty();
    where.branchId = { [Op.in]: allowed };
  } else {
    where.branchId = { [Op.in]: activeBranchIds };
  }
  if (userId) where.userId = userId;
  if (pricingOptionId) where.pricingOptionId = pricingOptionId;
  if (membershipType) where.membershipType = membershipType;
  if (audience && !['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw createError('Invalid audience', 400, 'validation_failed');
  if (durationUnit || durationValue) {
    const optionWhere = {};
    if (durationUnit && durationUnit !== 'LEGACY') optionWhere.durationUnit = durationUnit;
    if (durationValue != null) optionWhere.durationValue = Number(durationValue);
    const matching = durationUnit === 'LEGACY' ? [] : await tenantDb.models.MembershipPricingOption.findAll({ where: optionWhere, attributes: ['id'], raw: true });
    where.pricingOptionId = durationUnit === 'LEGACY' ? null : { [Op.in]: matching.map((option) => option.id) };
  }
  if (where.pricingOptionId?.[Op.in]?.length === 0) return empty();
  let audienceSnapshots = [];
  if (audience) {
    audienceSnapshots = await tenantDb.models.MembershipPricingSnapshot.findAll({ where: { subscriptionId: { [Op.ne]: null } }, attributes: ['subscriptionId', 'audience'], raw: true });
    const matchingIds = audienceSnapshots.filter((row) => (row.audience || 'EVERYONE') === audience).map((row) => row.subscriptionId);
    if (audience === 'EVERYONE' && !pricingOptionId && !durationUnit && durationValue == null && !membershipType) {
      const snapshotIds = audienceSnapshots.map((row) => row.subscriptionId);
      const legacy = await MemberSubscription.findAll({ where: { ...where, ...(snapshotIds.length ? { id: { [Op.notIn]: snapshotIds } } : {}) }, attributes: ['id'], raw: true });
      matchingIds.push(...legacy.map((row) => row.id));
    }
    if (!matchingIds.length) return empty();
    where.id = { [Op.in]: [...new Set(matchingIds)] };
  }
  const audienceBySubscription = new Map(audienceSnapshots.map((row) => [row.subscriptionId, row.audience || 'EVERYONE']));

  const { count: rawCount, rows: rawRows } = await MemberSubscription.findAndCountAll({
    where,
    include: [
      { model: MembershipPlan, as: 'plan', attributes: ['id', 'name', 'price', 'durationType', 'durationValue', 'audience'] },
      { model: MembershipPlan, as: 'pendingPlan', attributes: ['id', 'name', 'price', 'durationType', 'durationValue'] },
      { model: Branch, as: 'branch', attributes: ['id', 'branchName'], where: { status: 'ACTIVE' }, required: false },
      ...(tenantDb.models.FamilyMember ? [{
        model: tenantDb.models.FamilyMember,
        as: 'familyMemberLinks',
        attributes: ['familySubscriptionId'],
        where: { state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
        required: false,
      }] : []),
    ],
    order: [['subscribedAt', 'DESC']],
    distinct: true,
  });

  let rows = rawRows;
  let count = rawCount;
  if (genderScopes && Object.keys(genderScopes).length) {
    const scopeService = require('./member-gender-scope.service');
    const candidateUserIds = [...new Set(rawRows.map((row) => row.userId).filter(Boolean))];
    const authoritative = candidateUserIds.length ? await scopeService.findAuthoritativeSubscriptions(tenantDb, {
      where: { userId: { [Op.in]: candidateUserIds }, branchId: where.branchId },
    }) : [];
    const rawGenderRows = await scopeService.withEffectiveGymGender(tenantDb, rawRows.map((row) => row.get({ plain: true })));
    const effectiveGenderById = new Map(rawGenderRows.map((row) => [row.id, row.effectiveGymGender ?? row.gymGender]));
    const authoritativeByMember = new Map(authoritative.map((row) => [`${row.branchId}:${row.userId}`, row]));
    rows = rawRows.filter((row) => {
      const scope = genderScopes[row.branchId] || 'BOTH';
      const planAudience = audienceBySubscription.get(row.id) || (row.pricingOptionId ? row.plan?.audience : 'EVERYONE') || 'EVERYONE';
      const audienceVisible = scope === 'BOTH' || (scope === 'FEMALE_ONLY' && ['WOMEN', 'EVERYONE'].includes(planAudience)) || (scope === 'MALE_ONLY' && ['MEN', 'EVERYONE'].includes(planAudience));
      if (!audienceVisible) return false;
      const current = authoritativeByMember.get(`${row.branchId}:${row.userId}`);
      return current
        ? scopeService.allows(genderScopes[row.branchId], current.effectiveGymGender ?? current.gymGender)
        : scopeService.allows(genderScopes[row.branchId], effectiveGenderById.get(row.id));
    });
    count = rows.length;
    rows = rows.slice(offset, offset + limit);
  }

  const { enrichAuditDetails } = require('../utils/audit.utils');

  // API-08: the row enrichment and the latest-payment lookup do not depend on
  // each other (reads only), so they run together.
  const subIds = rows.map((r) => r.id);
  const userIds = [...new Set(rows.map((r) => r.userId).filter(Boolean))];
  const [enrichedSubs, payments, users] = await Promise.all([
    enrichAuditDetails(tenantDb, rows),
    subIds.length
      ? Payment.findAll({
        where: { referenceEntityId: subIds, paymentFor: 'MEMBERSHIP' },
        // API-07: clients read id / status / amount / method (and proofUrl) of
        // the embedded payment; creator / verifier detail comes from the
        // subscription detail route. No audit enrichment for it.
        attributes: ['id', 'referenceEntityId', 'status', 'method', 'amount', 'proofUrl', 'verifiedAt', 'createdAt', 'createdByRole', 'collectedBy', 'staffCollectedBy', 'collectedAt', 'rejectedReason'],
        order: [['createdAt', 'DESC']],
        include: [{ model: tenantDb.models.MembershipPricingSnapshot, as: 'membershipPricingSnapshot', required: false, attributes: ['audience'] }],
        raw: true,
        nest: true,
      })
      : [],
    userIds.length
      ? require('../models/platform').User.findAll({
        where: { id: { [Op.in]: userIds } },
        attributes: ['id', 'fullName', 'email', 'phone', 'profileImageUrl'],
        raw: true,
      })
      : [],
  ]);

  // Keep only the latest payment per subscription
  const paymentMap = {};
  payments.sort((a, b) => {
    const byCreated = new Date(b.createdAt) - new Date(a.createdAt);
    if (byCreated) return byCreated;
    return Number(b.status === 'PENDING' && b.membershipPricingSnapshot) - Number(a.status === 'PENDING' && a.membershipPricingSnapshot);
  });
  for (const p of payments) {
    if (!paymentMap[p.referenceEntityId]) {
      if (p.membershipPricingSnapshot?.audience) audienceBySubscription.set(p.referenceEntityId, p.membershipPricingSnapshot.audience);
      const paymentDto = { ...p };
      delete paymentDto.membershipPricingSnapshot;
      paymentMap[p.referenceEntityId] = paymentDto;
    }
  }

  const userMap = new Map(users.map((u) => [u.id, u]));
  const paymentFlags = (payment, subscriptionStatus, effectivePermissions = permissions) => {
    const rawStatus = payment?.paymentStatus || payment?.status;
    const collected = !!(payment && (rawStatus === 'STAFF_COLLECTED' || payment.collectedBy || payment.staffCollectedBy || payment.collectedAt));
    const unverified = payment && collected && !['COMPLETED', 'FAILED', 'CANCELLED', 'REFUNDED', 'EXPIRED'].includes(rawStatus);
    const uncollected = rawStatus === 'PENDING' && !collected;
    const cancelled = ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(subscriptionStatus || '').toUpperCase());
    return {
      status: legacyPaymentStatus(rawStatus),
      paymentStatus: rawStatus,
      canRecordCollection: !!uncollected && !cancelled && effectivePermissions.record !== false,
      canVerify: !!unverified && effectivePermissions.verify !== false,
      canReject: !!unverified && effectivePermissions.verify !== false,
    };
  };
  const permissionsFor = (branchId) => permissions.permissionsByBranch?.[branchId] || permissions;
  const withFlags = async (payment, subscriptionStatus, branchId, familyLinkKnown = false, familyLink = null) => {
    if (!payment) return null;
    const branchPermissions = permissionsFor(branchId);
    const family = familyLinkKnown
      ? familyLink
      : await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
    const waiverRequests = require('./joining-fee-waiver-request.service');
    return { ...payment, ...paymentFlags(payment, subscriptionStatus, branchPermissions),
      ...(family ? { familyId: family.family.id, targetType: 'FAMILY' } : { targetType: 'PAYMENT' }),
      allowedActions: {
        waiveJoiningFee: await waiverRequests.directAvailability(tenantDb, payment, branchPermissions.waiveJoiningFee === true, { familyLink: family }),
        requestJoiningFeeWaiver: await waiverRequests.requestAvailability(tenantDb, payment, { canRecord: branchPermissions.record === true, canWaive: branchPermissions.waiveJoiningFee === true, familyLink: family }),
      } };
  };
  const flagsOnly = (payment, subscriptionStatus, branchId) => {
    const flags = paymentFlags(payment, subscriptionStatus, permissionsFor(branchId));
    delete flags.status;
    return flags;
  };
  const pricingIds = [...new Set(enrichedSubs.map((s) => s.pricingOptionId).filter(Boolean))];
  const pricingOptions = pricingIds.length ? await tenantDb.models.MembershipPricingOption.findAll({ where: { id: { [Op.in]: pricingIds } }, attributes: ['id', 'durationUnit', 'durationValue', 'membershipType'], raw: true }) : [];
  const pricingMap = new Map(pricingOptions.map((option) => [option.id, option]));
  const subscriptions = await Promise.all(enrichedSubs.map(async (s) => {
    const familyLink = s.familyMemberLinks?.find((link) => !['REMOVED', 'REPLACED'].includes(link.state)) || null;
    const family = familyLink ? { family: { id: familyLink.familySubscriptionId } } : null;
    const latestPayment = await withFlags(paymentMap[s.id], s.status, s.branchId, true, family);
    const shaped = {
      ...s,
      optionId: s.pricingOptionId || null,
      durationLabel: pricingMap.has(s.pricingOptionId) ? require('./membership-pricing.service').durationLabel(pricingMap.get(s.pricingOptionId)) : 'LEGACY',
      membershipType: s.membershipType || null,
      audience: audienceBySubscription.get(s.id) || (s.pricingOptionId ? s.plan?.audience : 'EVERYONE') || 'EVERYONE',
    user: (() => {
      const user = userMap.get(s.userId);
      if (!user) return null;
      const visible = permissionsFor(s.branchId)?.pii === true;
      return visible ? user : { id: user.id, fullName: user.fullName, profileImageUrl: user.profileImageUrl };
    })(),
    ...(latestPayment?.familyId ? { familyId: latestPayment.familyId, targetType: 'FAMILY' } : {}),
    latestPayment,
    requestStatus: paymentMap[s.id]?.status === 'FAILED' ? 'REJECTED' : String(s.status || 'PENDING').toUpperCase(),
    paymentRejected: paymentMap[s.id]?.status === 'FAILED',
    paymentStatus: paymentMap[s.id] ? (paymentMap[s.id].status || null) : null,
      ...flagsOnly(paymentMap[s.id], s.status, s.branchId),
    };
    delete shaped.familyMemberLinks;
    if (permissionsFor(s.branchId)?.genderView !== true) delete shaped.gymGender;
    return shaped;
  }));

  const pendingNewMemberRequests = await MemberSubscription.count({ where: { ...where, newMemberRequest: true, status: 'PENDING' } });
  const staffSubscription = {
    subscriptions,
    pagination: buildPagination(count, page, limit),
    meta: { pendingNewMemberRequests },
  };
  return staffSubscription;
};

// ── Staff: get single subscription ───────────────────────────────────────────
const getForStaff = async (tenantDb, subscriptionId, permissions = {}) => {
  const { MemberSubscription, MembershipPlan, Branch, Payment, Invoice } = tenantDb.models;

  const sub = await MemberSubscription.findOne({
    where: { id: subscriptionId },
    include: [
      { model: MembershipPlan, as: 'plan' },
      { model: Branch, as: 'branch', attributes: ['id', 'branchName', 'address'] },
    ],
  });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');

  const { enrichAuditDetails } = require('../utils/audit.utils');
  const [enrichedSub] = await enrichAuditDetails(tenantDb, [sub]);
  const user = await require('../models/platform').User.findByPk(sub.userId, {
    attributes: ['id', 'fullName', 'email', 'phone', 'profileImageUrl'],
    raw: true,
  });

  const payments = await Payment.findAll({
    where: { referenceEntityId: subscriptionId, paymentFor: 'MEMBERSHIP' },
    order: [['createdAt', 'DESC']],
  });
  const enrichedPayments = await enrichAuditDetails(tenantDb, payments);
  const paymentSnapshots = payments.length ? await tenantDb.models.MembershipPricingSnapshot.findAll({ where: { paymentId: { [Op.in]: payments.map((row) => row.id) } } }) : [];
  const snapshotByPayment = new Map(paymentSnapshots.map((row) => [row.paymentId, row]));
  payments.sort((a, b) => {
    const byCreated = new Date(b.createdAt) - new Date(a.createdAt);
    if (byCreated) return byCreated;
    return Number(b.status === 'PENDING' && snapshotByPayment.has(b.id)) - Number(a.status === 'PENDING' && snapshotByPayment.has(a.id));
  });
  const paymentOrder = new Map(payments.map((row, index) => [row.id, index]));
  enrichedPayments.sort((a, b) => paymentOrder.get(a.id) - paymentOrder.get(b.id));

  const invoice = await Invoice.findOne({
    where: { referenceEntityId: subscriptionId },
    order: [['createdAt', 'DESC']],
  });
  const [enrichedInvoice] = invoice ? await enrichAuditDetails(tenantDb, [invoice]) : [null];

  const paymentFlags = (payment) => {
    const rawStatus = payment.paymentStatus || payment.status;
    const collected = !!(rawStatus === 'STAFF_COLLECTED' || payment.collectedBy || payment.staffCollectedBy || payment.collectedAt);
    const unverified = collected && !['COMPLETED', 'FAILED', 'CANCELLED', 'REFUNDED', 'EXPIRED'].includes(rawStatus);
    const uncollected = rawStatus === 'PENDING' && !collected;
    const cancelled = ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(sub.status || '').toUpperCase());
    return {
      status: legacyPaymentStatus(rawStatus),
      paymentStatus: rawStatus,
      canRecordCollection: uncollected && !cancelled && permissions.record !== false,
      canVerify: unverified && permissions.verify !== false,
      canReject: unverified && permissions.verify !== false,
    };
  };
  const paymentsWithFlags = await Promise.all(enrichedPayments.map(async (payment) => {
    const snapshot = snapshotByPayment.get(payment.id);
    const pending = String(payment.status || '').toUpperCase() === 'PENDING';
    const quotedLines = pending && snapshot
      ? await require('./joining-fee-waiver.service').effectiveQuotedLines(tenantDb, payment.id, snapshot.lines)
      : null;
    const family = payment.referenceEntityId
      ? await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId) : null;
    const shaped = { ...payment, ...(pending && snapshot ? { quotedTotal: toMajorUnitsNumber(toMinorUnits(payment.amount)), quotedLines } : {}), ...paymentFlags(payment),
      ...(family ? { familyId: family.family.id, targetType: 'FAMILY' } : { targetType: 'PAYMENT' }) };
    const waiverRequests = require('./joining-fee-waiver-request.service');
    shaped.allowedActions = {
      waiveJoiningFee: await waiverRequests.directAvailability(tenantDb, payment, permissions.waiveJoiningFee === true),
      requestJoiningFeeWaiver: await waiverRequests.requestAvailability(tenantDb, payment, { canRecord: permissions.record === true, canWaive: permissions.waiveJoiningFee === true }),
    };
    return shaped;
  }));
  const subscriptionFlags = (() => {
    const flags = paymentFlags(paymentsWithFlags[0] || { status: null });
    delete flags.status;
    return flags;
  })();
  const invoiceWithPaymentStatus = enrichedInvoice
    ? { ...enrichedInvoice, paymentStatus: paymentsWithFlags[0]?.paymentStatus || paymentsWithFlags[0]?.status || null }
    : null;
  const allowedActions = await require('./subscription-action.service').allowedActionsFor({
    tenantDb,
    subscription: sub,
    payment: paymentsWithFlags[0] || null,
    permissions,
  });
  const lifecycleAction = (permission, action) => {
    const state = lifecycleActionAvailability(action, sub.status);
    return { allowed: permission === true && state.allowed,
      reasonCode: permission !== true ? 'permission_denied' : state.reasonCode };
  };
  allowedActions.renew = lifecycleAction(permissions.renew, 'renew');
  allowedActions.changePlan = lifecycleAction(permissions.changePlan, 'changePlan');
  allowedActions.upgrade = lifecycleAction(permissions.upgrade, 'upgrade');
  allowedActions.freezeReview = { allowed: permissions.freezeReview === true,
    ...(permissions.freezeReview === true ? {} : { reason: 'permission_denied' }) };
  const freezeHistory = await require('./membership-lifecycle.service').staffFreezeSummary(tenantDb, sub);
  const staffDetail = {
    requestStatus: paymentsWithFlags[0]?.status === 'FAILED' ? 'REJECTED' : String(sub.status || 'PENDING').toUpperCase(),
    subscription: {
      ...enrichedSub,
      ...(paymentsWithFlags[0]?.familyId ? { familyId: paymentsWithFlags[0].familyId, targetType: 'FAMILY' } : {}),
      requestStatus: String(sub.status || 'PENDING').toUpperCase(),
      user: user
        ? (permissions.pii === true
          ? user
          : { id: user.id, fullName: user.fullName, profileImageUrl: user.profileImageUrl })
        : null,
      ...subscriptionFlags,
      paymentRejected: paymentsWithFlags[0]?.status === 'FAILED',
      ...(paymentsWithFlags[0]?.quotedTotal !== undefined ? { quotedTotal: paymentsWithFlags[0].quotedTotal, quotedLines: paymentsWithFlags[0].quotedLines } : {}),
    },
    payments: paymentsWithFlags,
    invoice: invoiceWithPaymentStatus,
    allowedActions,
    ...freezeHistory,
  };
  if (permissions.genderView !== true) delete staffDetail.subscription.gymGender;
  return staffDetail;
};

// ── Preview: dry-run date + price calculation without DB commit ───────────────
const previewSubscription = async (tenantDb, { planId, startDate, autoRenew, branchId, userId, waiveJoiningFee = false }) => {
  const { Branch } = tenantDb.models;

  const plan = await planAvailability.getPlan(tenantDb.models, planId);

  // GLB-01: use the requested branch, or the plan's branch when omitted.
  const previewBranchId = branchId || plan.branchId;
  const branch = previewBranchId ? await Branch.findByPk(previewBranchId, { attributes: ['id', 'timezone'] }) : null;
  const start = startDate
    || require('./ledger.service').computeBusinessDate(new Date(), branch ? branch.timezone : undefined);
  if (startDate) {
    const today = require('./ledger.service').computeBusinessDate(new Date(), branch ? branch.timezone : undefined);
    require('../utils/business-date.utils').assertStartDateWithinWindow(String(startDate), today);
  }
  const endDate = _calcEndDate(start, plan.durationType, plan.durationValue);

  const priced = await priceFirstPayment(tenantDb.models, plan, userId || null, branchId || null, { waiveJoiningFee });
  const { subtotalMinor: priceMinor, joiningMinor, securityMinor, totalAmountMinor: totalMinor } = priced;

  return {
    plan: { id: plan.id, name: plan.name, durationType: plan.durationType, durationValue: plan.durationValue },
    startDate: start,
    endDate,
    price: toMajorUnitsNumber(priceMinor),
    joiningFee: toMajorUnitsNumber(joiningMinor),
    securityFee: toMajorUnitsNumber(securityMinor),
    total: toMajorUnitsNumber(totalMinor),
    totalPrice: toMajorUnitsNumber(totalMinor),
    isNewMember: priced.isNewMember,
    joiningFeeWaived: priced.joiningFeeWaived,
    autoRenew: autoRenew ?? false,
  };
};

// NEW-425: quote the exact amount and period for an existing membership
// collection. The request's amount is never used as a pricing input.
const previewCollection = async (tenantDb, subscriptionId, { waiveJoiningFee = false, startDate = null, reason = null, actorId = null, actorRole = 'HOST' } = {}) => {
  if (waiveJoiningFee) require('./joining-fee-waiver.service').validateReason(reason);
  const { MemberSubscription, MembershipPlan, Branch, Payment } = tenantDb.models;
  const sub = await MemberSubscription.findByPk(subscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (['CANCELLED', 'REJECTED', 'FAILED'].includes(String(sub.status || '').toUpperCase())) {
    throw createError('This membership cannot be collected', 409, 'subscription_not_collectable');
  }
  const plan = await MembershipPlan.findByPk(sub.membershipPlanId);
  if (!plan) throw createError('Membership plan not found', 404);
  const branch = sub.branchId ? await Branch.findByPk(sub.branchId, { attributes: ['timezone', 'currency'] }) : null;
  const dates = await datesOnApproval(tenantDb.models, sub, null, startDate, reason);
  let recordedPayment = Payment && await Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: 'PENDING' }, order: [['createdAt', 'DESC']] });
  if (!recordedPayment) recordedPayment = Payment && await Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP' }, order: [['createdAt', 'DESC']] });
  const pendingPricingSnapshot = recordedPayment?.status === 'PENDING' && recordedPayment.id
    ? await tenantDb.models.MembershipPricingSnapshot.findOne({ where: { paymentId: recordedPayment.id } }) : null;
  if (waiveJoiningFee && recordedPayment) {
    if (recordedPayment.status !== 'PENDING') throw createError('A joining fee cannot be waived after payment is collected.', 409, 'payment_already_collected');
    require('./joining-fee-waiver.service').assertNotOnlinePayment(recordedPayment);
  }
  if (pendingPricingSnapshot) {
    let quotedTotalMinor = toMinorUnits(recordedPayment.amount);
    let quotedLines = pendingPricingSnapshot.lines || [];
    let waivedAmount = 0;
    if (waiveJoiningFee) {
      const waiver = require('./joining-fee-waiver.service');
      const cleanReason = waiver.validateReason(reason);
      let originalQuotedMinor = toMinorUnits(recordedPayment.amount);
      const familyLink = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, sub.id);
      const prior = await waiver.adjustmentForPayment(tenantDb, recordedPayment.id);
      if (prior) {
        quotedLines = prior.afterState?.adjustedLines || quotedLines;
        originalQuotedMinor = toMinorUnits(prior.afterState?.originalAmount ?? originalQuotedMinor);
        quotedTotalMinor = toMinorUnits(prior.afterState?.finalAmount ?? recordedPayment.amount);
        waivedAmount = Number(prior.afterState?.waivedAmount || 0);
      } else {
        const joining = quotedLines.find((line) => line.type === 'JOINING_FEE' && toMinorUnits(line.amount) > 0);
        const waivedMinor = Math.min(toMinorUnits(plan.joiningFee || 0), toMinorUnits(joining?.amount || 0));
        if (waivedMinor <= 0) throw createError('This membership does not owe a joining fee.', 409, 'joining_fee_not_owed');
        waivedAmount = toMajorUnitsNumber(waivedMinor);
        quotedTotalMinor -= waivedMinor;
        quotedLines = waiver.adjustedLines(quotedLines, waivedMinor);
      }
      if (actorId) await waiver.recordQuote(tenantDb, {
        paymentId: recordedPayment.id, actorUserId: actorId, actorRoleKey: actorRole, branchId: sub.branchId,
        originalAmount: toMajorUnitsNumber(originalQuotedMinor), finalAmount: toMajorUnitsNumber(quotedTotalMinor), waivedAmount, reason: cleanReason,
      });
    }
    const quotedTotal = toMajorUnitsNumber(quotedTotalMinor);
    return { quotedTotal, quotedLines, total: quotedTotal, ...(waiveJoiningFee ? { waivedAmount, joiningFeeWaived: waivedAmount > 0 } : {}), currency: recordedPayment.currency || branch?.currency || 'PKR', startDate: dates?.startDate || sub.startDate, endDate: dates?.endDate || sub.endDate };
  }
  if (recordedPayment?.status === 'PENDING') {
    const appliedWaiver = await require('./joining-fee-waiver.service').adjustmentForPayment(tenantDb, recordedPayment.id);
    if (appliedWaiver) {
      const quotedTotal = toMajorUnitsNumber(toMinorUnits(appliedWaiver.afterState?.finalAmount ?? recordedPayment.amount));
      return { quotedTotal, quotedLines: appliedWaiver.afterState?.adjustedLines || [], total: quotedTotal,
        waivedAmount: Number(appliedWaiver.afterState?.waivedAmount || 0), joiningFeeWaived: true,
        currency: recordedPayment.currency || branch?.currency || 'PKR',
        startDate: dates?.startDate || sub.startDate, endDate: dates?.endDate || sub.endDate };
    }
  }
  // A PENDING row is only a payment intent and has not recorded a collection.
  // It must still be repriced for the requested waiver. Once staff has
  // collected it (or it is verified), the recorded breakdown is immutable.
  if (recordedPayment && ['STAFF_COLLECTED', 'COMPLETED'].includes(String(recordedPayment.status || '').toUpperCase())) {
    const recordedTotalMinor = toMinorUnits(recordedPayment.amount || 0);
    const planMinor = toMinorUnits(plan.price || 0);
    const securityMinor = toMinorUnits(plan.securityFee || 0);
    const joiningMinor = Math.min(
      toMinorUnits(plan.joiningFee || 0),
      Math.max(0, recordedTotalMinor - planMinor - securityMinor)
    );
    const waivedMinor = toMinorUnits(recordedPayment.discountAmount || 0);
    return {
      planAmount: toMajorUnitsNumber(planMinor),
      joiningFee: toMajorUnitsNumber(joiningMinor),
      securityFee: toMajorUnitsNumber(securityMinor),
      waivedAmount: toMajorUnitsNumber(waivedMinor),
      total: toMajorUnitsNumber(recordedTotalMinor),
      startDate: dates?.startDate || sub.startDate,
      endDate: dates?.endDate || sub.endDate,
      currency: recordedPayment.currency || branch?.currency || 'PKR',
    };
  }
  const priced = await priceFirstPayment(tenantDb.models, plan, sub.userId, sub.branchId, { waiveJoiningFee });
  if (waiveJoiningFee) {
    if (priced.waivedJoiningMinor <= 0) throw createError('This membership does not owe a joining fee.', 409, 'joining_fee_not_owed');
    const familyLink = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, sub.id);
    if (actorId && priced.waivedJoiningMinor > 0) await require('./joining-fee-waiver.service').recordQuote(tenantDb, {
      subscriptionId: sub.id, actorUserId: actorId, actorRoleKey: actorRole, branchId: sub.branchId,
      originalAmount: toMajorUnitsNumber(priced.totalAmountMinor + priced.waivedJoiningMinor), finalAmount: toMajorUnitsNumber(priced.totalAmountMinor),
      waivedAmount: toMajorUnitsNumber(priced.waivedJoiningMinor), reason,
    });
  }
  const quotedLines = [
    { type: 'MEMBERSHIP', description: plan.name, quantity: 1, unitAmount: toMajorUnitsNumber(priced.subtotalMinor), amount: toMajorUnitsNumber(priced.subtotalMinor) },
    ...(priced.waivedJoiningMinor > 0
      ? [{ type: 'JOINING_FEE', description: 'Joining fee (waived)', quantity: 1, unitAmount: toMajorUnitsNumber(priced.waivedJoiningMinor), amount: 0, waived: true, originalAmount: toMajorUnitsNumber(priced.waivedJoiningMinor) }]
      : (priced.joiningMinor > 0 ? [{ type: 'JOINING_FEE', description: 'Joining fee', quantity: 1, unitAmount: toMajorUnitsNumber(priced.joiningMinor), amount: toMajorUnitsNumber(priced.joiningMinor) }] : [])),
    ...(priced.securityMinor > 0 ? [{ type: 'SECURITY_DEPOSIT', description: 'Security deposit', quantity: 1, unitAmount: toMajorUnitsNumber(priced.securityMinor), amount: toMajorUnitsNumber(priced.securityMinor) }] : []),
  ];
  return {
    planAmount: toMajorUnitsNumber(priced.subtotalMinor),
    joiningFee: toMajorUnitsNumber(priced.joiningMinor),
    securityFee: toMajorUnitsNumber(priced.securityMinor),
    waivedAmount: toMajorUnitsNumber(priced.waivedJoiningMinor || 0),
    total: toMajorUnitsNumber(priced.totalAmountMinor),
    ...(waiveJoiningFee ? { quotedTotal: toMajorUnitsNumber(priced.totalAmountMinor), quotedLines, waivedAmount: toMajorUnitsNumber(priced.waivedJoiningMinor), joiningFeeWaived: priced.waivedJoiningMinor > 0 } : {}),
    startDate: dates?.startDate || sub.startDate,
    endDate: dates?.endDate || sub.endDate,
    currency: branch?.currency || 'PKR',
  };
};

// ── GET /subscriptions/:id/cancel-preview ─────────────────────────────────────
/**
 * NEW-338: what the member loses if they cancel now, shown before they confirm. Read-only. Same ownership lookup as
 * `cancel`; the refund figures are subscription-refund.service#quote's. `now` is injectable for tests.
 */
const previewCancel = async (userId, subscriptionId, { now = new Date() } = {}) => {
  const { models, resolvedSubscriptionId, tenantDb } = await _resolveBySubscriptionId(subscriptionId, userId);
  const sub = await models.MemberSubscription.findByPk(resolvedSubscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');

  const refundService = require('./subscription-refund.service');
  const policy = await refundService.policyFor(tenantDb, sub.branchId);
  const unsettled = await models.Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: { [Op.in]: [PaymentStatus.STAFF_COLLECTED, PaymentStatus.COMPLETED] } } });
  const canCancel = sub.status === SubscriptionStatus.PENDING && !unsettled;
  const base = {
    canCancel,
    status: sub.status,
    endDate: sub.endDate,
    daysLeft: 0,
    refundsAllowed: policy.refundsAllowed,
    refundWindowDays: policy.refundWindowDays,
    windowEndsAt: null,
    suggestedRefund: null,
  };
  // Days of access left in the branch's calendar, counted as quote() counts the unused days.
  const today = require('./ledger.service').computeBusinessDate(now, policy.timezone);
  const from = today > sub.startDate ? today : sub.startDate;
  const daysLeft = [SubscriptionStatus.CANCELLED, SubscriptionStatus.REFUNDED, SubscriptionStatus.EXPIRED].includes(sub.status)
    ? 0
    : Math.max(0, Math.round((Date.parse(`${sub.endDate}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000));

  const q = await refundService.quote(tenantDb, sub, { now });
  const freeze = await models.MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: { [Op.in]: ['APPROVED', 'COMPLETED', 'ENDED_EARLY'] } } });
  const refundEligible = q.eligible && !freeze && sub.status !== SubscriptionStatus.EXPIRED && sub.status !== SubscriptionStatus.CANCELLED;
  const suggestedRefund = refundEligible && Number(q.suggestedAmount) > 0 ? { amount: q.suggestedAmount, currency: q.currency } : null;

  const lost = `Cancelling ends your access now and cannot be undone. You have ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left.`;
  let refund;
  if (suggestedRefund) {
    refund = `After cancelling you can ask for a refund (suggested ${require('../utils/currency.utils').moneyText(suggestedRefund.amount, suggestedRefund.currency)}). The branch decides and returns the money itself.`;
  } else if (refundEligible) {
    refund = 'There is no unused amount to suggest as a refund.';
  } else {
    refund = `No refund: ${q.reason}.`;
  }
  const refundText = freeze ? 'No refund: a freeze has been approved for this membership.' : refund;
  const message = [SubscriptionStatus.CANCELLED, SubscriptionStatus.REFUNDED].includes(sub.status)
    ? 'This membership is already cancelled.'
    : sub.status === SubscriptionStatus.EXPIRED ? 'This membership has expired.'
      : canCancel ? `${lost} ${refundText}` : (sub.status === SubscriptionStatus.PENDING
      ? 'This request can no longer be withdrawn after payment is collected.'
      : `${lost} ${refundText}`);
  return { ...base, canCancel, daysLeft, windowEndsAt: q.windowEndsAt || null, suggestedRefund,
    refundEligible, message };
};

// ── GET /subscriptions/:id/detail ─────────────────────────────────────────────
const getMySubscriptionDetail = async (userId, subscriptionId) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { MemberSubscription, MembershipPlan, Branch, Payment, Invoice } = models;

  const sub = await MemberSubscription.findOne({
    where: { id: resolvedSubscriptionId, userId },
    include: [
      { model: MembershipPlan, as: 'plan' },
      { model: Branch, as: 'branch', attributes: ['id', 'branchName', 'address'] },
    ],
  });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');

  const latestPayment = await Payment.findOne({
    where: { referenceEntityId: resolvedSubscriptionId, paymentFor: 'MEMBERSHIP', userId },
    order: [['createdAt', 'DESC']],
  });

  const invoice = await Invoice.findOne({
    where: { referenceEntityId: resolvedSubscriptionId, userId },
    order: [['createdAt', 'DESC']],
  });

  if (sub.status === SubscriptionStatus.ACTIVE) {
    const { generateAttendanceQrToken } = require('../utils/qr.utils');
    const rotatingToken = generateAttendanceQrToken({
      subscriptionId: sub.id,
      userId: sub.userId,
      organizationId: index.organizationId,
      branchId: sub.branchId,
    });
    sub.setDataValue('qrCode', rotatingToken);
    sub.setDataValue('qrToken', rotatingToken);
  }

  const lifecycle = await require('./membership-lifecycle.service').describe({ models }, sub);
  for (const [key, value] of Object.entries(lifecycle)) sub.setDataValue(key, value);
  // Keep the legacy lifecycle fields above intact while exposing an explicit
  // action map for clients that need to render pricing and lifecycle controls.
  const pricingSnapshot = await models.MembershipPricingSnapshot?.findOne({ where: { subscriptionId: sub.id } });
  const canRenew = !['CANCELLED', 'PENDING'].includes(sub.status);
  const canChangePlan = ['ACTIVE', 'FROZEN'].includes(sub.status);
  sub.setDataValue('allowedActions', {
    ...(sub.get('allowedActions') || {}),
    renew: { allowed: canRenew, reason: canRenew ? null : 'subscription_status_not_renewable' },
    changePlan: { allowed: canChangePlan, reason: canChangePlan ? null : 'subscription_status_not_changeable' },
    upgrade: { allowed: canChangePlan && Boolean(pricingSnapshot), reason: canChangePlan && pricingSnapshot ? null : 'subscription_status_not_upgradeable' },
  });
  return { subscription: sub, gymMembership: index, payment: latestPayment, invoice };
};

// ── GET /subscriptions/:id/qr-token ───────────────────────────────────────────
const getSubscriptionQrToken = async (userId, subscriptionId) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { MemberSubscription } = models;

  const sub = await MemberSubscription.findOne({
    where: { id: resolvedSubscriptionId, userId },
  });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (sub.status !== SubscriptionStatus.ACTIVE) {
    throw createError('Subscription is not active', 400);
  }

  const { generateAttendanceQrToken, QR_TOKEN_TTL_SECONDS } = require('../utils/qr.utils');
  const qrToken = generateAttendanceQrToken({
    subscriptionId: sub.id,
    userId: sub.userId,
    organizationId: index.organizationId,
    branchId: sub.branchId,
  });

  return { qrToken, qrCode: qrToken, expiresIn: QR_TOKEN_TTL_SECONDS };
};

// ── POST /subscriptions/:id/proof — member uploads payment proof ──────────────
const uploadSubscriptionProof = async (userId, subscriptionId, file) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { Payment } = models;

  const payment = await Payment.findOne({
    where: { referenceEntityId: resolvedSubscriptionId, userId, status: PaymentStatus.PENDING },
    order: [['createdAt', 'DESC']],
  });
  if (!payment) throw createError('No pending payment found for this subscription', 404);

  // P9c (A): the file is stored (private store) before the row points at it.
  await require('./payment-proof.service').storeProof({ organizationId: index.organizationId, payment, file });
  return payment.reload();
};

// ── Staff: POST /subscriptions/staff/:id/activate ─────────────────────────────
const activateSubscription = async (tenantDb, subscriptionId, { startDate = null, reason = null, gymGender, actorUserId = null, actorRole = null, req = null } = {}) => {
  const { MemberSubscription } = tenantDb.models;

  const sub = await MemberSubscription.findByPk(subscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (sub.status === SubscriptionStatus.ACTIVE) throw createError('Subscription is already active', 409);
  if (sub.status === SubscriptionStatus.CANCELLED) throw createError('Cannot activate a cancelled subscription', 409);

  if (sub.branchId && tenantDb.models.Branch) {
    const branch = await tenantDb.models.Branch.findByPk(sub.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const qrCode = sub.qrCode || `GE-${crypto.randomBytes(20).toString('hex').toUpperCase()}`;
  // A staff-created pending walk-in already has an intentional start date.
  // Activation without an override must preserve it; otherwise the approval
  // helper silently replaced it with branch-local today.
  const preservesStoredStaffDate = ['STAFF', 'HOST'].includes(String(sub.createdByRole || '').toUpperCase())
    || ['WALK_IN', 'STAFF'].includes(String(sub.sourceChannel || '').toUpperCase());
  let dates = null;
  if (sub.status === SubscriptionStatus.PENDING) {
    if (startDate) {
      // A date supplied by this activation request is a new decision and must
      // satisfy the normal back-date validation, including its reason.
      dates = await datesOnApproval(tenantDb.models, sub, null, startDate, reason);
    } else if (preservesStoredStaffDate && sub.startDate) {
      // Old app/CMS clients send an empty body. Their staff-entered date was
      // already accepted when the pending row was created, so do not ask for
      // a second reason during activation.
      const branch = sub.branchId && tenantDb.models.Branch
        ? await tenantDb.models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone'] })
        : null;
      const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      const { addDays } = require('../utils/business-date.utils');
      const storedStart = String(sub.startDate).slice(0, 10);
      if (storedStart >= addDays(today, -30)) {
        dates = { startDate: sub.startDate, endDate: sub.endDate };
      } else {
        // Preserve the old no-body behavior for stale pending rows: activate
        // from today and make that fallback visible in the audit after-state.
        dates = await datesOnApproval(tenantDb.models, sub, null, null, null);
      }
    } else {
      dates = await datesOnApproval(tenantDb.models, sub, null, null, null);
    }
  }
  await sub.update({ status: SubscriptionStatus.ACTIVE, qrCode, activatedAt: sub.activatedAt || new Date(), newMemberRequest: false, ...(dates || {}) });
  await UserGymMembership.update({ status: SubscriptionStatus.ACTIVE, ...(dates || {}) }, { where: { subscriptionId } });

  if (gymGender !== undefined) {
    await require('./gym.service').updateMemberGymGender(tenantDb, sub.userId, sub.branchId, gymGender, {
      id: actorUserId,
      roleKey: actorRole,
      branchId: sub.branchId,
      req,
    });
  }

  return sub.reload();
};

// ── GET /member/branches/:branchId/subscription-status ──────────────────────────
const getMemberBranchSubscriptionStatus = async (tenantDb, userId, branchId) => {
  const { MemberSubscription, MembershipPlan } = tenantDb.models;

  const activeSub = await MemberSubscription.findOne({
    where: {
      userId,
      branchId,
      status: SubscriptionStatus.ACTIVE,
    },
    include: [
      {
        model: MembershipPlan,
        as: 'plan',
        attributes: ['id', 'name', 'price', 'durationType', 'durationValue'],
      },
      {
        model: MembershipPlan,
        as: 'pendingPlan',
        attributes: ['id', 'name', 'price', 'durationType', 'durationValue'],
      },
    ],
  });

  if (activeSub) {
    return {
      hasActiveSubscription: true,
      subscription: activeSub,
    };
  } else {
    return {
      hasActiveSubscription: false,
    };
  }
};

// NEW-432: server-side proration quote for a membership upgrade.
const quoteUpgrade = async (userId, subscriptionId, { planId = null, pricingOptionId, membershipType = 'INDIVIDUAL' } = {}, staffContext = null) => {
  const resolved = staffContext ? await _staffSubscriptionContext(staffContext, subscriptionId) : await _resolveBySubscriptionId(subscriptionId, userId);
  const { models } = resolved;
  const sub = resolved.sub || await models.MemberSubscription.findByPk(resolved.resolvedSubscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  assertLifecycleActionAllowed('upgrade', sub);
  let option = pricingOptionId ? await planAvailability.getPricingOption(models, pricingOptionId) : null;
  const targetPlan = await planAvailability.getPlan(models, planId || option?.membershipPlanId);
  if (!option) option = await models.MembershipPricingOption.findOne({ where: { membershipPlanId: targetPlan.id, membershipType, status: 'ACTIVE' }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  if (!option) throw createError('This membership plan has no active pricing option.', 409, 'pricing_option_inactive');
  await assertUpgradePlanAvailableAtBranch(models, sub, targetPlan, option, { allowPrivate: Boolean(staffContext) });
  await require('./membership-audience.service').assertAudience(models, targetPlan, sub.userId, { staffManaged: Boolean(staffContext), gymGender: sub.gymGender });
  const selectedOption = option;
  if (selectedOption.membershipPlanId !== targetPlan.id || selectedOption.membershipType !== membershipType) throw createError('This membership plan or pricing option is not available for sale or renewal.', 422, 'plan_not_available');
  const branch = sub.branchId ? await models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone', 'currency'] }) : null;
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const start = String(sub.startDate).slice(0, 10); const end = String(sub.endDate).slice(0, 10);
  const calendarDays = (a, b) => Math.max(0, Math.floor((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1);
  const totalDays = calendarDays(start, end); const remainingDays = today > end ? 0 : calendarDays(today > start ? today : start, end);
  const paid = await models.Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: PaymentStatus.COMPLETED, periodStartDate: sub.startDate, periodEndDate: sub.endDate }, order: [['createdAt', 'DESC']] });
  const paidMinor = paid ? toMinorUnits(paid.amount) : 0;
  const creditMinor = totalDays ? Math.floor((paidMinor * remainingDays + Math.floor(totalDays / 2)) / totalDays) : 0;
  const targetMinor = toMinorUnits(selectedOption.price); const amountMinor = Math.max(0, targetMinor - creditMinor);
  const currency = branch?.currency || 'PKR';
  const lines = [
    { type: 'MEMBERSHIP', description: `Upgrade to ${selectedOption.label}`, quantity: 1, unitAmount: toMajorUnitsNumber(targetMinor), amount: toMajorUnitsNumber(targetMinor) },
    { type: 'PRORATION_CREDIT', description: 'Unused membership period credit', quantity: 1, unitAmount: toMajorUnitsNumber(-creditMinor), amount: toMajorUnitsNumber(-creditMinor) },
  ];
  const quoteId = require('crypto').randomUUID(); const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  await models.MembershipPriceQuote.create({ quoteId, userId: sub.userId, memberId: sub.userId, branchId: sub.branchId, membershipPlanId: targetPlan.id, pricingOptionId: selectedOption.id, membershipType, currency, amount: toMajorUnitsNumber(amountMinor), lines, pricingSnapshot: { audience: targetPlan.audience || 'EVERYONE', operation: 'UPGRADE', paidAmountMinor: paidMinor, creditMinor, targetPriceMinor: targetMinor, totalDays, remainingDays, effectiveMonthly: require('./membership-pricing.service').calculateQuote({ option: { ...selectedOption.get({ plain: true }), currency } }).effectiveMonthly, period: { startDate: today, endDate: end } }, expiresAt });
  return { subscriptionId: sub.id, operation: 'UPGRADE', quoteId, expiresAt, plan: { id: targetPlan.id, name: targetPlan.name }, pricingOptionId: selectedOption.id, membershipType, durationUnit: selectedOption.durationUnit, durationValue: selectedOption.durationValue, durationLabel: `${selectedOption.durationValue} ${selectedOption.durationUnit.toLowerCase()}${selectedOption.durationValue === 1 ? '' : 's'}`, priceDifference: toMajorUnitsNumber(amountMinor), creditAmount: toMajorUnitsNumber(creditMinor), amount: toMajorUnitsNumber(amountMinor), subtotal: toMajorUnitsNumber(targetMinor), discountTotal: 0, total: toMajorUnitsNumber(amountMinor), currency, period: { startDate: today, endDate: end }, lines, taxLine: null };
};

// ── GET /member/subscriptions/:id/upgrade-options ────────────────────────────────
const getUpgradeOptions = async (userId, subscriptionId) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { MemberSubscription, MembershipPlan } = models;

  const sub = await MemberSubscription.findOne({
    where: { id: resolvedSubscriptionId },
    include: [{ model: MembershipPlan, as: 'plan' }],
  });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');

  const currentPlan = sub.plan;
  if (!currentPlan) throw createError('Current membership plan not found', 404);

  // List all other active membership plans at this branch (including gym-wide plans)
  const allPlans = await MembershipPlan.findAll({
    where: {
      branchId: {
        [Op.or]: [sub.branchId, null],
      },
      status: 'ACTIVE',
      isDeactivated: false,
    },
  });

  // Filter to plans priced strictly higher than the current plan
  const upgradeOptions = allPlans.filter((p) => compareMoney(p.price, currentPlan.price) > 0);

  return {
    currentPlan,
    options: upgradeOptions,
  };
};

const _parsePendingChange = (payment) => {
  if (!payment || !payment.pendingChangeJson) return null;
  try {
    return JSON.parse(payment.pendingChangeJson);
  } catch (_) {
    return null;
  }
};

/**
 * Switch a subscription to the plan an upgrade payment paid for (FLOW-08).
 * Called only from verifyPayment, after the payment is COMPLETED, and from the
 * host-approved staff upgrade. A subscription that has ended since keeps its
 * plan; the money stays recorded on the payment.
 */
const applyUpgrade = async (models, subscriptionId, planId, transaction = null, pricingOverride = null) => {
  const { MemberSubscription, MembershipPlan } = models;
  const opts = transaction ? { transaction } : {};
  const sub = await MemberSubscription.findByPk(subscriptionId, opts);
  if (!sub) return null;
  if ([SubscriptionStatus.CANCELLED, SubscriptionStatus.EXPIRED].includes(sub.status)) return null;
  const plan = planAvailability.assertPlanAvailable(await MembershipPlan.findByPk(planId, opts));
  const upgradePatch = { membershipPlanId: plan.id };
  if (pricingOverride?.pricingOptionId) { upgradePatch.pricingOptionId = pricingOverride.pricingOptionId; upgradePatch.membershipType = pricingOverride.membershipType || 'INDIVIDUAL'; }
  if (sub.membershipPlanId !== plan.id || pricingOverride?.pricingOptionId) await sub.update(upgradePatch, opts);
  await UserGymMembership.update({ planName: plan.name }, { where: { subscriptionId } }).catch((err) => {
    console.warn('[Subscription] Failed to sync planName after upgrade:', err.message);
  });
  return sub;
};

// ── POST /member/subscriptions/:id/upgrade ───────────────────────────────────────
// Member path: the new plan waits for the payment (FLOW-08); until then the
// member keeps the old plan exactly as it was. `approvedByHost` is the host
// approving a staff upgrade request, which applies at once as before.
const upgradeSubscription = async (userId, subscriptionId, newPlanId, { approvedByHost = false, staffManaged = false, pricingOptionId = null, membershipType = null, quoteId = null } = {}) => {
  const { models, index, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { MemberSubscription, MembershipPlan, Payment, Invoice } = models;

  const sub = await MemberSubscription.findOne({
    where: { id: resolvedSubscriptionId },
    include: [{ model: MembershipPlan, as: 'plan' }],
  });
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  assertLifecycleActionAllowed('upgrade', sub);

  if (sub.branchId && models.Branch) {
    const branch = await models.Branch.findByPk(sub.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const currentPlan = sub.plan;
  if (!currentPlan) throw createError('Current membership plan not found', 404);

  let targetOption = null;
  if (pricingOptionId) {
    targetOption = quoteId
      ? await models.MembershipPricingOption.findByPk(pricingOptionId)
      : await planAvailability.getPricingOption(models, pricingOptionId);
  }
  const newPlan = await planAvailability.getPlan(models, newPlanId || targetOption?.membershipPlanId);
  await assertUpgradePlanAvailableAtBranch(models, sub, newPlan, quoteId ? null : targetOption, { allowPrivate: Boolean(approvedByHost || staffManaged) });
  await require('./membership-audience.service').assertAudience(models, newPlan, sub.userId, { staffManaged: Boolean(approvedByHost || staffManaged), gymGender: (approvedByHost || staffManaged) ? sub.gymGender : null });

  let upgradeQuote = null;
  if (quoteId) {
    upgradeQuote = await models.MembershipPriceQuote.findOne({ where: { quoteId, userId: sub.userId, branchId: sub.branchId, membershipPlanId: newPlan.id, consumedAt: null } });
    if (!upgradeQuote || new Date(upgradeQuote.expiresAt) <= new Date() || upgradeQuote.pricingSnapshot?.operation !== 'UPGRADE') throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    if ((pricingOptionId && pricingOptionId !== upgradeQuote.pricingOptionId)
      || (membershipType && membershipType !== upgradeQuote.membershipType)) {
      throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    }
    targetOption = await models.MembershipPricingOption.findByPk(upgradeQuote.pricingOptionId);
    if (!targetOption || targetOption.status !== 'ACTIVE' || targetOption.membershipPlanId !== newPlan.id) {
      throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
    }
    await assertUpgradePlanAvailableAtBranch(models, sub, newPlan, targetOption, { allowPrivate: Boolean(approvedByHost || staffManaged) });
    pricingOptionId = targetOption.id;
    membershipType = upgradeQuote.membershipType;
  } else if (pricingOptionId) {
    throw createError('A quote is required when an upgrade pricing option is selected.', 409, 'stale_quote');
  }
  membershipType = membershipType || targetOption?.membershipType || 'INDIVIDUAL';
  if (upgradeQuote) {
    if (targetOption.membershipPlanId !== newPlan.id || targetOption.membershipType !== membershipType) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }
  const openPayment = await Payment.findOne({ where: { referenceEntityId: sub.id, status: LIVE_PAYMENT_STATUSES } });
  if (openPayment) throw createError('This membership already has a payment awaiting verification', 409);
  if (!targetOption && compareMoney(newPlan.price, currentPlan.price) <= 0) throw createError('Selected plan must be priced strictly higher than the current plan', 409);

  const amountToPay = upgradeQuote ? fromMinorUnits(toMinorUnits(upgradeQuote.amount)) : subtractMoney(newPlan.price, currentPlan.price);

  if (approvedByHost) {
    await applyUpgrade(models, sub.id, newPlan.id, null, targetOption ? { pricingOptionId: targetOption.id, membershipType } : null);
  }

  const businessDate = await require('./ledger.service').stampBusinessDate({ models }, sub.branchId);
  if (upgradeQuote) {
    const [claimed] = await models.MembershipPriceQuote.update({ consumedAt: new Date() }, { where: { quoteId: upgradeQuote.quoteId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } } });
    if (claimed !== 1) throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }
  const payment = await Payment.create({
    userId: sub.userId,
    paymentFor: 'MEMBERSHIP',
    referenceEntityId: sub.id,
    branchId: sub.branchId,
    method: 'CASH',
    amount: amountToPay,
    currency: await require('./ledger.service').branchCurrency({ models }, sub.branchId),
    status: PaymentStatus.PENDING,
    notes: `Upgrade to ${newPlan.name}`,
    businessDate,
    pendingChangeJson: approvedByHost ? null : JSON.stringify({ type: 'UPGRADE', planId: newPlan.id, ...(targetOption ? { pricingOptionId: targetOption.id, durationUnit: targetOption.durationUnit, durationValue: targetOption.durationValue } : {}) }),
    periodStartDate: sub.startDate,
    periodEndDate: sub.endDate,
    expiresAt: approvedByHost ? null : require('./payment.service').memberPaymentExpiresAt(),
  });

  // Create unified Traveler notification
  try {
    const notificationsService = require('./notifications.service');
    await notificationsService.createNotification({
      userId: sub.userId,
      role: 'traveler',
      type: 'subscription_upgrade_pending',
      title: 'Upgrade Pending',
      message: `Upgrade request submitted — ${require('../utils/currency.utils').moneyText(amountToPay, payment.currency)} due, pending verification.`,
      deepLink: '/traveler/subscriptions',
      metadataJson: { subscriptionId: sub.id },
    });
  } catch (notifErr) {
    console.warn('[Notification Error] Failed to create upgrade pending notification:', notifErr.message);
  }

  // 3. Create Invoice (status ISSUED)
  const dueDate = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
  const invoiceNo = await getNextInvoiceNumber(models.Invoice.sequelize, sub.branchId);
  const invoice = await Invoice.create({
    userId: sub.userId,
    invoiceNo,
    invoiceType: 'MEMBERSHIP',
    referenceEntityId: sub.id,
    subtotal: amountToPay,
    discountAmount: 0,
    taxAmount: 0,
    totalAmount: amountToPay,
    dueDate,
    status: InvoiceStatus.ISSUED,
  });

  if (upgradeQuote) {
    for (const line of upgradeQuote.lines || []) await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: upgradeQuote.currency, snapshot: line });
    await models.MembershipPricingSnapshot.create({ subscriptionId: sub.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: upgradeQuote.quoteId, pricingOptionId: targetOption.id, membershipType, durationUnit: targetOption.durationUnit, durationValue: targetOption.durationValue, audience: newPlan.audience || 'EVERYONE', unitAmount: targetOption.price, effectiveMonthly: upgradeQuote.pricingSnapshot.effectiveMonthly, joiningFeeIncluded: false, lines: upgradeQuote.lines, currency: upgradeQuote.currency });
  }
  return {
    amountToPay,
    invoiceId: invoice.id,
    paymentId: payment.id,
    // false: the old plan stays until this payment is verified (FLOW-08).
    applied: approvedByHost,
    newPlanId: newPlan.id,
  };
};

module.exports = {
  assertNotAwaitingFirstPayment, assertIndividualCheckout, lifecycleActionAvailability, assertLifecycleActionAllowed, quoteRenewal, quotePlanChange,
  subscribe, listMySubscriptions, freeze, unfreeze, cancel, previewCancel, renew, changePlan,
  listForStaff, getForStaff, previewSubscription,
  getMySubscriptionDetail, uploadSubscriptionProof, activateSubscription,
  getMemberBranchSubscriptionStatus, getUpgradeOptions, quoteUpgrade, upgradeSubscription,
  getSubscriptionQrToken, applyUpgrade, applyRenewal, paymentPeriodFor, validateRenewalStartDate, parsePendingChange: _parsePendingChange, priceFirstPayment,
  quoteFirstPayment, datesOnApproval, previewCollection,
  staffFreeze, staffCancel, assertFreezable, assertCancellable,
  // NEW-253: the member's own subscription (the NEW-08 ownership lookup) with its tenant connection.
  resolveOwnSubscription: _resolveBySubscriptionId,
  cancelForRefund,
};
