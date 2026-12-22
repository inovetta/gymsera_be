const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');

const parseMarker = (payment) => {
  try {
    const value = typeof payment?.pendingChangeJson === 'string' ? JSON.parse(payment.pendingChangeJson) : payment?.pendingChangeJson;
    return value?.type === 'FAMILY_RENEW' ? value : null;
  } catch { return null; }
};
const sameTimestamp = (left, right) => {
  const a = new Date(left).getTime();
  const b = new Date(right).getTime();
  return Number.isFinite(a) && a === b;
};
const dateText = (value) => (value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10));

const quote = async (req, familyId, { pricingOptionId } = {}) => {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, MembershipPricingOption, MembershipPlan, MemberSubscription } = req.tenantDb.models;
  const family = await FamilySubscription.findOne({ where: { id: familyId, status: { [Op.in]: ['ACTIVE', 'FROZEN', 'EXPIRED'] } }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found or cannot be renewed.', 404, 'family_not_found');
  const familyPlan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = familyPlan && await MembershipPricingOption.findOne({
    where: { id: pricingOptionId || familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']],
  });
  const plan = option && await MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!familyPlan || !option || option.id !== familyPlan.pricingOptionId || !plan) throw createError('Family plan or pricing option is unavailable.', 409, 'renewal_not_available');

  const roster = await FamilyMember.findAll({
    where: { familySubscriptionId: family.id, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  const capacity = Number(familyPlan.maxMembers || familyPlan.capacity);
  const minimum = Number(familyPlan.minMembers || familyPlan.capacity);
  if (roster.length < minimum || roster.length > capacity || roster.some((row) => !row.memberSubscriptionId || !['ACTIVE', 'FROZEN', 'EXPIRED'].includes(row.state))) {
    throw createError('Every included family member must have a renewable subscription.', 409, 'renewal_not_available');
  }
  const subscriptions = await MemberSubscription.findAll({
    where: { id: { [Op.in]: roster.map((row) => row.memberSubscriptionId) }, branchId: family.branchId },
    order: [['id', 'ASC']],
  });
  const byId = new Map(subscriptions.map((row) => [row.id, row]));
  if (subscriptions.length !== roster.length || roster.some((row) => {
    const sub = byId.get(row.memberSubscriptionId);
    return !sub || sub.userId !== (row.userId || row.contactlessMemberId) || ['PENDING', 'CANCELLED', 'REJECTED'].includes(sub.status);
  })) throw createError('Family member subscriptions are incomplete.', 409, 'renewal_not_available');

  const branch = await req.tenantDb.models.Branch.findOne({ where: { id: family.branchId }, order: [['id', 'ASC']] });
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const periods = {};
  for (const row of roster) {
    const sub = byId.get(row.memberSubscriptionId);
    await require('./member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: row.userId || row.contactlessMemberId,
      branchId: family.branchId,
      genderScope: req.grants?.genderScope || 'BOTH',
    });
    await require('./membership-audience.service').assertAudience(req.tenantDb.models, plan, sub.userId, {
      staffManaged: true, gymGender: sub.gymGender, allowSamePlanRenewal: true, currentPlanId: sub.membershipPlanId,
    });
    const startDate = sub.endDate && String(sub.endDate).slice(0, 10) > today ? String(sub.endDate).slice(0, 10) : today;
    const durationType = ({ DAY: 'DAILY', WEEK: 'WEEKLY', MONTH: 'MONTHLY', YEAR: 'YEARLY' })[option.durationUnit];
    periods[row.id] = { startDate, endDate: require('../utils/business-date.utils').addPlanDuration(startDate, durationType, option.durationValue) };
  }

  const baseMinor = require('./family-purchase.service').calculateFamilyBaseMinor(familyPlan, option, roster.length);
  const currency = branch?.currency || 'PKR';
  const discountRules = await req.tenantDb.models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: option.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const pricing = require('./membership-pricing.service').calculateQuote({
    option: { ...option.get({ plain: true }), price: fromMinorUnits(baseMinor), currency },
    joiningFeeMinor: 0,
    joiningFeeIncluded: false,
    securityDepositMinor: 0,
    discountCandidates: discountRules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value })),
    maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
  });
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const shares = require('./family-purchase.service').splitMinorUnits(toMinorUnits(pricing.subtotal), roster.length);
  const lines = roster.map((member, index) => ({
    type: 'MEMBERSHIP', description: `Family renewal — slot ${member.slotNumber}`, quantity: 1,
    unitAmount: fromMinorUnits(shares[index]), amount: fromMinorUnits(shares[index]), slotNumber: member.slotNumber,
    familyMemberId: member.id, memberSubscriptionId: member.memberSubscriptionId,
  }));
  if (pricing.discountTotal > 0) lines.push({ type: 'DISCOUNT', description: 'Family renewal discount', quantity: 1, unitAmount: -pricing.discountTotal, amount: -pricing.discountTotal });
  const snapshot = {
    operation: 'FAMILY_RENEW', familyId: family.id, familyPlanId: familyPlan.id,
    familyPlanUpdatedAt: familyPlan.updatedAt, pricingOptionId: option.id, pricingOptionUpdatedAt: option.updatedAt,
    membershipPlanId: plan.id, membershipPlanUpdatedAt: plan.updatedAt,
    roster: roster.map((row) => ({ familyMemberId: row.id, memberSubscriptionId: row.memberSubscriptionId, userId: row.userId || row.contactlessMemberId, slotNumber: row.slotNumber, state: row.state })),
    amountMinor: toMinorUnits(pricing.total), periods, period: periods[roster.find((row) => Number(row.slotNumber) === 1)?.id] || { startDate: today, endDate: today },
  };
  await req.tenantDb.models.MembershipPriceQuote.create({
    quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId,
    membershipPlanId: plan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
    currency, amount: pricing.total, lines, pricingSnapshot: { ...snapshot, pricing }, expiresAt,
  });
  return { familyId: family.id, quoteId, expiresAt, branchId: family.branchId, pricingOptionId: option.id, membershipType: 'FAMILY', currency, memberCount: roster.length, lines, total: pricing.total, period: snapshot.period };
};

const assertQuoteCurrent = async (models, family, quoteRow, transaction, { requireConsumed = false } = {}) => {
  const snapshot = quoteRow?.pricingSnapshot || {};
  if (!quoteRow || snapshot.operation !== 'FAMILY_RENEW' || snapshot.familyId !== family.id
    || quoteRow.membershipType !== 'FAMILY' || quoteRow.branchId !== family.branchId
    || (requireConsumed && !quoteRow.consumedAt)
    || Number(quoteRow.amount) !== Number(fromMinorUnits(snapshot.amountMinor))) {
    throw createError('Family renewal quote is invalid.', 409, 'stale_quote');
  }
  const familyPlan = await models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction?.LOCK?.UPDATE });
  const option = familyPlan && await models.MembershipPricingOption.findOne({ where: { id: snapshot.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
  const plan = option && await models.MembershipPlan.findOne({ where: { id: snapshot.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction });
  if (!familyPlan || !option || !plan || familyPlan.id !== snapshot.familyPlanId || familyPlan.pricingOptionId !== option.id
    || option.id !== quoteRow.pricingOptionId || option.membershipPlanId !== plan.id
    || !sameTimestamp(familyPlan.updatedAt, snapshot.familyPlanUpdatedAt)
    || !sameTimestamp(option.updatedAt, snapshot.pricingOptionUpdatedAt)
    || !sameTimestamp(plan.updatedAt, snapshot.membershipPlanUpdatedAt)) {
    throw createError('Family pricing changed since the quote was created.', 409, 'stale_quote');
  }
  const roster = await models.FamilyMember.findAll({ where: { familySubscriptionId: family.id, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction?.LOCK?.UPDATE });
  const expected = snapshot.roster || [];
  if (roster.length !== expected.length || roster.some((row, index) => {
    const quoted = expected[index];
    return !quoted || row.id !== quoted.familyMemberId || row.memberSubscriptionId !== quoted.memberSubscriptionId
      || (row.userId || row.contactlessMemberId) !== quoted.userId || Number(row.slotNumber) !== Number(quoted.slotNumber)
      || row.state !== quoted.state;
  })) throw createError('Family roster changed since the quote was created.', 409, 'stale_quote');
  const subscriptions = await models.MemberSubscription.findAll({ where: { id: { [Op.in]: roster.map((row) => row.memberSubscriptionId) }, branchId: family.branchId }, order: [['id', 'ASC']], transaction, lock: transaction?.LOCK?.UPDATE });
  const byId = new Map(subscriptions.map((row) => [row.id, row]));
  if (subscriptions.length !== roster.length) throw createError('Family member subscriptions are incomplete.', 409, 'renewal_not_available');
  for (const row of roster) {
    const sub = byId.get(row.memberSubscriptionId);
    if (!sub || sub.userId !== (row.userId || row.contactlessMemberId) || ['CANCELLED', 'REJECTED', 'PENDING'].includes(sub.status)) {
      throw createError('A family member subscription cannot be renewed.', 409, 'renewal_not_available');
    }
    await require('./membership-audience.service').assertAudience(models, plan, sub.userId, {
      staffManaged: true, gymGender: sub.gymGender, allowSamePlanRenewal: true,
      currentPlanId: sub.membershipPlanId, transaction,
    });
  }
  return { familyPlan, option, plan, roster, subscriptions, byId, snapshot };
};

const createPendingPayment = async (req, familyId, { quoteId, idempotencyKey } = {}) => {
  const models = req.tenantDb.models;
  const key = String(idempotencyKey || '').trim();
  if (key.length < 8 || key.length > 120) throw createError('A valid idempotencyKey is required.', 422, 'validation_failed');
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await models.FamilySubscription.findOne({ where: { id: familyId, status: { [Op.in]: ['ACTIVE', 'FROZEN', 'EXPIRED'] } }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family) throw createError('Family not found or cannot be renewed.', 404, 'family_not_found');
    const quoteRow = await models.MembershipPriceQuote.findOne({ where: { quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (quoteRow?.idempotencyKey === key) {
      const primaryId = quoteRow.pricingSnapshot?.roster?.find((row) => Number(row.slotNumber) === 1)?.memberSubscriptionId;
      const payment = await models.Payment.findOne({ where: { idempotencyKey: key, referenceEntityId: primaryId, paymentFor: 'MEMBERSHIP' }, order: [['id', 'ASC']], transaction });
      const pricingSnapshot = payment && await models.MembershipPricingSnapshot.findOne({ where: { paymentId: payment.id, subscriptionId: primaryId }, order: [['id', 'ASC']], transaction });
      const invoice = pricingSnapshot && await models.Invoice.findByPk(pricingSnapshot.invoiceId, { transaction });
      if (payment && invoice) return { replay: true, family, payment, invoice };
    }
    if (!quoteRow || quoteRow.consumedAt || new Date(quoteRow.expiresAt) <= new Date() || quoteRow.idempotencyKey) throw createError('This family renewal quote expired or was already applied.', 409, 'stale_quote');
    const keyOwner = await models.Payment.findOne({ where: { idempotencyKey: key }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (keyOwner) throw createError('This idempotencyKey was already used for another payment.', 409, 'idempotency_conflict');
    const checked = await assertQuoteCurrent(models, family, quoteRow, transaction);
    for (const member of checked.roster) {
      await require('./member-gender-scope.service').assertInScope(req.tenantDb, {
        memberId: member.userId || member.contactlessMemberId,
        branchId: family.branchId,
        genderScope: req.grants?.genderScope || 'BOTH',
      });
    }
    const primary = checked.roster.find((row) => Number(row.slotNumber) === 1);
    if (!primary?.memberSubscriptionId) throw createError('Family payer subscription is missing.', 409, 'family_primary_subscription_missing');
    const openPayment = await models.Payment.findOne({ where: { referenceEntityId: primary.memberSubscriptionId, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['PENDING', 'STAFF_COLLECTED'] } }, order: [['createdAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (openPayment) throw createError('This family already has a payment awaiting verification.', 409, 'payment_exists');
    const now = new Date();
    const businessDate = await require('./ledger.service').stampBusinessDate({ models }, family.branchId, now, { transaction });
    const marker = { type: 'FAMILY_RENEW', familyId: family.id, quoteId: quoteRow.quoteId, pricingOptionId: checked.option.id };
    const payment = await models.Payment.create({
      userId: family.primaryUserId, paymentFor: 'MEMBERSHIP', referenceEntityId: primary.memberSubscriptionId,
      branchId: family.branchId, method: 'BANK_TRANSFER', amount: quoteRow.amount, currency: quoteRow.currency,
      status: 'PENDING', businessDate, periodStartDate: checked.snapshot.period.startDate,
      periodEndDate: checked.snapshot.period.endDate, idempotencyKey: key,
      pendingChangeJson: JSON.stringify(marker), expiresAt: require('./payment.service').memberPaymentExpiresAt(now),
    }, { transaction });
    const dueDate = new Date(now.getTime() + 7 * 86400000).toISOString().slice(0, 10);
    const invoiceNo = await require('./invoice-sequence.service').getNextInvoiceNumber(models.Invoice.sequelize, family.branchId, transaction);
    const pricing = checked.snapshot.pricing;
    const invoice = await models.Invoice.create({
      userId: family.primaryUserId, invoiceNo, invoiceType: 'MEMBERSHIP', referenceEntityId: primary.memberSubscriptionId,
      branchId: family.branchId, subtotal: pricing.subtotal, discountAmount: pricing.discountTotal || 0,
      taxAmount: pricing.taxLine?.amount || 0, totalAmount: quoteRow.amount, dueDate, status: 'ISSUED',
    }, { transaction });
    for (const line of quoteRow.lines || []) await models.InvoiceLine.create({ invoiceId: invoice.id, type: line.type, description: line.description, quantity: line.quantity || 1, unitAmount: line.unitAmount, amount: line.amount, currency: quoteRow.currency, snapshot: line }, { transaction });
    for (const row of checked.roster) {
      await models.MembershipPricingSnapshot.create({
        subscriptionId: row.memberSubscriptionId, paymentId: payment.id, invoiceId: invoice.id, quoteId: quoteRow.quoteId,
        pricingOptionId: checked.option.id, membershipType: 'FAMILY', durationUnit: checked.option.durationUnit,
        durationValue: checked.option.durationValue, audience: checked.plan.audience || 'EVERYONE',
        unitAmount: (quoteRow.lines || []).find((line) => line.familyMemberId === row.id)?.amount || 0,
        effectiveMonthly: pricing.effectiveMonthly, joiningFeeIncluded: false,
        lines: (quoteRow.lines || []).filter((line) => line.familyMemberId === row.id), currency: quoteRow.currency,
      }, { transaction });
    }
    await quoteRow.update({ consumedAt: now, idempotencyKey: key }, { transaction });
    return { replay: false, family, payment, invoice };
  });
  const invoice = { ...result.invoice.get({ plain: true }), lines: await models.InvoiceLine.findAll({ where: { invoiceId: result.invoice.id }, order: [['id', 'ASC']] }) };
  return {
    familyId: result.family.id, payment: result.payment, invoice,
    ...(result.payment.method === 'BANK_TRANSFER' ? { bankInstructions: require('../config/billing.config').getBankTransferInstructions(result.payment.currency) } : {}),
  };
};

const validateActionRequest = async (ctx, payload, subscription) => {
  const family = await ctx.tenantDb.models.FamilySubscription.findOne({ where: { id: payload.familySubscriptionId, status: { [Op.in]: ['ACTIVE', 'FROZEN', 'EXPIRED'] } }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found or cannot be renewed.', 404, 'family_not_found');
  require('../../utils/branchAccess.utils').assertAtBranch(ctx.branchId, family.branchId, 'That family');
  const primary = await ctx.tenantDb.models.FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: 1, memberSubscriptionId: subscription.id }, order: [['id', 'ASC']] });
  if (!primary || String(subscription.userId) !== String(family.primaryUserId)) throw createError('Only the primary family subscription can renew this family.', 409, 'family_primary_subscription_missing');
  const quoteRow = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
  if (!quoteRow || quoteRow.consumedAt || new Date(quoteRow.expiresAt) <= new Date()) throw createError('This family renewal quote expired or was already applied.', 409, 'stale_quote');
  await assertQuoteCurrent(ctx.tenantDb.models, family, quoteRow, null);
  for (const member of quoteRow.pricingSnapshot.roster) {
    await require('./member-gender-scope.service').assertInScope(ctx.tenantDb, { memberId: member.userId, branchId: family.branchId, genderScope: ctx.grants?.genderScope || 'BOTH' });
  }
  return family;
};

const findPendingRenewal = async (tenantDb, payment, transaction = null) => {
  const marker = parseMarker(payment);
  if (!marker || !marker.familyId || !marker.quoteId) return null;
  const opts = transaction ? { transaction } : {};
  const family = await tenantDb.models.FamilySubscription.findOne({ where: { id: marker.familyId }, order: [['id', 'ASC']], ...opts });
  const quoteRow = family && await tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: marker.quoteId, userId: family.primaryUserId, memberId: family.primaryUserId }, order: [['quoteId', 'ASC']], ...opts });
  if (!family || !quoteRow || family.branchId !== payment.branchId) return null;
  return { family, quoteRow, marker };
};

const applyVerifiedPayment = async (tenantDb, payment, transaction) => {
  if (!transaction) throw new TypeError('Family renewal activation requires the payment transaction.');
  const pending = await findPendingRenewal(tenantDb, payment, transaction);
  if (!pending || pending.family.status === 'CANCELLED') throw createError('Family renewal payment is no longer valid.', 409, 'renewal_not_available');
  const { family, quoteRow, marker } = pending;
  const checked = await assertQuoteCurrent(tenantDb.models, family, quoteRow, transaction, { requireConsumed: true });
  if (payment.referenceEntityId !== checked.roster.find((row) => Number(row.slotNumber) === 1)?.memberSubscriptionId
    || Number(payment.amount) !== Number(quoteRow.amount) || quoteRow.idempotencyKey !== payment.idempotencyKey
    || marker.pricingOptionId !== checked.option.id) throw createError('Family renewal payment does not match its quote.', 409, 'stale_quote');
  for (const member of checked.roster) {
    const period = checked.snapshot.periods[member.id];
    if (!period?.startDate || !period?.endDate) throw createError('Family renewal period is missing.', 409, 'stale_quote');
    const renewalResult = await require('./subscription.service').applyRenewal(
      tenantDb.models, member.memberSubscriptionId, checked.plan.id, null, transaction, null,
      { durationUnit: checked.option.durationUnit, durationValue: checked.option.durationValue, pricingOptionId: checked.option.id, membershipType: 'FAMILY' }
    );
    const renewed = renewalResult && await tenantDb.models.MemberSubscription.findByPk(member.memberSubscriptionId, { transaction });
    if (!renewed || dateText(renewed.endDate) !== dateText(period.endDate)) throw createError('A family renewal period changed before payment verification.', 409, 'stale_quote');
    await member.update({ state: 'ACTIVE' }, { transaction });
  }
  await family.update({ status: 'ACTIVE', startDate: checked.snapshot.period.startDate, endDate: checked.snapshot.period.endDate, updatedBy: payment.verifiedBy || family.primaryUserId }, { transaction });
  await payment.update({ pendingChangeJson: null }, { transaction });
  if (typeof transaction.afterCommit === 'function') transaction.afterCommit(() => require('./family-notifications.service').notifyFamilyEvent(tenantDb, family.id, 'family_renewed', { paymentId: payment.id }));
  return family;
};

module.exports = { quote, createPendingPayment, validateActionRequest, findPendingRenewal, applyVerifiedPayment, parseMarker };
