const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber } = require('../utils/money.utils');

const findPricingRule = (familyPlan, memberCount, option) => {
  const rules = Array.isArray(familyPlan.pricingRules) ? familyPlan.pricingRules : [];
  if (familyPlan.pricingMethod === 'PERCENT_BY_SIZE') {
    return rules.find((rule) => memberCount >= rule.minMembers && memberCount <= rule.maxMembers);
  }
  if (familyPlan.pricingMethod === 'FIXED_PACKAGE_BY_SIZE_AND_DURATION') {
    return rules.find((rule) => rule.memberCount === memberCount
      && rule.durationUnit === option.durationUnit && rule.durationValue === option.durationValue);
  }
  return rules.find((rule) => rule.durationUnit === option.durationUnit && rule.durationValue === option.durationValue);
};

const calculateFamilyBaseMinor = (familyPlan, option, memberCount) => {
  const rule = findPricingRule(familyPlan, memberCount, option);
  if (!rule) throw createError('No family price is configured for this size and duration.', 422, 'family_price_size_missing');
  if (familyPlan.pricingMethod === 'PERCENT_BY_SIZE') {
    const regularTotal = toMinorUnits(option.price) * memberCount;
    return Math.round(regularTotal * (100 - Number(rule.percent)) / 100);
  }
  if (familyPlan.pricingMethod === 'FIXED_PACKAGE_BY_SIZE_AND_DURATION') return toMinorUnits(rule.amount);
  return toMinorUnits(rule.primaryAmount) + toMinorUnits(rule.perAdditionalAmount) * (memberCount - 1);
};

const splitMinorUnits = (totalMinor, count) => {
  const base = Math.floor(totalMinor / count);
  const remainder = totalMinor - (base * count);
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
};

const activationRequirement = (familyPlan, memberCount) => {
  const minimum = Number(familyPlan.minMembers || familyPlan.capacity);
  const maximum = Number(familyPlan.maxMembers || familyPlan.capacity);
  return {
    requiredMembers: familyPlan.allowUnderfilledActivation ? minimum : maximum,
    minimumMembers: minimum,
    maximumMembers: maximum,
    filledMembers: memberCount,
    canActivate: memberCount >= minimum && (familyPlan.allowUnderfilledActivation || memberCount === maximum),
  };
};

const validSlots = (people, maximum) => people.length <= maximum
  && people.some((row) => Number(row.slotNumber) === 1)
  && new Set(people.map((row) => Number(row.slotNumber))).size === people.length
  && people.every((row) => Number.isInteger(Number(row.slotNumber)) && Number(row.slotNumber) >= 1 && Number(row.slotNumber) <= maximum);

const quote = async (req, { familyId, pricingOptionId, concession = null } = {}) => {
  const models = req.tenantDb.models;
  const primaryUserId = req.user.id || req.user.sub;
  const family = await models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  const { FamilyMember } = models;
  const roster = await FamilyMember.findAll({
    where: { familySubscriptionId: family.id, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  const readyStates = new Set(['ACCEPTED', 'DESK_CONSENTED']);
  const notReady = roster.filter((row) => row.slotNumber !== 1 && !readyStates.has(row.state));
  if (notReady.length) {
    const error = createError('Every family member must accept or provide desk consent before checkout.', 409, 'family_members_not_ready');
    error.data = { slots: notReady.map((row) => ({ slotNumber: row.slotNumber, state: row.state })) };
    throw error;
  }
  const familyPlanId = family.familyPlanId;
  const branchId = family.branchId;
  const familyPlan = await models.FamilyMembershipPlan.findOne({ where: { id: familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!familyPlan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  const option = await models.MembershipPricingOption.findOne({ where: { id: pricingOptionId || familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!option || option.id !== familyPlan.pricingOptionId) throw createError('An active FAMILY pricing option is required.', 422, 'family_pricing_option_required');
  const plan = await models.MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const branch = await models.Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || !branch || (plan.branchId && plan.branchId !== branch.id) || (!plan.branchId && plan.businessId !== branch.businessId)) {
    throw createError('Family plan is not available at this branch.', 404, 'family_plan_not_found');
  }
  const people = roster.map((row) => ({
    familyMemberId: row.id,
    userId: row.userId || row.contactlessMemberId,
    slotNumber: row.slotNumber,
    relationship: row.relationship,
    state: row.state,
  }));
  const memberCount = people.length;
  const required = activationRequirement(familyPlan, memberCount);
  if (!validSlots(people, required.maximumMembers)
    || (familyPlan.allowUnderfilledActivation ? memberCount < required.minimumMembers : memberCount !== required.maximumMembers)) {
    throw createError('The initial roster must satisfy the family plan member limits.', 409, 'family_minimum_not_met');
  }
  const { User } = require('../models/platform');
  for (const person of people) {
    if (!person.userId || !Number.isInteger(Number(person.slotNumber)) || Number(person.slotNumber) < 1 || Number(person.slotNumber) > required.maximumMembers) {
      throw createError('Family member slots and identities must be unique and valid.', 422, 'validation_failed');
    }
    const account = await User.findByPk(person.userId, { attributes: ['id', 'fullName', 'contactless', 'loginDisabled', 'phone'] });
    const deskConsented = person.state === 'DESK_CONSENTED';
    if (!account || account.loginDisabled || (account.contactless && (!deskConsented || account.phone))) throw createError('A family member account could not be verified.', 404, 'family_member_not_found');
    person.memberName = account.fullName;
    await require('./membership-audience.service').assertAudience(models, plan, person.userId);
    const existing = await models.MemberSubscription.findOne({ where: { userId: person.userId, branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } }, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
    if (existing) throw createError('A family member already has an active or pending subscription at this branch.', 409, 'member_subscription_exists');
  }

  const familyBaseMinor = calculateFamilyBaseMinor(familyPlan, option, memberCount);
  const memberPrices = [];
  for (const person of people) {
    const price = await require('./subscription.service').priceFirstPayment(models, plan, person.userId, branchId);
    memberPrices.push({ ...person, joiningMinor: price.joiningMinor, securityMinor: price.securityMinor, isNewMember: price.isNewMember });
  }
  const joiningMinor = memberPrices.reduce((sum, row) => sum + row.joiningMinor, 0);
  const securityMinor = memberPrices.reduce((sum, row) => sum + row.securityMinor, 0);
  const discountRules = await models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: option.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const discountCandidates = discountRules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value }));
  if (concession) {
    if (!req.grants?.has('subscriptions.discount.apply')) throw createError('You do not have permission to apply a family concession.', 403, 'permission_denied');
    if (!String(concession.reason || '').trim() || String(concession.reason).trim().length > 500) throw createError('A reason is required for a manual concession.', 422, 'manual_concession_reason_required');
    if (!['PERCENT', 'FIXED_AMOUNT'].includes(concession.type) || !Number.isFinite(Number(concession.value)) || Number(concession.value) < 0 || (concession.type === 'PERCENT' && Number(concession.value) > 100)) {
      throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    }
    discountCandidates.push({ eligibilityKind: 'MANUAL_CONCESSION', kind: concession.type === 'PERCENT' ? 'PERCENT' : 'FIXED', value: concession.value, reason: concession.reason });
  }
  const pricing = require('./membership-pricing.service').calculateQuote({
    option: { ...option.get({ plain: true }), price: fromMinorUnits(familyBaseMinor), currency: branch.currency || 'PKR' },
    joiningFeeMinor: joiningMinor,
    joiningFeeIncluded: joiningMinor > 0,
    securityDepositMinor: securityMinor,
    discountCandidates,
    maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
  });
  const shares = splitMinorUnits(familyBaseMinor, memberCount);
  const lines = memberPrices.flatMap((person, index) => [
    { type: 'MEMBERSHIP', description: `Family membership — slot ${person.slotNumber}`, quantity: 1, unitAmount: toMajorUnitsNumber(shares[index]), amount: toMajorUnitsNumber(shares[index]), memberId: person.userId, memberName: person.memberName, slotNumber: person.slotNumber },
    ...(person.joiningMinor > 0 ? [{ type: 'JOINING_FEE', description: `Joining fee — slot ${person.slotNumber}`, quantity: 1, unitAmount: toMajorUnitsNumber(person.joiningMinor), amount: toMajorUnitsNumber(person.joiningMinor), memberId: person.userId, memberName: person.memberName, slotNumber: person.slotNumber }] : []),
    ...(person.securityMinor > 0 ? [{ type: 'SECURITY_DEPOSIT', description: `Security deposit — slot ${person.slotNumber}`, quantity: 1, unitAmount: toMajorUnitsNumber(person.securityMinor), amount: toMajorUnitsNumber(person.securityMinor), memberId: person.userId, memberName: person.memberName, slotNumber: person.slotNumber }] : []),
  ]);
  if (pricing.discountTotal > 0) lines.push({ type: 'DISCOUNT', description: 'Family membership discount', quantity: 1, unitAmount: -pricing.discountTotal, amount: -pricing.discountTotal });
  const startDate = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
  const endDate = require('../utils/business-date.utils').addPlanDuration(startDate, ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[option.durationUnit], option.durationValue);
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const snapshot = {
    operation: 'FAMILY_INITIAL', familyId: family.id, familyPlanId: familyPlan.id, familyPlanUpdatedAt: familyPlan.updatedAt,
    pricingOptionUpdatedAt: option.updatedAt, membershipPlanUpdatedAt: plan.updatedAt,
    familyBase: fromMinorUnits(familyBaseMinor), memberPrices, audience: plan.audience || 'EVERYONE',
    roster: people.map((person) => ({ familyMemberId: person.familyMemberId, userId: person.userId, slotNumber: person.slotNumber, state: person.state })),
    familyUpdatedAt: family.updatedAt, period: { startDate, endDate }, pricing, activation: required,
  };
  await models.MembershipPriceQuote.create({ quoteId, userId: primaryUserId, memberId: primaryUserId, branchId, membershipPlanId: plan.id, pricingOptionId: option.id, membershipType: 'FAMILY', currency: branch.currency || 'PKR', amount: pricing.total, lines, pricingSnapshot: snapshot, expiresAt });
  return { quoteId, expiresAt, branchId, familyPlanId: familyPlan.id, pricingOptionId: option.id, membershipType: 'FAMILY', currency: branch.currency || 'PKR', durationLabel: pricing.durationLabel, effectiveMonthly: pricing.effectiveMonthly, joiningFeeIncluded: joiningMinor > 0, lines, subtotal: pricing.subtotal, discountTotal: pricing.discountTotal, taxLine: pricing.taxLine, total: pricing.total, period: snapshot.period, memberCount, activation: required };
};

module.exports = { findPricingRule, calculateFamilyBaseMinor, splitMinorUnits, activationRequirement, validSlots, quote };
