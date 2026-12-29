const { createError } = require('../utils/response.utils');
const crypto = require('crypto');

// Quote, family priceSnapshot, and invoice line records keep their full internal
// names. Only serialize a caller-specific redacted copy when branch PII is absent.
const redactMemberNames = (value, grants) => {
  if (grants?.has('members.pii.view')) return value;
  if (value == null || typeof value !== 'object') return value;
  if (value instanceof Date) return value;
  if (typeof value.get === 'function') value = value.get({ plain: true });
  if (Array.isArray(value)) return value.map((item) => redactMemberNames(item, grants));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === 'memberName' ? null : redactMemberNames(item, grants),
  ]));
};

const quote = async (req, input = {}) => {
  const { FamilySubscription, FamilyMember, FamilyMembershipPlan, Branch } = req.tenantDb.models;
  const branchId = input.branchId || req.branchId;
  if (input.waiveJoiningFee !== undefined && typeof input.waiveJoiningFee !== 'boolean') throw createError('waiveJoiningFee must be a boolean.', 422, 'validation_failed');
  if (input.waiveJoiningFee === true) {
    if (!req.grants?.has('payments.waive_joining_fee')) throw createError('You do not have permission to waive the family joining fee.', 403, 'permission_denied');
    require('./joining-fee-waiver.service').validateReason(input.waiverReason);
  } else if (input.waiverReason != null && String(input.waiverReason).trim()) throw createError('waiverReason requires waiveJoiningFee:true.', 422, 'validation_failed');
  let family;
  if (input.familyId) {
    family = await FamilySubscription.findOne({ where: { id: input.familyId, branchId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
    if (!family) throw createError('Family draft not found at this branch.', 404, 'family_not_found');
  } else {
    if (!input.primaryMemberId || !input.familyPlanId || !branchId) throw createError('familyPlanId, branchId and primaryMemberId are required for a new staff family quote.', 422, 'validation_failed');
    const plan = await FamilyMembershipPlan.findOne({ where: { id: input.familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    if (!plan || !branch) throw createError('Family plan not found at this branch.', 404, 'family_plan_not_found');
    if (input.members !== undefined && !Array.isArray(input.members)) throw createError('members must be an array.', 422, 'validation_failed');
    const requestedMembers = input.members || [];
    const familyPurchase = require('./family-purchase.service');
    const memberCount = requestedMembers.length + 1;
    const minimum = Number(plan.minMembers || plan.capacity);
    const maximum = Number(plan.maxMembers || plan.capacity);
    if (memberCount > maximum || memberCount < minimum || (!plan.allowUnderfilledActivation && memberCount !== maximum)) {
      throw createError('The initial roster must satisfy the family plan member limits.', 409, 'family_minimum_not_met');
    }
    const pricingOption = await require('./plan-availability.service').getPricingOption(req.tenantDb.models, input.pricingOptionId || plan.pricingOptionId);
    if (pricingOption.membershipType !== 'FAMILY' || pricingOption.id !== plan.pricingOptionId) throw createError('An active FAMILY pricing option is required.', 422, 'family_pricing_option_required');
    const membershipPlan = await require('./plan-availability.service').getPlan(req.tenantDb.models, pricingOption.membershipPlanId);
    if (input.concession) {
      if (!req.grants?.has('subscriptions.discount.apply')) throw createError('You do not have permission to apply a family concession.', 403, 'permission_denied');
      if (!String(input.concession.reason || '').trim() || String(input.concession.reason).trim().length > 500) throw createError('A reason is required for a manual concession.', 422, 'manual_concession_reason_required');
      if (!['PERCENT', 'FIXED_AMOUNT'].includes(input.concession.type) || !Number.isFinite(Number(input.concession.value)) || Number(input.concession.value) < 0 || (input.concession.type === 'PERCENT' && Number(input.concession.value) > 100)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    }
    familyPurchase.calculateFamilyBaseMinor(plan, pricingOption, memberCount);
    const slots = new Set();
    const { User } = require('../models/platform');
    const primary = await User.findByPk(input.primaryMemberId, { attributes: ['id', 'status', 'contactless', 'loginDisabled'] });
    if (!primary || primary.status !== 'ACTIVE' || primary.contactless || primary.loginDisabled) throw createError('Primary member account is unavailable.', 404, 'family_primary_member_not_found');
    const validatedAccounts = [primary];
    for (const member of requestedMembers) {
      const slotNumber = Number(member?.slotNumber);
      if (!Number.isInteger(slotNumber) || slotNumber < 2 || slotNumber > maximum || slots.has(slotNumber)) throw createError('Family member slots must be unique integers within the plan capacity.', 422, 'validation_failed');
      slots.add(slotNumber);
      if (!['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'].includes(member.relationship)) throw createError('A valid family relationship is required.', 422, 'validation_failed');
      if (member.identityType === 'EXISTING_USER') {
        const email = String(member.email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw createError('Invitation fields are invalid.', 422, 'validation_failed');
        const account = await User.findOne({ where: { email, isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE' }, attributes: ['id', 'status', 'contactless', 'loginDisabled', 'fullName'] });
        if (!account) throw createError('No active account with that verified email was found.', 404, 'verified_email_not_found');
        validatedAccounts.push(account);
      } else if (member.identityType === 'CONTACTLESS') {
        const name = String(member.contactlessMember?.fullName || '').trim();
        const note = String(member.deskConsent?.note || '').trim();
        if (!req.grants?.has('members.create.direct')) throw createError('Contactless family members require the direct reception tier.', 403, 'permission_denied');
        if (!name || name.length > 100 || member.contactlessMember?.noContact !== true || member.contactlessMember?.email || member.contactlessMember?.phone) throw createError('Contactless member fields are invalid.', 422, 'contactless_identity_incomplete');
        if (member.deskConsent?.confirmed !== true || note.length < 10 || note.length > 500) throw createError('In-person family desk consent is required.', 422, 'desk_consent_note_required');
        const audience = plan.audience || 'EVERYONE';
        const gender = require('./membership-audience.service').normalizeGender(member.contactlessMember.gender);
        if (audience !== 'EVERYONE' && (!gender || audience !== gender)) throw createError('This member does not match the plan audience.', 409, gender ? 'plan_audience_mismatch' : 'profile_gender_required');
        if (!require('./member-gender-scope.service').allows(req.grants?.genderScope || 'BOTH', gender)) throw createError('Family member is outside the caller gender scope.', 404, 'family_member_not_found');
      } else throw createError('identityType must be EXISTING_USER or CONTACTLESS.', 422, 'validation_failed');
    }
    const uniqueAccountIds = [...new Set(validatedAccounts.map((account) => account.id))];
    if (uniqueAccountIds.length !== validatedAccounts.length) throw createError('A family member may occupy only one slot.', 409, 'family_member_duplicate');
    for (const account of validatedAccounts) {
      await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, account.id);
      const existing = await req.tenantDb.models.MemberSubscription.findOne({ where: { userId: account.id, branchId, status: { [require('sequelize').Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } }, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
      if (existing) throw createError('A family member already has an active or pending subscription at this branch.', 409, 'member_subscription_exists');
    }
    const familyId = crypto.randomUUID();
    await require('./family-tenant-link.service').remember({
      userId: primary.id, organizationId: req.organizationId || req.tenantDb.organizationId, familyId,
    });
    family = await req.tenantDb.sequelize.transaction(async (transaction) => {
      const created = await FamilySubscription.create({ id: familyId, branchId, familyPlanId: plan.id, primaryUserId: primary.id, payerUserId: primary.id, status: 'PENDING', priceSnapshot: {}, createdBy: req.user.id || req.user.sub, updatedBy: req.user.id || req.user.sub }, { transaction });
      await FamilyMember.create({ familySubscriptionId: created.id, branchId, slotNumber: 1, userId: primary.id, relationship: 'PRIMARY', state: 'ACCEPTED', acceptedAt: new Date(), createdBy: req.user.id || req.user.sub, updatedBy: req.user.id || req.user.sub }, { transaction });
      return created;
    });
  }
  try {
    await require('./family-tenant-link.service').rememberFamilyRoster({
      tenantDb: req.tenantDb, organizationId: req.organizationId || req.tenantDb.organizationId, familyId: family.id,
    });
  if (input.members !== undefined && !Array.isArray(input.members)) throw createError('members must be an array.', 422, 'validation_failed');
  const seenSlots = new Set();
  for (const member of input.members || []) {
    if (!member || !Number.isInteger(Number(member.slotNumber)) || Number(member.slotNumber) < 2 || seenSlots.has(Number(member.slotNumber))) {
      throw createError('Family member slots must be unique integers beginning at 2.', 422, 'validation_failed');
    }
    seenSlots.add(Number(member.slotNumber));
    const existingSlot = await FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: Number(member.slotNumber) }, order: [['id', 'ASC']] });
    if (existingSlot && !require('./family-purchase.service').isReleasedFamilyMemberState(existingSlot.state)) continue;
    if (member.identityType === 'EXISTING_USER') {
      if (!member.email || !['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'].includes(member.relationship)) throw createError('Verified email and relationship are required for an account invitation.', 422, 'validation_failed');
      await require('./family-invitation.service').invite({ ...req, user: { ...req.user, id: family.primaryUserId } }, family.id, { slotNumber: Number(member.slotNumber), email: member.email, relationship: member.relationship });
    } else if (member.identityType === 'CONTACTLESS') {
      if (!req.grants?.has('members.create.direct')) throw createError('Contactless family members require the direct reception tier.', 403, 'permission_denied');
      await require('./family-invitation.service').addDeskMember(req, family.id, {
        ...member, branchId: family.branchId, slotNumber: Number(member.slotNumber),
      }, req.user.id || req.user.sub);
    } else throw createError('identityType must be EXISTING_USER or CONTACTLESS.', 422, 'validation_failed');
  }
  const result = await require('./family-purchase.service').quote(req, {
    familyId: family.id, pricingOptionId: input.pricingOptionId, concession: input.concession, staffContext: true,
    waiveJoiningFee: input.waiveJoiningFee === undefined ? false : input.waiveJoiningFee, waiverReason: input.waiverReason,
  });
  const canApply = req.grants?.has('members.create.direct') === true;
  const canRequest = req.grants?.has('members.create') === true;
  return {
    ...redactMemberNames(result, req.grants),
    familyId: family.id,
    allowedActions: {
      apply: { allowed: canApply, reasonCode: canApply ? null : 'permission_denied' },
      request: { allowed: canRequest, reasonCode: canRequest ? null : 'permission_denied' },
    },
  };
  } catch (err) {
    if (family && !err.data && !err.details) {
      const roster = await FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
      err.data = { familyId: family.id, slots: roster.filter((row) => row.slotNumber !== 1 && !require('./family-purchase.service').isReleasedFamilyMemberState(row.state)).map((row) => ({ slotNumber: row.slotNumber, state: row.state })) };
    }
    throw err;
  }
};

const checkout = async (req, input = {}) => {
  if (typeof input.paymentCollected !== 'undefined' && typeof input.paymentCollected !== 'boolean') throw createError('paymentCollected must be a boolean.', 422, 'validation_failed');
  const method = input.collectionMethod || 'BANK_TRANSFER';
  if (!['CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'POS'].includes(method)) throw createError('Invalid family collection method.', 422, 'validation_failed');
  const quote = await req.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: input.quoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
  const familyId = quote?.pricingSnapshot?.familyId;
  const family = familyId && await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, branchId: req.branchId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
  if (!quote || !family) throw createError('Family quote not found at this branch.', 404, 'family_quote_not_found');
  if (input.paymentCollected === true && !req.grants?.has('payments.record.direct')) throw createError('Direct payment recording permission is required.', 403, 'permission_denied');
  const checkoutRequest = { ...req, user: { ...req.user, id: family.primaryUserId } };
  const result = await require('./family-purchase.service').checkout(checkoutRequest, {
    familyId: family.id, quoteId: input.quoteId, idempotencyKey: input.idempotencyKey, collectionMethod: method,
  });
  if (input.paymentCollected === true) {
    await require('./payment.service').collectionAction(req.tenantDb, [result.payment.id], req.user.id || req.user.sub, method);
    result.payment = await req.tenantDb.models.Payment.findByPk(result.payment.id);
    delete result.bankInstructions;
  }
  result.payment = await require('./payment.service').withJoiningFeeWaiverContract(req.tenantDb, result.payment, {
    record: req.grants?.has('payments.record') === true,
    verify: req.grants?.has('payments.verify') === true,
    waiveJoiningFee: req.grants?.has('payments.waive_joining_fee') === true,
  });
  return redactMemberNames(result, req.grants);
};

const discardDraft = async (req, familyId) => {
  const { FamilySubscription, FamilyMember, FamilyInvitation, FamilyRosterEvent, Invoice, Payment } = req.tenantDb.models;
  const actorUserId = req.user.id || req.user.sub;
  return req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await FamilySubscription.findByPk(familyId, { transaction, lock: transaction.LOCK?.UPDATE });
    if (!family) throw createError('Family not found.', 404, 'family_not_found');
    if (family.status === 'CANCELLED') {
      const discarded = await FamilyRosterEvent.findOne({ where: { familySubscriptionId: family.id, action: 'FAMILY_DRAFT_DISCARDED' }, transaction, order: [['occurredAt', 'ASC'], ['id', 'ASC']] });
      if (discarded) {
        const releasedSlots = await FamilyRosterEvent.count({ where: { familySubscriptionId: family.id, action: 'FAMILY_DRAFT_SLOT_RELEASED' }, transaction });
        return { familyId: family.id, state: 'CANCELLED', releasedSlots };
      }
    }
    const roster = await FamilyMember.findAll({ where: { familySubscriptionId: family.id }, transaction, lock: transaction.LOCK?.UPDATE, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
    const hasMemberSubscription = roster.some((member) => Boolean(member.memberSubscriptionId));
    const payment = family.paymentId && await Payment.findByPk(family.paymentId, { transaction });
    const invoice = family.invoiceId && await Invoice.findByPk(family.invoiceId, { transaction });
    if (family.status !== 'PENDING' || family.paymentId || family.invoiceId || payment || invoice || hasMemberSubscription) {
      throw createError('Only an unpaid family draft without invoices or member subscriptions can be discarded.', 409, 'family_not_discardable');
    }
    const now = new Date();
    const released = roster.filter((member) => !require('./family-purchase.service').isReleasedFamilyMemberState(member.state));
    await FamilyInvitation.update({ status: 'REMOVED', revokedAt: now }, { where: { familySubscriptionId: family.id, status: 'INVITED' }, transaction });
    for (const member of released) {
      await member.update({ state: 'REMOVED', removedAt: now, updatedBy: actorUserId }, { transaction });
      await FamilyRosterEvent.create({ familySubscriptionId: family.id, familyMemberId: member.id, actorUserId, action: 'FAMILY_DRAFT_SLOT_RELEASED', occurredAt: now }, { transaction });
    }
    await family.update({ status: 'CANCELLED', updatedBy: actorUserId }, { transaction });
    await FamilyRosterEvent.create({ familySubscriptionId: family.id, familyMemberId: null, actorUserId, action: 'FAMILY_DRAFT_DISCARDED', occurredAt: now }, { transaction });
    return { familyId: family.id, state: 'CANCELLED', releasedSlots: released.length };
  });
};

module.exports = { quote, checkout, discardDraft };
