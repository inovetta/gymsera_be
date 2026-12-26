const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber } = require('../utils/money.utils');
const planAvailability = require('./plan-availability.service');
const RELEASED_FAMILY_MEMBER_STATES = Object.freeze(['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED']);
const isReleasedFamilyMemberState = (state) => RELEASED_FAMILY_MEMBER_STATES.includes(state);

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

const quote = async (req, { familyId, pricingOptionId, concession = null, staffContext = false, waiveJoiningFee = false, waiverReason = null } = {}) => {
  const models = req.tenantDb.models;
  const callerId = req.user.id || req.user.sub;
  const family = await models.FamilySubscription.findOne({ where: { id: familyId, ...(staffContext ? {} : { primaryUserId: callerId }), status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  if (typeof waiveJoiningFee !== 'boolean') throw createError('waiveJoiningFee must be a boolean.', 422, 'validation_failed');
  if (waiveJoiningFee) {
    if (!staffContext || !req.grants?.has('payments.waive_joining_fee')) throw createError('You do not have permission to waive the family joining fee.', 403, 'permission_denied');
    const reason = String(waiverReason || '').trim();
    if (reason.length < 10 || reason.length > 500) throw createError('A 10 to 500 character waiverReason is required.', 422, 'validation_failed');
    waiverReason = reason;
  } else if (waiverReason != null && String(waiverReason).trim()) {
    throw createError('waiverReason requires waiveJoiningFee:true.', 422, 'validation_failed');
  }
  const primaryUserId = family.primaryUserId;
  const { FamilyMember } = models;
  const roster = await FamilyMember.findAll({
    where: { familySubscriptionId: family.id, state: { [Op.notIn]: RELEASED_FAMILY_MEMBER_STATES } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  const readyStates = new Set(['ACCEPTED', 'DESK_CONSENTED']);
  const notReady = roster.filter((row) => row.slotNumber !== 1 && !readyStates.has(row.state));
  if (notReady.length) {
    const error = createError('Every family member must accept or provide desk consent before checkout.', 409, 'family_members_not_ready');
    error.data = { familyId: family.id, slots: notReady.map((row) => ({ slotNumber: row.slotNumber, state: row.state })) };
    throw error;
  }
  const familyPlanId = family.familyPlanId;
  const branchId = family.branchId;
  const familyPlan = await models.FamilyMembershipPlan.findOne({ where: { id: familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!familyPlan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  const option = await planAvailability.getPricingOption(models, pricingOptionId || familyPlan.pricingOptionId);
  if (option.membershipType !== 'FAMILY' || option.id !== familyPlan.pricingOptionId) throw createError('An active FAMILY pricing option is required.', 422, 'family_pricing_option_required');
  const plan = await planAvailability.getPlan(models, option.membershipPlanId);
  const branch = await models.Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || !branch || (plan.branchId && plan.branchId !== branch.id) || (!plan.branchId && plan.businessId !== branch.businessId)) {
    throw createError('Family plan is not available at this branch.', 404, 'family_plan_not_found');
  }
  require('./membership-pricing.service').assertOptionSellableAt(option, require('./ledger.service').computeBusinessDate(new Date(), branch.timezone));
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
    const error = createError('The initial roster must satisfy the family plan member limits.', 409, 'family_minimum_not_met');
    error.data = { familyId: family.id, slots: roster.filter((row) => row.slotNumber !== 1).map((row) => ({ slotNumber: row.slotNumber, state: row.state })) };
    throw error;
  }
  const { User } = require('../models/platform');
  for (const person of people) {
    if (!person.userId || !Number.isInteger(Number(person.slotNumber)) || Number(person.slotNumber) < 1 || Number(person.slotNumber) > required.maximumMembers) {
      throw createError('Family member slots and identities must be unique and valid.', 422, 'validation_failed');
    }
    const account = await User.findByPk(person.userId, { attributes: ['id', 'fullName', 'contactless', 'loginDisabled', 'phone'] });
    const deskConsented = person.state === 'DESK_CONSENTED';
    if (!account
      || (!account.contactless && account.loginDisabled)
      || (account.contactless && (!deskConsented || account.phone || !account.loginDisabled))) {
      throw createError('A family member account could not be verified.', 404, 'family_member_not_found');
    }
    if (deskConsented) {
      const consent = await models.FamilyMemberConsent.findOne({ where: {
        familySubscriptionId: family.id, familyMemberId: person.familyMemberId,
        scope: 'FAMILY_MEMBERSHIP', revokedAt: null,
      }, order: [['confirmedAt', 'DESC'], ['id', 'ASC']] });
      if (!consent || !String(consent.confirmationNote || '').trim()) {
        throw createError('Family member desk consent is missing.', 409, 'family_member_identity_incomplete');
      }
    }
    person.memberName = account.fullName;
    await require('./membership-audience.service').assertAudience(models, plan, person.userId);
    const existing = await models.MemberSubscription.findOne({ where: { userId: person.userId, branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } }, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
    if (existing) throw createError('A family member already has an active or pending subscription at this branch.', 409, 'member_subscription_exists');
  }

  const familyBaseMinor = calculateFamilyBaseMinor(familyPlan, option, memberCount);
  const memberPrices = [];
  for (const person of people) {
    const price = await require('./subscription.service').priceFirstPayment(models, plan, person.userId, branchId, { waiveJoiningFee });
    memberPrices.push({ ...person, joiningMinor: price.joiningMinor, waivedJoiningMinor: price.waivedJoiningMinor || 0, securityMinor: price.securityMinor, isNewMember: price.isNewMember });
  }
  const joiningMinor = memberPrices.reduce((sum, row) => sum + row.joiningMinor, 0);
  const waivedJoiningMinor = memberPrices.reduce((sum, row) => sum + row.waivedJoiningMinor, 0);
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
    ...(person.waivedJoiningMinor > 0 ? [{ type: 'JOINING_FEE', description: `Joining fee waived — slot ${person.slotNumber}`, quantity: 1, unitAmount: toMajorUnitsNumber(person.waivedJoiningMinor), amount: 0, waived: true, memberId: person.userId, memberName: person.memberName, slotNumber: person.slotNumber }] : []),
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
    joiningFeeWaived: waivedJoiningMinor > 0, waivedJoiningMinor: fromMinorUnits(waivedJoiningMinor), waiverReason: waivedJoiningMinor > 0 ? waiverReason : null,
    roster: people.map((person) => ({ familyMemberId: person.familyMemberId, userId: person.userId, slotNumber: person.slotNumber, state: person.state })),
    period: { startDate, endDate }, pricing, activation: required,
  };
  await req.tenantDb.sequelize.transaction(async (transaction) => {
    const currentFamily = await models.FamilySubscription.findOne({ where: { id: family.id, primaryUserId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!currentFamily) throw createError('Family changed before its quote was saved.', 409, 'stale_quote');
    const currentRoster = await FamilyMember.findAll({ where: { familySubscriptionId: family.id, state: { [Op.notIn]: RELEASED_FAMILY_MEMBER_STATES } }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const rosterNow = currentRoster.map((row) => ({ familyMemberId: row.id, userId: row.userId || row.contactlessMemberId, slotNumber: row.slotNumber, state: row.state }));
    if (JSON.stringify(rosterNow) !== JSON.stringify(snapshot.roster)) throw createError('Family roster changed before quote creation.', 409, 'stale_quote');
    await models.MembershipPriceQuote.create({ quoteId, userId: primaryUserId, memberId: primaryUserId, branchId, membershipPlanId: plan.id, pricingOptionId: option.id, membershipType: 'FAMILY', currency: branch.currency || 'PKR', amount: pricing.total, lines, pricingSnapshot: snapshot, expiresAt }, { transaction });
    await currentFamily.update({ quoteId, updatedBy: primaryUserId }, { transaction });
  });
  if (waivedJoiningMinor > 0) await require('./audit.service').record({ tenantDb: req.tenantDb, userId: callerId, branchId, req }, {
    action: 'payments.waive_joining_fee.quote', targetType: 'family_price_quote', targetId: quoteId,
    after: { familyId: family.id, familyPlanId: familyPlan.id, pricingOptionId: option.id, waivedAmount: toMajorUnitsNumber(waivedJoiningMinor), reason: waiverReason },
  });
  return { familyId: family.id, quoteId, expiresAt, branchId, familyPlanId: familyPlan.id, pricingOptionId: option.id, membershipType: 'FAMILY', currency: branch.currency || 'PKR', durationLabel: pricing.durationLabel, effectiveMonthly: pricing.effectiveMonthly, joiningFeeIncluded: joiningMinor > 0, joiningFeeWaived: waivedJoiningMinor > 0, lines, subtotal: pricing.subtotal, discountTotal: pricing.discountTotal, taxLine: pricing.taxLine, total: pricing.total, period: snapshot.period, memberCount, activation: required };
};

const sameDate = (left, right) => String(left instanceof Date ? left.toISOString() : left || '') === String(right instanceof Date ? right.toISOString() : right || '');
const sameRoster = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length
  && left.every((member, index) => {
    const expected = right[index];
    return expected && String(member.familyMemberId) === String(expected.familyMemberId)
      && String(member.userId) === String(expected.userId)
      && Number(member.slotNumber) === Number(expected.slotNumber)
      && member.state === expected.state;
  });

const checkout = async (req, { familyId, quoteId, idempotencyKey, collectionMethod = 'BANK_TRANSFER' } = {}) => {
  const models = req.tenantDb.models;
  const primaryUserId = req.user.id || req.user.sub;
  if (!['CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'POS'].includes(collectionMethod)) throw createError('Invalid family collection method.', 422, 'validation_failed');
  const key = String(idempotencyKey || '').trim();
  if (key.length < 8 || key.length > 128) throw createError('A valid idempotencyKey is required.', 400, 'validation_failed');
  const ownedFamily = await models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId }, attributes: ['id'] });
  if (ownedFamily) await require('./family-tenant-link.service').rememberFamilyRoster({
    tenantDb: req.tenantDb, organizationId: req.organizationId || req.tenantDb.organizationId, familyId: ownedFamily.id,
  });
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family) throw createError('Family not found.', 404, 'family_not_found');
    const quoteRow = await models.MembershipPriceQuote.findOne({ where: { quoteId, userId: primaryUserId, memberId: primaryUserId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (family.paymentId && quoteRow?.idempotencyKey === key) {
      const [payment, invoice] = await Promise.all([
        models.Payment.findOne({ where: { id: family.paymentId, referenceEntityId: { [Op.ne]: null } }, order: [['id', 'ASC']], transaction }),
        models.Invoice.findOne({ where: { id: family.invoiceId }, order: [['id', 'ASC']], transaction }),
      ]);
      const links = await models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction });
      const subscriptionIds = links.map((row) => row.memberSubscriptionId).filter(Boolean);
      const subscriptions = subscriptionIds.length
        ? await models.MemberSubscription.findAll({ where: { id: { [Op.in]: subscriptionIds } }, order: [['id', 'ASC']], transaction })
        : [];
      const primaryLink = links.find((row) => Number(row.slotNumber) === 1);
      const primary = subscriptions.find((row) => row.id === primaryLink?.memberSubscriptionId) || null;
      return { replay: true, family, payment, invoice, primary, subscriptions, activation: quoteRow.pricingSnapshot?.activation || null };
    }
    if (family.status !== 'PENDING' || family.paymentId || !quoteRow || family.quoteId !== quoteId || quoteRow.consumedAt || new Date(quoteRow.expiresAt) <= new Date()) {
      throw createError('This family quote expired or no longer matches the current roster or price.', 409, 'stale_quote');
    }
    if (quoteRow.idempotencyKey && quoteRow.idempotencyKey !== key) throw createError('This family quote has already been applied.', 409, 'stale_quote');
    const snapshot = quoteRow.pricingSnapshot || {};
    const roster = await models.FamilyMember.findAll({ where: { familySubscriptionId: family.id, state: { [Op.notIn]: RELEASED_FAMILY_MEMBER_STATES } }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const notReady = roster.filter((row) => Number(row.slotNumber) !== 1 && !['ACCEPTED', 'DESK_CONSENTED'].includes(row.state));
    if (notReady.length) {
      const error = createError('Every family member must accept or provide desk consent before checkout.', 409, 'family_members_not_ready');
      error.data = { familyId: family.id, slots: notReady.map((row) => ({ slotNumber: row.slotNumber, state: row.state })) };
      throw error;
    }
    const familyPlan = await models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const option = familyPlan && await models.MembershipPricingOption.findByPk(familyPlan.pricingOptionId, { transaction });
    const plan = option && await models.MembershipPlan.findByPk(option.membershipPlanId, { transaction });
    if (option) planAvailability.assertPricingOptionAvailable(option);
    if (plan) planAvailability.assertPlanAvailable(plan);
    const branch = await models.Branch.findOne({ where: { id: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
    if (!familyPlan || !option || option.membershipType !== 'FAMILY' || !plan || !branch || snapshot.familyPlanId !== familyPlan.id || !sameDate(snapshot.familyPlanUpdatedAt, familyPlan.updatedAt)
      || !sameDate(snapshot.pricingOptionUpdatedAt, option.updatedAt) || !sameDate(snapshot.membershipPlanUpdatedAt, plan.updatedAt)) {
      throw createError('Family pricing changed since the quote was created.', 409, 'stale_quote');
    }
    const rosterSnapshot = roster.map((row) => ({ familyMemberId: row.id, userId: row.userId || row.contactlessMemberId, slotNumber: row.slotNumber, state: row.state }));
    if (!sameRoster(rosterSnapshot, snapshot.roster)) throw createError('Family roster changed since the quote was created.', 409, 'stale_quote');
    const expectedCount = roster.length;
    const activation = activationRequirement(familyPlan, expectedCount);
    if (!activation.canActivate || !validSlots(rosterSnapshot.map((row) => ({ slotNumber: row.slotNumber })), activation.maximumMembers)) {
      throw createError('The family roster does not meet its activation requirement.', 409, 'family_minimum_not_met');
    }
    const { User } = require('../models/platform');
    for (const member of roster) {
      const memberUserId = member.userId || member.contactlessMemberId;
      const account = await User.findByPk(memberUserId, { attributes: ['id', 'fullName', 'contactless', 'loginDisabled', 'phone'] });
      if (!account || account.loginDisabled && member.state !== 'DESK_CONSENTED' || account.contactless !== (member.state === 'DESK_CONSENTED')
        || (member.state === 'DESK_CONSENTED' && account.phone)) throw createError('Family member identity changed since quote.', 409, 'stale_quote');
      await require('./membership-audience.service').assertAudience(models, plan, memberUserId, { transaction });
      const overlap = await models.MemberSubscription.findOne({ where: { userId: memberUserId, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } }, order: [['createdAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
      if (overlap) throw createError('A family member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
      if (member.state === 'DESK_CONSENTED') {
        const consent = await models.FamilyMemberConsent.findOne({ where: { familySubscriptionId: family.id, familyMemberId: member.id, scope: 'FAMILY_MEMBERSHIP', revokedAt: null }, order: [['confirmedAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
        if (!consent || !consent.confirmationNote || consent.confirmationNote.trim().length < 10) throw createError('Family member desk consent is missing.', 409, 'family_member_identity_incomplete');
      }
    }
    const today = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
    if (String(snapshot.period?.startDate) !== today || Number(quoteRow.amount) !== Number(snapshot.pricing?.total)) throw createError('Family quote period or total changed.', 409, 'stale_quote');
    const endDate = String(snapshot.period.endDate);
    const now = new Date();
    const shares = splitMinorUnits(toMinorUnits(snapshot.familyBase), roster.length);
    const subscriptionRows = [];
    for (const member of roster) {
      const userId = member.userId || member.contactlessMemberId;
      await models.MemberProfile.findOrCreate({ where: { userId }, defaults: { userId }, transaction });
      await require('./user-gender.service').snapshotTenantGender(req.tenantDb, userId, transaction);
      const subscription = await models.MemberSubscription.create({
        userId, branchId: family.branchId, membershipPlanId: plan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
        startDate: today, endDate, status: 'PENDING', autoRenew: false, qrCode: null, subscribedAt: now,
        remainingVisits: plan.visitLimit ?? null, sourceChannel: 'ONLINE', createdBy: primaryUserId,
        createdByRole: member.slotNumber === 1 ? 'MEMBER' : 'FAMILY', newMemberRequest: false, gymGender: null,
      }, { transaction });
      await member.update({ memberSubscriptionId: subscription.id }, { transaction });
      subscriptionRows.push({ member, subscription });
    }
    const primary = subscriptionRows.find((row) => row.member.slotNumber === 1)?.subscription;
    if (!primary) throw createError('Payer subscription is missing.', 409, 'family_primary_subscription_missing');
    const businessDate = await require('./ledger.service').stampBusinessDate({ models }, family.branchId, now, { transaction });
    const payment = await models.Payment.create({
      userId: primaryUserId, paymentFor: 'MEMBERSHIP', referenceEntityId: primary.id, branchId: family.branchId,
      method: collectionMethod, amount: quoteRow.amount, currency: quoteRow.currency, status: 'PENDING', businessDate,
      periodStartDate: today, periodEndDate: endDate, expiresAt: require('./payment.service').memberPaymentExpiresAt(now),
    }, { transaction });
    const dueDate = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const invoiceNo = await require('./invoice-sequence.service').getNextInvoiceNumber(models.Invoice.sequelize, family.branchId, transaction);
    const invoice = await models.Invoice.create({
      userId: primaryUserId, invoiceNo, invoiceType: 'MEMBERSHIP', referenceEntityId: primary.id, branchId: family.branchId,
      subtotal: snapshot.pricing.subtotal, discountAmount: snapshot.pricing.discountTotal, taxAmount: snapshot.pricing.taxLine?.amount || 0,
      totalAmount: quoteRow.amount, dueDate, status: 'ISSUED',
    }, { transaction });
    for (const line of quoteRow.lines || []) {
      await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: quoteRow.currency, snapshot: line }, { transaction });
    }
    for (const { member, subscription } of subscriptionRows) {
      const memberLines = (quoteRow.lines || []).filter((line) => line.slotNumber === member.slotNumber);
      const share = fromMinorUnits(shares[roster.indexOf(member)]);
      await models.MembershipPricingSnapshot.create({
        subscriptionId: subscription.id, paymentId: payment.id, invoiceId: invoice.id, quoteId: quoteRow.quoteId,
        pricingOptionId: option.id, membershipType: 'FAMILY', durationUnit: option.durationUnit, durationValue: option.durationValue,
        audience: plan.audience || 'EVERYONE', unitAmount: share, effectiveMonthly: snapshot.pricing.effectiveMonthly,
        joiningFeeIncluded: memberLines.some((line) => line.type === 'JOINING_FEE'), lines: memberLines, currency: quoteRow.currency,
      }, { transaction });
    }
    await family.update({
      quoteId, paymentId: payment.id, invoiceId: invoice.id, priceSnapshot: snapshot, updatedBy: primaryUserId,
    }, { transaction });
    await quoteRow.update({ consumedAt: now, idempotencyKey: key }, { transaction });
    return { replay: false, family, primary, payment, invoice, subscriptionRows, businessId: branch.businessId };
  });

  const linkRows = result.replay
    ? (result.subscriptions || []).map((subscription) => ({ userId: subscription.userId, organizationId: req.tenantDb.organizationId, familyId: result.family.id }))
    : result.subscriptionRows.map(({ subscription }) => ({ userId: subscription.userId, organizationId: req.tenantDb.organizationId, familyId: result.family.id }));
  await require('./family-tenant-link.service').rememberMany(linkRows);
  const responseBranch = await models.Branch.findByPk(result.family.branchId, { attributes: ['id', 'businessId'] });
  const familyResponse = { ...result.family.get({ plain: true }), organizationId: req.tenantDb.organizationId, businessId: responseBranch?.businessId || result.businessId || null, branchId: result.family.branchId };
  if (result.replay) {
    if (!result.payment || !result.invoice || !result.primary) throw createError('Family checkout could not be replayed.', 409, 'stale_quote');
    const invoice = { ...result.invoice.get({ plain: true }), lines: await models.InvoiceLine.findAll({ where: { invoiceId: result.invoice.id }, order: [['id', 'ASC']] }) };
    return {
      family: familyResponse, primarySubscription: result.primary, subscription: result.primary, qrCode: result.primary.qrCode,
      subscriptions: result.subscriptions.map((subscription) => ({ familyMemberId: null, memberSubscriptionId: subscription.id, userId: subscription.userId, status: subscription.status, qrReady: Boolean(subscription.qrCode) })),
      payment: result.payment, invoice,
      ...(result.payment.method === 'BANK_TRANSFER' ? { bankInstructions: require('../config/billing.config').getBankTransferInstructions(result.payment.currency) } : {}),
      activation: { ...(result.activation || {}), status: 'PENDING_PAYMENT', paymentVerified: false },
    };
  }
  const { UserGymMembership, GymListing } = require('../models/platform');
  const listing = result.businessId ? await GymListing.findByPk(result.businessId, { attributes: ['id', 'name', 'organizationId'] }) : null;
  if (listing && listing.organizationId === req.tenantDb.organizationId) {
    for (const { member, subscription } of result.subscriptionRows) {
      await UserGymMembership.create({ userId: subscription.userId, organizationId: req.tenantDb.organizationId, businessId: listing.id, branchId: result.family.branchId, subscriptionId: subscription.id, businessName: listing.name, planName: (await models.MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['name'] }))?.name || 'Family membership', startDate: subscription.startDate, endDate: subscription.endDate, status: 'PENDING' });
      await require('./notifications.service').createNotification({ userId: subscription.userId, role: 'traveler', type: 'family_payment_pending', title: 'Family membership payment pending', message: 'The family membership is waiting for payment verification.', deepLink: `/traveler/families/${result.family.id}?businessId=${encodeURIComponent(listing.id)}&branchId=${encodeURIComponent(result.family.branchId)}`, metadata: { event: 'family_payment_pending', familyId: result.family.id, familyMemberId: member.id, memberSubscriptionId: subscription.id, paymentId: result.payment.id, organizationId: req.tenantDb.organizationId, businessId: listing.id, branchId: result.family.branchId, occurredAt: new Date().toISOString() } }).catch(() => {});
    }
  }
  const invoice = { ...result.invoice.get({ plain: true }), lines: await models.InvoiceLine.findAll({ where: { invoiceId: result.invoice.id }, order: [['id', 'ASC']] }) };
  return {
    family: familyResponse,
    primarySubscription: result.primary,
    subscription: result.primary,
    qrCode: result.primary.qrCode,
    subscriptions: result.subscriptionRows.map(({ member, subscription }) => ({ familyMemberId: member.id, memberSubscriptionId: subscription.id, userId: subscription.userId, status: subscription.status, qrReady: Boolean(subscription.qrCode) })),
    payment: result.payment,
    invoice,
    ...(result.payment.method === 'BANK_TRANSFER' ? { bankInstructions: require('../config/billing.config').getBankTransferInstructions(result.payment.currency) } : {}),
    activation: { ...(result.family.priceSnapshot?.activation || {}), status: 'PENDING_PAYMENT', paymentVerified: false },
  };
};

module.exports = { findPricingRule, calculateFamilyBaseMinor, splitMinorUnits, activationRequirement, validSlots, sameRoster, RELEASED_FAMILY_MEMBER_STATES, isReleasedFamilyMemberState, quote, checkout };
