const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const dateText = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));
const dateOrdinal = (value) => {
  const text = dateText(value);
  const date = new Date(`${text}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : Math.floor(date.getTime() / 86400000);
};

const quoteAddMember = async (req, familyId, input = {}) => {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, MembershipPricingOption, MembershipPlan, MemberSubscription } = req.tenantDb.models;
  const slotNumber = Number(input.slotNumber);
  if (!Number.isInteger(slotNumber) || slotNumber < 2 || !['EXISTING_USER', 'CONTACTLESS'].includes(input.identityType)
    || !['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'].includes(input.relationship)) {
    throw createError('Member add quote fields are invalid.', 422, 'validation_failed');
  }
  const family = await FamilySubscription.findOne({ where: { id: familyId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!family) throw createError('Only an active family can add a member.', 409, 'family_not_active');
  const plan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = plan && await MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || !option || !membershipPlan) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  const maximum = Number(plan.maxMembers || plan.capacity);
  if (slotNumber > maximum) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const roster = await FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
  const slot = roster.find((row) => Number(row.slotNumber) === slotNumber);
  if (input.identityType === 'CONTACTLESS') {
    if (!input.contactlessMember || !String(input.contactlessMember.fullName || '').trim() || input.contactlessMember.noContact !== true
      || input.contactlessMember.email || input.contactlessMember.phone || !input.deskConsent
      || input.deskConsent.confirmed !== true || String(input.deskConsent.note || '').trim().length < 10) {
      throw createError('A contactless identity and desk consent are required.', 422, 'desk_consent_required');
    }
  }
  if (!slot || !['ACCEPTED', 'DESK_CONSENTED'].includes(slot.state)) {
    const error = createError('The member must accept the invitation or provide desk consent before a quote.', 409, 'family_members_not_ready');
    error.data = { familyId: family.id, slots: [{ slotNumber, state: slot?.state || 'EMPTY' }] };
    throw error;
  }
  if (String(slot.relationship) !== String(input.relationship)) throw createError('The relationship does not match the family slot.', 409, 'stale_quote');
  let memberId;
  if (input.identityType === 'EXISTING_USER') {
    const email = String(input.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw createError('A verified email is required.', 422, 'validation_failed');
    const { User } = require('../models/platform');
    const account = await User.findOne({
      where: { [Op.and]: [User.sequelize.where(User.sequelize.fn('LOWER', User.sequelize.col('email')), email), { isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE' }] },
      attributes: ['id', 'fullName'], order: [['id', 'ASC']],
    });
    if (!account || String(slot.userId) !== String(account.id)) {
      const error = createError('The verified account has not accepted an invitation for this family slot.', 409, 'family_members_not_ready');
      error.data = { familyId: family.id, slots: [{ slotNumber, state: slot.state }] };
      throw error;
    }
    memberId = account.id;
  } else {
    const consent = slot.state === 'DESK_CONSENTED' && slot.contactlessMemberId
      ? await req.tenantDb.models.FamilyMemberConsent.findOne({
        where: { familySubscriptionId: family.id, familyMemberId: slot.id, contactlessMemberId: slot.contactlessMemberId, scope: 'FAMILY_MEMBERSHIP', revokedAt: null },
        order: [['confirmedAt', 'DESC'], ['id', 'ASC']],
      })
      : null;
    if (!consent || String(consent.confirmationNote || '').trim().length < 10) {
      throw createError('Recorded desk consent is required for a contactless member.', 409, 'desk_consent_required');
    }
    memberId = slot.contactlessMemberId;
  }
  const existingMembers = roster.filter((row) => ['ACTIVE', 'FROZEN'].includes(row.state) && row.memberSubscriptionId);
  const assertAudience = require('./membership-audience.service').assertAudience;
  const currentMemberIds = existingMembers
    .map((row) => row.userId || row.contactlessMemberId).filter(Boolean);
  for (const currentMemberId of new Set([...currentMemberIds, memberId])) {
    await assertAudience(req.tenantDb.models, membershipPlan, currentMemberId);
  }
  const overlap = await MemberSubscription.findOne({
    where: { userId: memberId, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
    order: [['createdAt', 'DESC'], ['id', 'ASC']],
  });
  if (overlap) throw createError('This member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
  const activeCount = existingMembers.length;
  if (activeCount >= maximum) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const primarySlot = roster.find((row) => Number(row.slotNumber) === 1);
  const primary = primarySlot?.memberSubscriptionId && await MemberSubscription.findOne({ where: { id: primarySlot.memberSubscriptionId, userId: family.primaryUserId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!primary) throw createError('The primary family subscription is not active.', 409, 'family_primary_subscription_missing');
  const today = require('./ledger.service').computeBusinessDate(new Date(), (await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['timezone'] }))?.timezone);
  const start = dateOrdinal(primary.startDate);
  const end = dateOrdinal(primary.endDate);
  const current = dateOrdinal(today);
  if (start === null || end === null || current === null || end < current || end < start) throw createError('The family subscription period cannot be quoted.', 409, 'family_period_unavailable');
  const totalDays = end - start + 1;
  const remainingDays = end - current + 1;
  const pricing = require('./family-purchase.service');
  const currentBase = pricing.calculateFamilyBaseMinor(plan, option, activeCount);
  const nextBase = pricing.calculateFamilyBaseMinor(plan, option, activeCount + 1);
  if (nextBase < currentBase) throw createError('Adding this member lowers the configured package price and needs staff review.', 409, 'family_price_adjustment_required');
  const membershipMinor = nextBase - currentBase;
  const proratedMinor = Math.floor((membershipMinor * remainingDays + Math.floor(totalDays / 2)) / totalDays);
  const firstPayment = await require('./subscription.service').priceFirstPayment(req.tenantDb.models, membershipPlan, memberId, family.branchId);
  const { User } = require('../models/platform');
  const user = await User.findByPk(memberId, { attributes: ['id', 'fullName'] });
  const discountRules = await req.tenantDb.models.MembershipPricingDiscountRule.findAll({
    where: { pricingOptionId: option.id, status: 'ACTIVE' }, order: [['id', 'ASC']],
  });
  const discountCandidates = discountRules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value }));
  const calculator = require('./membership-pricing.service');
  const computed = calculator.calculateQuote({
    option: { ...option.get({ plain: true }), price: proratedMinor / 100, currency: (await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['currency'] }))?.currency || 'PKR' },
    joiningFeeMinor: firstPayment.joiningMinor, joiningFeeIncluded: firstPayment.joiningMinor > 0,
    securityDepositMinor: firstPayment.securityMinor,
    discountCandidates,
    maxDiscountMinor: option.maxDiscountAmount == null ? null : require('../utils/money.utils').toMinorUnits(option.maxDiscountAmount),
  });
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const canViewName = req.grants?.has('members.pii.view') === true;
  const member = { familyMemberId: slot.id, slotNumber, displayName: canViewName ? user?.fullName || null : null, relationship: input.relationship };
  const period = { startDate: today, endDate: dateText(primary.endDate) };
  const lines = computed.lines.map((line) => ({
    type: line.type, description: line.description, quantity: line.quantity, unitAmount: line.unitAmount,
    amount: line.amount, ...(line.metadata ? { metadata: line.metadata } : {}), memberName: member.displayName, slotNumber,
  }));
  const snapshot = {
    operation: 'FAMILY_MEMBER_ADD', familyId: family.id, familyMemberId: slot.id, memberId, slotNumber,
    familyPlanId: plan.id, familyPlanUpdatedAt: plan.updatedAt, pricingOptionUpdatedAt: option.updatedAt,
    membershipPlanUpdatedAt: membershipPlan.updatedAt, primarySubscriptionId: primary.id,
    memberCount: activeCount, period, membershipMinor, proratedMinor, amountDelta: computed.total,
  };
  await req.tenantDb.models.MembershipPriceQuote.create({
    quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId,
    membershipPlanId: membershipPlan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
    currency: computed.currency, amount: computed.total, lines, pricingSnapshot: snapshot, expiresAt,
  });
  return {
    quoteId, expiresAt, member, period, lines, amountDelta: computed.total, total: computed.total,
    currency: computed.currency,
    allowedActions: {
      apply: { allowed: req.grants?.has('members.create.direct') === true, reasonCode: req.grants?.has('members.create.direct') ? null : 'permission_denied' },
      request: { allowed: req.grants?.has('members.create') === true, reasonCode: req.grants?.has('members.create') ? null : 'permission_denied' },
    },
  };
};

const removalContext = async (req, familyId, familyMemberId) => {
  const { FamilySubscription, FamilyMember, MemberSubscription } = req.tenantDb.models;
  const family = await FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  const member = family && await FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']] });
  if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
  if (Number(member.slotNumber) === 1) throw createError('The primary family member cannot be removed.', 409, 'primary_member');
  if (family.status !== 'ACTIVE') throw createError('Only active family members can be removed.', 409, 'family_not_active');
  const subscription = member.memberSubscriptionId && await MemberSubscription.findOne({ where: { id: member.memberSubscriptionId, userId: member.userId || member.contactlessMemberId, branchId: family.branchId }, order: [['id', 'ASC']] });
  if (!subscription || subscription.status !== 'ACTIVE' || member.state !== 'ACTIVE') throw createError('Family member subscription is not active.', 409, 'member_not_active');
  return { family, member, subscription };
};

const previewRemove = async (req, familyId, familyMemberId) => {
  const { family, member, subscription } = await removalContext(req, familyId, familyMemberId);
  const userId = member.userId || member.contactlessMemberId;
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['id', 'fullName'] });
  return {
    member: {
      familyMemberId: member.id, slotNumber: member.slotNumber, displayName: req.grants?.has('members.pii.view') ? user?.fullName || null : null,
      relationship: member.relationship, state: member.state, status: subscription.status, memberSubscriptionId: subscription.id,
    },
    period: { startDate: subscription.startDate, endDate: subscription.endDate },
    lines: [], amountDelta: 0,
    refundPolicy: { automaticRefund: false, path: 'existing_staff_refund_path', paymentId: family.paymentId },
    allowedActions: { remove: { allowed: true, reasonCode: null } },
  };
};

const removeMember = async (req, familyId, familyMemberId, { reason, idempotencyKey } = {}) => {
  const cleanReason = String(reason || '').trim();
  const key = String(idempotencyKey || '').trim();
  if (cleanReason.length < 10 || cleanReason.length > 500) throw createError('A 10 to 500 character reason is required.', 422, 'validation_failed');
  if (key.length < 8 || key.length > 128) throw createError('A valid idempotencyKey is required.', 422, 'validation_failed');
  const actorUserId = req.user.id || req.user.sub;
  return req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
    const priorEvent = await req.tenantDb.models.FamilyRosterEvent.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, action: 'MEMBER_REMOVED' },
      order: [['occurredAt', 'DESC'], ['id', 'ASC']], transaction,
    });
    if (member.state === 'REMOVED' && priorEvent?.priceImpactSnapshot?.idempotencyKey === key) {
      return { replay: true, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: member.memberSubscriptionId, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
    }
    if (Number(member.slotNumber) === 1) throw createError('The primary family member cannot be removed.', 409, 'primary_member');
    if (family.status !== 'ACTIVE') throw createError('Only active family members can be removed.', 409, 'family_not_active');
    if (member.state !== 'ACTIVE' || !member.memberSubscriptionId) throw createError('Family member subscription is not active.', 409, 'member_not_active');
    const subscription = await req.tenantDb.models.MemberSubscription.findOne({
      where: { id: member.memberSubscriptionId, userId: member.userId || member.contactlessMemberId, branchId: family.branchId },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!subscription || subscription.status !== 'ACTIVE') throw createError('Family member subscription is not active.', 409, 'member_not_active');
    const now = new Date();
    await subscription.update({ status: 'CANCELLED', cancelledAt: now, qrCode: null }, { transaction });
    await member.update({ state: 'REMOVED', removedAt: now, updatedBy: actorUserId }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: family.id, familyMemberId: member.id, actorUserId, action: 'MEMBER_REMOVED', reason: cleanReason,
      oldMemberSubscriptionId: subscription.id, occurredAt: now,
      priceImpactSnapshot: { amountDelta: 0, paymentId: family.paymentId, invoiceId: family.invoiceId, idempotencyKey: key },
    }, { transaction });
    return { replay: false, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: subscription.id, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
  });
};

module.exports = { quoteAddMember, previewRemove, removeMember };
