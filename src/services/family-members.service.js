const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const { PaymentStatus, PaymentMethod, InvoiceStatus } = require('../constants/payment-status');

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
    familyId: family.id, quoteId, expiresAt, member, period, lines, amountDelta: computed.total, total: computed.total,
    currency: computed.currency,
    allowedActions: {
      apply: { allowed: req.grants?.has('members.create.direct') === true, reasonCode: req.grants?.has('members.create.direct') ? null : 'permission_denied' },
      request: { allowed: req.grants?.has('members.create') === true, reasonCode: req.grants?.has('members.create') ? null : 'permission_denied' },
    },
  };
};

const sameDate = (left, right) => {
  if (!left || !right) return left === right;
  return dateText(left) === dateText(right);
};

const familyMemberIndex = async (tenantDb, family, subscription, status) => {
  const { UserGymMembership, GymListing } = require('../models/platform');
  const branch = await tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['id', 'businessId'] });
  if (!branch?.businessId) return;
  const [listing, plan, prior] = await Promise.all([
    GymListing.findByPk(branch.businessId, { attributes: ['id', 'name', 'organizationId'] }),
    tenantDb.models.MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['name'] }),
    UserGymMembership.findOne({ where: { subscriptionId: subscription.id } }),
  ]);
  if (!listing || listing.organizationId !== tenantDb.organizationId || prior) return;
  await UserGymMembership.create({
    userId: subscription.userId, organizationId: tenantDb.organizationId, businessId: listing.id,
    branchId: family.branchId, subscriptionId: subscription.id, businessName: listing.name,
    planName: plan?.name || 'Family membership', startDate: subscription.startDate, endDate: subscription.endDate, status,
  });
};

const addEventsForQuote = async (models, familyId, quoteId, transaction = null) => models.FamilyRosterEvent.findAll({
  where: {
    familySubscriptionId: familyId, quoteId,
    action: { [Op.in]: ['MEMBER_ADD_PAYMENT_PENDING', 'MEMBER_ADDED', 'MEMBER_ADD_PAYMENT_REJECTED', 'MEMBER_ADD_PAYMENT_EXPIRED', 'MEMBER_REPLACE_PAYMENT_PENDING', 'MEMBER_REPLACED', 'MEMBER_REPLACE_PAYMENT_REJECTED', 'MEMBER_REPLACE_PAYMENT_EXPIRED'] },
  }, order: [['occurredAt', 'DESC'], ['id', 'ASC']], ...(transaction ? { transaction } : {}),
});

const pendingAddForPayment = async (tenantDb, paymentId, transaction = null) => {
  const events = await tenantDb.models.FamilyRosterEvent.findAll({
    where: { action: { [Op.in]: ['MEMBER_ADD_PAYMENT_PENDING', 'MEMBER_REPLACE_PAYMENT_PENDING'] } }, order: [['occurredAt', 'DESC'], ['id', 'ASC']],
    ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
  });
  const event = events.find((row) => row.priceImpactSnapshot?.paymentId === paymentId);
  if (!event) return null;
  const snapshot = event.priceImpactSnapshot || {};
  const [family, member, subscription, invoice] = await Promise.all([
    tenantDb.models.FamilySubscription.findOne({ where: { id: event.familySubscriptionId }, order: [['id', 'ASC']], ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}) }),
    tenantDb.models.FamilyMember.findOne({ where: { id: event.familyMemberId, familySubscriptionId: event.familySubscriptionId }, order: [['id', 'ASC']], ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}) }),
    tenantDb.models.MemberSubscription.findOne({ where: { id: snapshot.memberSubscriptionId }, order: [['id', 'ASC']], ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}) }),
    snapshot.invoiceId ? tenantDb.models.Invoice.findOne({ where: { id: snapshot.invoiceId }, order: [['id', 'ASC']], ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}) }) : null,
  ]);
  if (!family || !member || !subscription) return null;
  return { event, snapshot, family, member, subscription, invoice };
};

const applyAddMember = async (req, familyId, { quoteId, idempotencyKey, reason } = {}, { approvedRequest = false } = {}) => {
  const key = String(idempotencyKey || '').trim();
  if (!quoteId || key.length < 8 || key.length > 128) throw createError('quoteId and a valid idempotencyKey are required.', 422, 'validation_failed');
  if (req.grants?.has('members.create.direct') !== true && !approvedRequest) throw createError('Direct member creation permission is required.', 403, 'permission_denied');
  const cleanReason = String(reason || '').trim();
  const actorUserId = req.user.id || req.user.sub;
  const quoteHint = await req.tenantDb.models.MembershipPriceQuote.findOne({
    where: { quoteId, membershipType: 'FAMILY' }, attributes: ['pricingSnapshot'],
  });
  const linkedUserId = quoteHint?.pricingSnapshot?.memberId || quoteHint?.pricingSnapshot?.newMemberId;
  const linkedMemberRow = linkedUserId && quoteHint?.pricingSnapshot?.familyId === familyId && await req.tenantDb.models.FamilyMember.findOne({
    where: { id: quoteHint.pricingSnapshot.familyMemberId || quoteHint.pricingSnapshot.newFamilyMemberId, familySubscriptionId: familyId, userId: linkedUserId },
    attributes: ['id'],
  });
  if (linkedUserId && linkedMemberRow) {
    await require('./family-tenant-link.service').remember({
      userId: linkedUserId, organizationId: req.organizationId || req.tenantDb.organizationId, familyId,
    });
  }
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || family.status !== 'ACTIVE') throw createError('Only an active family can add a member.', 409, 'family_not_active');
    const quote = await req.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId, userId: family.primaryUserId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const operation = quote?.pricingSnapshot?.operation;
    const replacing = operation === 'FAMILY_MEMBER_REPLACE';
    if (!quote || !['FAMILY_MEMBER_ADD', 'FAMILY_MEMBER_REPLACE'].includes(operation) || quote.pricingSnapshot.familyId !== family.id) throw createError('Family member quote not found.', 404, 'family_quote_not_found');
    if (replacing && (cleanReason.length < 10 || cleanReason.length > 500)) throw createError('A 10 to 500 character replacement reason is required.', 422, 'validation_failed');
    const priorEvents = await addEventsForQuote(req.tenantDb.models, family.id, quoteId, transaction);
    const prior = priorEvents.find((row) => ['MEMBER_ADD_PAYMENT_PENDING', 'MEMBER_ADDED', 'MEMBER_REPLACE_PAYMENT_PENDING', 'MEMBER_REPLACED'].includes(row.action));
    if (prior) {
      if (prior.priceImpactSnapshot?.idempotencyKey !== key) throw createError('This family member quote was already applied.', 409, 'stale_quote');
      const snapshot = prior.priceImpactSnapshot || {};
      const [subscription, payment, invoice] = await Promise.all([
        req.tenantDb.models.MemberSubscription.findOne({ where: { id: snapshot.memberSubscriptionId }, order: [['id', 'ASC']], transaction }),
        snapshot.paymentId ? req.tenantDb.models.Payment.findByPk(snapshot.paymentId, { transaction }) : null,
        snapshot.invoiceId ? req.tenantDb.models.Invoice.findByPk(snapshot.invoiceId, { transaction }) : null,
      ]);
      return { replay: true, family, member: await req.tenantDb.models.FamilyMember.findByPk(prior.familyMemberId, { transaction }), subscription, payment, invoice, snapshot };
    }
    const snapshot = quote.pricingSnapshot || {};
    if (quote.consumedAt || new Date(quote.expiresAt) <= new Date() || family.branchId !== quote.branchId) throw createError('This family member quote expired or changed.', 409, 'stale_quote');
    const [plan, option, membershipPlan, branch, roster] = await Promise.all([
      req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE }),
      req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: quote.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']], transaction }),
      req.tenantDb.models.MembershipPlan.findOne({ where: { id: quote.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction }),
      req.tenantDb.models.Branch.findOne({ where: { id: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction }),
      req.tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE }),
    ]);
    const member = roster.find((row) => row.id === snapshot.familyMemberId && Number(row.slotNumber) === Number(snapshot.slotNumber));
    const oldMember = replacing && roster.find((row) => row.id === snapshot.oldFamilyMemberId);
    const oldSubscription = replacing && oldMember && await req.tenantDb.models.MemberSubscription.findOne({
      where: { id: snapshot.oldMemberSubscriptionId, userId: snapshot.oldMemberId, branchId: family.branchId },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    const linked = roster.filter((row) => row.memberSubscriptionId && ['ACTIVE', 'FROZEN'].includes(row.state));
    const linkedForCapacity = replacing ? linked.filter((row) => row.id !== oldMember?.id) : linked;
    const memberId = member?.userId || member?.contactlessMemberId;
    if (!plan || !option || !membershipPlan || !branch || !member || memberId !== snapshot.memberId
      || !['ACCEPTED', 'DESK_CONSENTED'].includes(member.state) || member.memberSubscriptionId
      || (replacing && (!oldMember || oldMember.state !== 'ACTIVE' || oldMember.memberSubscriptionId !== oldSubscription?.id || oldSubscription?.status !== 'ACTIVE'))
      || linkedForCapacity.length >= Number(plan.maxMembers || plan.capacity) || linkedForCapacity.length !== Number(snapshot.memberCount)
      || snapshot.primarySubscriptionId !== roster.find((row) => Number(row.slotNumber) === 1)?.memberSubscriptionId
      || snapshot.familyPlanId !== plan.id || !sameDate(snapshot.familyPlanUpdatedAt, plan.updatedAt)
      || !sameDate(snapshot.pricingOptionUpdatedAt, option.updatedAt) || !sameDate(snapshot.membershipPlanUpdatedAt, membershipPlan.updatedAt)
      || Number(quote.amount) !== Number(snapshot.amountDelta)) {
      throw createError('Family member quote no longer matches the roster or pricing.', 409, 'stale_quote');
    }
    const primarySlot = roster.find((row) => Number(row.slotNumber) === 1);
    const primary = primarySlot && await req.tenantDb.models.MemberSubscription.findOne({
      where: { id: primarySlot.memberSubscriptionId, userId: family.primaryUserId, branchId: family.branchId, status: 'ACTIVE' },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!primary || !sameDate(primary.endDate, snapshot.period?.endDate)) throw createError('The primary family period changed after quote creation.', 409, 'stale_quote');
    const { User } = require('../models/platform');
    const account = await User.findByPk(memberId, { attributes: ['id', 'status', 'isVerified', 'contactless', 'loginDisabled', 'phone'] });
    const deskConsented = member.state === 'DESK_CONSENTED';
    if (!account || (!deskConsented && account.loginDisabled) || account.contactless !== deskConsented || (deskConsented && account.phone)) throw createError('Family member identity changed after quote creation.', 409, 'stale_quote');
    if (deskConsented) {
      const consent = await req.tenantDb.models.FamilyMemberConsent.findOne({ where: { familySubscriptionId: family.id, familyMemberId: member.id, contactlessMemberId: memberId, scope: 'FAMILY_MEMBERSHIP', revokedAt: null }, order: [['confirmedAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
      if (!consent || String(consent.confirmationNote || '').trim().length < 10) throw createError('Recorded desk consent is required.', 409, 'desk_consent_required');
    } else if (account.status !== 'ACTIVE' || account.isVerified !== true) throw createError('The invited account is no longer active and verified.', 409, 'family_member_not_ready');
    const audienceIds = new Set([...linked.filter((row) => !replacing || row.id !== oldMember.id).map((row) => row.userId || row.contactlessMemberId).filter(Boolean), memberId]);
    for (const audienceId of audienceIds) await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, audienceId, { transaction });
    const overlap = await req.tenantDb.models.MemberSubscription.findOne({
      where: { userId: memberId, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
      order: [['createdAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (overlap) throw createError('This member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
    const now = new Date();
    const positive = toMinorUnits(quote.amount) > 0;
    await req.tenantDb.models.MemberProfile.findOrCreate({ where: { userId: memberId }, defaults: { userId: memberId }, transaction });
    await require('./user-gender.service').snapshotTenantGender(req.tenantDb, memberId, transaction);
    const subscription = await req.tenantDb.models.MemberSubscription.create({
      userId: memberId, branchId: family.branchId, membershipPlanId: membershipPlan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
      startDate: snapshot.period.startDate, endDate: snapshot.period.endDate, status: positive ? 'PENDING' : 'ACTIVE',
      ...(positive ? {} : { activatedAt: now }), autoRenew: false, qrCode: null, subscribedAt: now,
      remainingVisits: membershipPlan.visitLimit ?? null, sourceChannel: 'STAFF', createdBy: actorUserId,
      createdByRole: 'HOST', newMemberRequest: false, gymGender: null,
    }, { transaction });
    let payment = null;
    let invoice = null;
    if (positive) {
      const businessDate = await require('./ledger.service').stampBusinessDate({ models: req.tenantDb.models }, family.branchId, now, { transaction });
      payment = await req.tenantDb.models.Payment.create({
        userId: family.primaryUserId, paymentFor: 'MEMBERSHIP', referenceEntityId: primary.id, branchId: family.branchId,
        method: PaymentMethod.BANK_TRANSFER, amount: quote.amount, currency: quote.currency, status: PaymentStatus.PENDING,
        businessDate, periodStartDate: snapshot.period.startDate, periodEndDate: snapshot.period.endDate,
        expiresAt: require('./payment.service').memberPaymentExpiresAt(now), createdBy: actorUserId, createdByRole: 'HOST',
      }, { transaction });
      const dueDate = new Date(now.getTime() + 7 * 86400000).toISOString().slice(0, 10);
      const invoiceNo = await require('./invoice-sequence.service').getNextInvoiceNumber(req.tenantDb.models.Invoice.sequelize, family.branchId, transaction);
      const discountMinor = (quote.lines || []).filter((line) => Number(line.amount) < 0).reduce((sum, line) => sum + Math.abs(toMinorUnits(line.amount)), 0);
      invoice = await req.tenantDb.models.Invoice.create({
        userId: family.primaryUserId, invoiceNo, invoiceType: 'MEMBERSHIP', referenceEntityId: primary.id,
        branchId: family.branchId, subtotal: fromMinorUnits(toMinorUnits(quote.amount) + discountMinor),
        discountAmount: fromMinorUnits(discountMinor), taxAmount: 0, totalAmount: quote.amount,
        dueDate, status: InvoiceStatus.ISSUED, createdBy: actorUserId, createdByRole: 'HOST',
      }, { transaction });
      for (const line of quote.lines || []) await req.tenantDb.models.InvoiceLine.create({
        invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1,
        unitAmount: line.unitAmount, amount: line.amount, currency: quote.currency, snapshot: line,
      }, { transaction });
      await req.tenantDb.models.MembershipPricingSnapshot.create({
        subscriptionId: subscription.id, paymentId: payment.id, invoiceId: invoice.id, quoteId,
        pricingOptionId: option.id, membershipType: 'FAMILY', durationUnit: option.durationUnit, durationValue: option.durationValue,
        audience: membershipPlan.audience || 'EVERYONE', unitAmount: fromMinorUnits(toMinorUnits(quote.amount)),
        effectiveMonthly: null, joiningFeeIncluded: (quote.lines || []).some((line) => line.type === 'JOINING_FEE'), lines: quote.lines || [], currency: quote.currency,
      }, { transaction });
    }
    await member.update({ memberSubscriptionId: subscription.id, ...(positive ? {} : { state: 'ACTIVE', addedAt: now }), updatedBy: actorUserId }, { transaction });
    if (replacing && !positive) {
      await oldSubscription.update({ status: 'CANCELLED', cancelledAt: now, qrCode: null }, { transaction });
      await oldMember.update({ state: 'REPLACED', removedAt: now, updatedBy: actorUserId }, { transaction });
    }
    const impact = {
      operation, memberSubscriptionId: subscription.id, paymentId: payment?.id || null,
      invoiceId: invoice?.id || null, idempotencyKey: key, amountDelta: Number(quote.amount), priorState: member.state,
      slotNumber: member.slotNumber, period: snapshot.period, lines: quote.lines || [],
      ...(replacing ? { reason: cleanReason, oldFamilyMemberId: oldMember.id, oldMemberSubscriptionId: oldSubscription.id, oldMemberId: oldMember.userId || oldMember.contactlessMemberId } : {}),
    };
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: family.id, familyMemberId: member.id, actorUserId,
      action: replacing ? (positive ? 'MEMBER_REPLACE_PAYMENT_PENDING' : 'MEMBER_REPLACED') : (positive ? 'MEMBER_ADD_PAYMENT_PENDING' : 'MEMBER_ADDED'), reason: replacing ? cleanReason : null,
      newMemberSubscriptionId: subscription.id, quoteId, priceImpactSnapshot: impact, occurredAt: now,
    }, { transaction });
    await quote.update({ consumedAt: now, idempotencyKey: key }, { transaction });
    return { replay: false, family, member, subscription, payment, invoice, snapshot, positive };
  });
  if (result.member?.userId) {
    await require('./family-tenant-link.service').remember({
      userId: result.member.userId, organizationId: req.organizationId || req.tenantDb.organizationId, familyId: result.family.id,
    });
  }
  if (!result.replay) await familyMemberIndex(req.tenantDb, result.family, result.subscription, result.positive ? 'PENDING' : 'ACTIVE');
  if (!result.replay && result.snapshot.operation === 'FAMILY_MEMBER_REPLACE' && !result.positive) {
    const { UserGymMembership } = require('../models/platform');
    await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: result.snapshot.oldMemberSubscriptionId } }).catch(() => {});
  }
  if (!result.replay && !result.positive) {
    await require('./family-notifications.service').notifyFamilyEvent(req.tenantDb, result.family.id,
      result.snapshot.operation === 'FAMILY_MEMBER_REPLACE' ? 'family_member_replaced' : 'family_member_added', {
        familyMemberId: result.member.id, memberSubscriptionId: result.subscription.id,
        memberUserId: result.member.userId || result.member.contactlessMemberId,
      });
  }
  const invoice = result.invoice ? {
    ...result.invoice.get({ plain: true }),
    lines: await req.tenantDb.models.InvoiceLine.findAll({ where: { invoiceId: result.invoice.id }, order: [['id', 'ASC']] }),
  } : null;
  return {
    familyId: result.family.id, familyMemberId: result.member.id,
    memberSubscription: { id: result.subscription.id, status: result.subscription.status, startDate: result.subscription.startDate, endDate: result.subscription.endDate },
    payment: result.payment, invoice,
    ...(result.payment?.method === PaymentMethod.BANK_TRANSFER ? { bankInstructions: require('../config/billing.config').getBankTransferInstructions(result.payment.currency) } : {}),
    state: result.positive ? 'PENDING_PAYMENT' : 'ACTIVE',
  };
};

const activateAddPayment = async (tenantDb, payment, transaction) => {
  const pending = await pendingAddForPayment(tenantDb, payment.id, transaction);
  if (!pending) return false;
  const { family, member, subscription, event, snapshot } = pending;
  const replacing = snapshot.operation === 'FAMILY_MEMBER_REPLACE';
  const primary = await tenantDb.models.FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: 1, memberSubscriptionId: payment.referenceEntityId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
  if (family.status !== 'ACTIVE' || !primary || family.branchId !== payment.branchId || Number(payment.amount) !== Number(snapshot.amountDelta)
    || subscription.status !== 'PENDING' || member.memberSubscriptionId !== subscription.id || member.state !== snapshot.priorState) {
    throw createError('Family member payment no longer matches its pending add.', 409, 'stale_payment');
  }
  const plan = await tenantDb.models.MembershipPlan.findOne({ where: { id: subscription.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
  const familyPlan = await tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
  const option = familyPlan && await tenantDb.models.MembershipPricingOption.findOne({ where: { id: familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
  if (!plan || !familyPlan || !option) throw createError('Family member plan is unavailable.', 409, 'stale_payment');
  const roster = await tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
  const oldMember = replacing && roster.find((row) => row.id === snapshot.oldFamilyMemberId);
  const oldSubscription = replacing && oldMember && await tenantDb.models.MemberSubscription.findOne({ where: { id: snapshot.oldMemberSubscriptionId, userId: snapshot.oldMemberId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
  if (replacing && (!oldMember || !oldSubscription || oldMember.state !== 'ACTIVE' || oldMember.memberSubscriptionId !== oldSubscription.id)) {
    throw createError('The family member being replaced is no longer active.', 409, 'stale_payment');
  }
  if (replacing) {
    const overlapping = await tenantDb.models.MemberSubscription.findOne({
      where: { id: { [Op.ne]: subscription.id }, userId: member.userId || member.contactlessMemberId, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
      order: [['createdAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (overlapping) throw createError('Replacement member has acquired an overlapping membership.', 409, 'stale_payment');
  }
  const audienceIds = new Set(roster.filter((row) => row.id !== member.id && (!replacing || row.id !== oldMember.id) && row.memberSubscriptionId && ['ACTIVE', 'FROZEN'].includes(row.state))
    .map((row) => row.userId || row.contactlessMemberId).filter(Boolean));
  audienceIds.add(member.userId || member.contactlessMemberId);
  for (const userId of audienceIds) await require('./membership-audience.service').assertAudience(tenantDb.models, plan, userId, { transaction });
  const now = new Date();
  await subscription.update({ status: 'ACTIVE', activatedAt: now, newMemberRequest: false, startDate: snapshot.period.startDate, endDate: snapshot.period.endDate }, { transaction });
  await member.update({ state: 'ACTIVE', addedAt: now, updatedBy: payment.verifiedBy || family.primaryUserId }, { transaction });
  if (replacing) {
    await oldSubscription.update({ status: 'CANCELLED', cancelledAt: now, qrCode: null }, { transaction });
    await oldMember.update({ state: 'REPLACED', removedAt: now, updatedBy: payment.verifiedBy || family.primaryUserId }, { transaction });
  }
  await event.update({ action: replacing ? 'MEMBER_REPLACED' : 'MEMBER_ADDED', priceImpactSnapshot: { ...snapshot, verifiedAt: now.toISOString() } }, { transaction });
  transaction.afterCommit(async () => {
    const { UserGymMembership } = require('../models/platform');
    await UserGymMembership.update({ status: 'ACTIVE', startDate: snapshot.period.startDate, endDate: snapshot.period.endDate }, { where: { subscriptionId: subscription.id } }).catch((err) => {
      console.warn('[Family] Failed to sync added member subscription index after verification:', err.message);
    });
    if (replacing) await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: snapshot.oldMemberSubscriptionId } }).catch(() => {});
    await require('./family-notifications.service').notifyFamilyEvent(tenantDb, family.id, replacing ? 'family_member_replaced' : 'family_member_added', {
      familyMemberId: member.id, memberSubscriptionId: subscription.id, memberUserId: member.userId || member.contactlessMemberId, paymentId: payment.id,
    });
  });
  return true;
};

const releaseAddPayment = async (tenantDb, payment, action, transaction) => {
  const pending = await pendingAddForPayment(tenantDb, payment.id, transaction);
  if (!pending) return null;
  const { event, family, member, subscription, invoice, snapshot } = pending;
  const replacing = snapshot.operation === 'FAMILY_MEMBER_REPLACE';
  if (subscription.status === 'PENDING') await subscription.update({ status: 'CANCELLED', cancelledAt: new Date(), qrCode: null }, { transaction });
  await member.update({ state: snapshot.priorState, memberSubscriptionId: null, addedAt: null, updatedBy: payment.verifiedBy || family.primaryUserId }, { transaction });
  const releaseAction = replacing ? action.replace('MEMBER_ADD_', 'MEMBER_REPLACE_') : action;
  await event.update({ action: releaseAction, priceImpactSnapshot: { ...snapshot, releasedAt: new Date().toISOString() } }, { transaction });
  if (invoice?.status === InvoiceStatus.ISSUED) await invoice.update({ status: InvoiceStatus.CANCELLED }, { transaction });
  transaction.afterCommit(async () => {
    const { UserGymMembership } = require('../models/platform');
    await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: subscription.id } }).catch(() => {});
  });
  return { family, member, subscription, invoice };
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
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
    const priorEvent = await req.tenantDb.models.FamilyRosterEvent.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, action: 'MEMBER_REMOVED' },
      order: [['occurredAt', 'DESC'], ['id', 'ASC']], transaction,
    });
    if (member.state === 'REMOVED' && priorEvent?.priceImpactSnapshot?.idempotencyKey === key) {
      return { replay: true, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: member.memberSubscriptionId, memberUserId: member.userId || member.contactlessMemberId, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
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
    return { replay: false, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: subscription.id, memberUserId: member.userId || member.contactlessMemberId, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
  });
  if (!result.replay) await require('./family-notifications.service').notifyFamilyEvent(req.tenantDb, result.familyId, 'family_member_removed', {
    familyMemberId: result.familyMemberId, memberSubscriptionId: result.memberSubscriptionId, memberUserId: result.memberUserId,
  });
  return result;
};

const replacementCandidate = async (req, family, replacement = {}) => {
  const { User } = require('../models/platform');
  if (replacement.identityType === 'EXISTING_USER') {
    const email = String(replacement.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw createError('A verified replacement email is required.', 422, 'validation_failed');
    const account = await User.findOne({
      where: { [Op.and]: [User.sequelize.where(User.sequelize.fn('LOWER', User.sequelize.col('email')), email), { isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE' }] },
      attributes: ['id', 'fullName'], order: [['id', 'ASC']],
    });
    if (!account) throw createError('No active account with that verified email was found.', 404, 'verified_email_not_found');
    const member = await req.tenantDb.models.FamilyMember.findOne({
      where: { familySubscriptionId: family.id, userId: account.id, state: 'ACCEPTED', memberSubscriptionId: null },
      order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    });
    const invitation = member && await req.tenantDb.models.FamilyInvitation.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, recipientUserId: account.id, status: 'ACCEPTED' },
      order: [['createdAt', 'DESC'], ['id', 'ASC']],
    });
    if (!member || !invitation) throw createError('Replacement account must accept a family invitation first.', 409, 'family_member_not_ready');
    return { member, memberId: account.id, displayName: account.fullName || null, identityType: 'EXISTING_USER' };
  }
  if (replacement.identityType === 'CONTACTLESS') {
    const code = String(replacement.contactlessMember?.memberCode || '').trim().toUpperCase();
    const match = /^M-(\d{1,9})$/.exec(code);
    if (!match) throw createError('A NEW-424 contactless memberCode is required.', 422, 'validation_failed');
    const candidates = await req.tenantDb.models.FamilyMember.findAll({
      where: { familySubscriptionId: family.id, state: 'DESK_CONSENTED', memberSubscriptionId: null, contactlessMemberId: { [Op.ne]: null } },
      order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    });
    const identities = await Promise.all(candidates.map(async (member) => ({
      member,
      identity: await require('./devices/device-identity.service').identityOf(req.tenantDb, member.contactlessMemberId),
    })));
    const matching = identities.filter(({ identity }) => identity && !identity.retired_at && Number(identity.pin) === Number(match[1]));
    if (matching.length !== 1) throw createError('Contactless replacement is not an eligible desk-consented family member.', 404, 'family_member_not_found');
    const { member } = matching[0];
    const consent = await req.tenantDb.models.FamilyMemberConsent.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, contactlessMemberId: member.contactlessMemberId, scope: 'FAMILY_MEMBERSHIP', revokedAt: null },
      order: [['confirmedAt', 'DESC'], ['id', 'ASC']],
    });
    const account = await User.findByPk(member.contactlessMemberId, { attributes: ['id', 'fullName', 'contactless', 'phone', 'loginDisabled'] });
    if (!consent || String(consent.confirmationNote || '').trim().length < 10 || !account?.contactless || account.phone || !account.loginDisabled) {
      throw createError('Recorded desk consent is required for a contactless replacement.', 409, 'desk_consent_required');
    }
    return { member, memberId: member.contactlessMemberId, displayName: account.fullName || null, identityType: 'CONTACTLESS' };
  }
  throw createError('Replacement identityType must be EXISTING_USER or CONTACTLESS.', 422, 'validation_failed');
};

const quoteReplaceMember = async (req, familyId, oldFamilyMemberId, { replacement, relationship } = {}) => {
  if (!['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'].includes(relationship)) throw createError('Invalid family relationship.', 422, 'validation_failed');
  if (!req.grants?.has('members.create')) throw createError('Member creation permission is required.', 403, 'permission_denied');
  const { family, member: oldMember, subscription: oldSubscription } = await removalContext(req, familyId, oldFamilyMemberId);
  const candidate = await replacementCandidate(req, family, replacement);
  if (String(candidate.member.id) === String(oldMember.id) || String(candidate.memberId) === String(oldMember.userId || oldMember.contactlessMemberId)) {
    throw createError('Choose a different family member to replace this person.', 409, 'family_member_not_ready');
  }
  if (candidate.member.relationship !== relationship) throw createError('Replacement relationship does not match the accepted family slot.', 409, 'stale_quote');
  if (candidate.member.branchId !== family.branchId) throw createError('Replacement member is outside the family branch.', 409, 'branch_out_of_scope');
  const [familyPlan, option, membershipPlan, branch] = await Promise.all([
    req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] }),
    req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: oldSubscription.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] }),
    req.tenantDb.models.MembershipPlan.findOne({ where: { id: oldSubscription.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] }),
    req.tenantDb.models.Branch.findOne({ where: { id: family.branchId }, order: [['id', 'ASC']] }),
  ]);
  if (!familyPlan || !option || !membershipPlan || !branch || familyPlan.pricingOptionId !== option.id) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  const roster = await req.tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
  const linked = roster.filter((row) => row.memberSubscriptionId && ['ACTIVE', 'FROZEN'].includes(row.state) && row.id !== oldMember.id);
  for (const memberId of new Set([...linked.map((row) => row.userId || row.contactlessMemberId).filter(Boolean), candidate.memberId])) {
    await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, memberId);
  }
  const overlap = await req.tenantDb.models.MemberSubscription.findOne({
    where: { userId: candidate.memberId, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
    order: [['createdAt', 'DESC'], ['id', 'ASC']],
  });
  if (overlap) throw createError('Replacement member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
  const firstPayment = await require('./subscription.service').priceFirstPayment(req.tenantDb.models, membershipPlan, candidate.memberId, family.branchId);
  const discountRules = await req.tenantDb.models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: option.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const currency = branch.currency || 'PKR';
  const computed = require('./membership-pricing.service').calculateQuote({
    option: { ...option.get({ plain: true }), price: 0, currency },
    joiningFeeMinor: firstPayment.joiningMinor, joiningFeeIncluded: firstPayment.joiningMinor > 0,
    securityDepositMinor: firstPayment.securityMinor,
    discountCandidates: discountRules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value })),
    maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
  });
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const period = { startDate: require('./ledger.service').computeBusinessDate(new Date(), branch.timezone), endDate: dateText(oldSubscription.endDate) };
  const lines = computed.lines.map((line) => ({
    type: line.type, description: line.description, quantity: line.quantity, unitAmount: line.unitAmount, amount: line.amount,
    memberName: req.grants?.has('members.pii.view') ? candidate.displayName : null, slotNumber: oldMember.slotNumber,
  }));
  const snapshot = {
    operation: 'FAMILY_MEMBER_REPLACE', familyId: family.id, familyPlanId: familyPlan.id,
    familyPlanUpdatedAt: familyPlan.updatedAt, pricingOptionUpdatedAt: option.updatedAt, membershipPlanUpdatedAt: membershipPlan.updatedAt,
    oldFamilyMemberId: oldMember.id, oldMemberSubscriptionId: oldSubscription.id, oldMemberId: oldMember.userId || oldMember.contactlessMemberId,
    newFamilyMemberId: candidate.member.id, familyMemberId: candidate.member.id, newMemberSubscriptionId: null, newMemberId: candidate.memberId, memberId: candidate.memberId,
    slotNumber: candidate.member.slotNumber, replacementSlotNumber: candidate.member.slotNumber, relationship, amountDelta: computed.total,
    memberCount: linked.length, primarySubscriptionId: roster.find((row) => Number(row.slotNumber) === 1)?.memberSubscriptionId,
    period, priorState: candidate.member.state, identityType: candidate.identityType,
  };
  await req.tenantDb.models.MembershipPriceQuote.create({
    quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId,
    membershipPlanId: membershipPlan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
    currency: computed.currency, amount: computed.total, lines, pricingSnapshot: snapshot, expiresAt,
  });
  const pii = req.grants?.has('members.pii.view') === true;
  return {
    familyId: family.id, quoteId, expiresAt,
    oldMember: { familyMemberId: oldMember.id, slotNumber: oldMember.slotNumber, displayName: pii ? (await require('../models/platform').User.findByPk(snapshot.oldMemberId, { attributes: ['fullName'] }))?.fullName || null : null, relationship: oldMember.relationship, state: oldMember.state },
    replacement: { familyMemberId: candidate.member.id, slotNumber: candidate.member.slotNumber, displayName: pii ? candidate.displayName : null, relationship },
    period, lines, amountDelta: computed.total, total: computed.total, currency: computed.currency,
    allowedActions: {
      apply: { allowed: req.grants?.has('members.create.direct') === true, reasonCode: req.grants?.has('members.create.direct') ? null : 'permission_denied' },
      request: { allowed: req.grants?.has('members.create') === true, reasonCode: req.grants?.has('members.create') ? null : 'permission_denied' },
    },
  };
};

module.exports = { quoteAddMember, applyAddMember, pendingAddForPayment, activateAddPayment, releaseAddPayment, previewRemove, removeMember, quoteReplaceMember };
