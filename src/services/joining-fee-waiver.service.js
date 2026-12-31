const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber } = require('../utils/money.utils');
const { createError } = require('../utils/response.utils');

const ACTION = 'payments.waive_joining_fee';
const ONLINE_REFUSAL = 'joining_fee_waiver_not_allowed_online';
const OFFLINE_METHODS = new Set(['CASH', 'BANK_TRANSFER']);

const assertCollectionMethodAllowed = (payment, collectionMethod) => {
  if (!collectionMethod) return;
  const value = typeof payment.get === 'function' ? payment.get({ plain: true }) : { ...payment };
  assertNotOnlinePayment({ ...value, method: collectionMethod });
};

const isEmptyText = (value) => value == null || (typeof value === 'string' && value.trim() === '');
const hasUnexpectedValue = (value) => !isEmptyText(value);

const parseFlag = (body = {}) => {
  if (!Object.prototype.hasOwnProperty.call(body, 'waiveJoiningFee')) return false;
  if (typeof body.waiveJoiningFee !== 'boolean') {
    throw createError('waiveJoiningFee must be a boolean.', 422, 'validation_failed');
  }
  if (body.waiveJoiningFee) validateReason(body.reason);
  return body.waiveJoiningFee;
};

const isOnlinePayment = (payment) => {
  // Fail closed: only known offline methods with no gateway metadata are eligible.
  if (!payment) return true;
  const method = String(payment.method || '').toUpperCase();
  if (!OFFLINE_METHODS.has(method)) return true;

  // These are every gateway marker on the tenant Payment model. A non-empty
  // provider or gateway name is enough to refuse, even if method says CASH.
  if ([payment.provider, payment.gatewayName, payment.providerReference, payment.gatewayTransactionId]
    .some(hasUnexpectedValue)) return true;

  const providerStatus = isEmptyText(payment.providerStatus)
    ? ''
    : (typeof payment.providerStatus === 'string' ? payment.providerStatus.trim().toUpperCase() : null);
  if (providerStatus !== '' && !['NONE', 'CANCELLED'].includes(providerStatus)) return true;

  // STAFF is the ordinary offline source; PROVIDER and unknown source values
  // cannot be waived. Null/empty is tolerated for legacy/manual rows.
  const source = isEmptyText(payment.source)
    ? ''
    : (typeof payment.source === 'string' ? payment.source.trim().toUpperCase() : null);
  return source !== '' && source !== 'STAFF';
};

const assertNotOnlinePayment = (payment) => {
  if (isOnlinePayment(payment)) {
    throw createError('Joining-fee waivers are not available for online or gateway payments.', 422, ONLINE_REFUSAL);
  }
};

const validateReason = (reason) => {
  const value = typeof reason === 'string' ? reason.trim() : '';
  if (value.length < 10 || value.length > 500) {
    throw createError('A joining-fee waiver reason of 10 to 500 characters is required.', 422, 'joining_fee_waiver_reason_required');
  }
  return value;
};

const adjustedLines = (lines, waivedMinor) => lines.map((line) => {
  if (line.type !== 'JOINING_FEE') return { ...line };
  const originalAmount = toMajorUnitsNumber(toMinorUnits(line.amount));
  return { ...line, amount: 0, waived: true, originalAmount, waivedAmount: toMajorUnitsNumber(waivedMinor) };
});

const adjustmentForPayment = async (tenantDb, paymentId, transaction = null) => {
  const { AuditLog } = tenantDb.models;
  if (!AuditLog) return null;
  const entries = await AuditLog.findAll({ where: { action: ACTION, targetType: 'Payment', targetId: String(paymentId) }, order: [['createdAt', 'DESC']], ...(transaction ? { transaction } : {}) });
  return entries.find((entry) => entry.afterState?.trigger !== 'QUOTE') || null;
};

const recordQuote = async (tenantDb, { paymentId, subscriptionId, actorUserId, actorRoleKey, branchId, originalAmount, finalAmount, waivedAmount, reason }) => {
  const { AuditLog } = tenantDb.models;
  if (!AuditLog) throw createError('The joining-fee waiver audit could not be saved.', 503, 'joining_fee_waiver_audit_failed');
  try {
    return await AuditLog.create({
      branchId: branchId || null,
      actorUserId,
      actorRoleKey: actorRoleKey || null,
      action: ACTION,
      targetType: paymentId ? 'Payment' : 'MemberSubscription',
      targetId: String(paymentId || subscriptionId),
      beforeState: { originalAmount },
      afterState: { originalAmount, finalAmount, waivedAmount, reason: validateReason(reason), trigger: 'QUOTE' },
    });
  } catch {
    throw createError('The joining-fee waiver audit could not be saved.', 500, 'joining_fee_waiver_audit_failed');
  }
};

// Returns the currently effective lines without mutating the immutable pricing snapshot.
const effectiveQuotedLines = async (tenantDb, paymentId, originalLines) => {
  const adjustment = await adjustmentForPayment(tenantDb, paymentId);
  return adjustment?.afterState?.adjustedLines || originalLines;
};

const apply = async (tenantDb, paymentId, actorUserId, reason, actorRoleKey = 'HOST', trigger = 'COLLECT', options = {}) => {
  const cleanReason = validateReason(reason);
  const existingPayment = await tenantDb.models.Payment.findByPk(paymentId, { attributes: ['id', 'referenceEntityId', 'paymentFor'] });
  if (existingPayment?.paymentFor === 'MEMBERSHIP' && existingPayment.referenceEntityId
    && await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, existingPayment.referenceEntityId, options.transaction || null)) {
    return applyFamily(tenantDb, paymentId, actorUserId, cleanReason, actorRoleKey, trigger, options);
  }
  const { Payment, MemberSubscription, MembershipPlan, Invoice, InvoiceLine, MembershipPricingSnapshot, AuditLog } = tenantDb.models;
  const applyInTransaction = async (transaction) => {
    const payment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!payment) throw createError('Payment not found', 404);
    if (payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) throw createError('Joining fee waiver requires a membership payment.', 409, 'joining_fee_waiver_unavailable');
    assertNotOnlinePayment(payment);
    assertCollectionMethodAllowed(payment, options.collectionMethod);
    if (payment.status !== 'PENDING') throw createError('A joining fee cannot be waived after payment is collected.', 409, 'payment_already_collected');
    const subscription = await MemberSubscription.findByPk(payment.referenceEntityId, { transaction, lock: transaction.LOCK.UPDATE });
    if (options.waiverRequest) {
      const validation = await require('./joining-fee-waiver-request.service').validateApprovedForCollection(tenantDb, options.waiverRequest, {
        paymentId: payment.id, collectionMethod: options.collectionMethod || payment.method,
        startDate: options.startDate, actorUserId, transaction,
      });
      if (!validation.valid) return { waiverRequestCancelled: true, cancelReason: validation.cancelReason };
      options = { ...options, waiverRequest: validation.request };
    }
    if (!subscription || ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(subscription.status).toUpperCase())) {
      throw createError('A joining fee cannot be waived for a cancelled membership.', 409, 'subscription_not_collectable');
    }
    const familyLink = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, subscription.id);
    const prior = await adjustmentForPayment(tenantDb, payment.id, transaction);
    if (prior) return { payment, alreadyApplied: true, waivedAmount: Number(prior.afterState?.waivedAmount || 0) };
    const plan = await MembershipPlan.findByPk(subscription.membershipPlanId, { transaction });
    if (!plan) throw createError('Membership plan not found.', 404);
    const snapshots = MembershipPricingSnapshot ? await MembershipPricingSnapshot.findOne({ where: { paymentId: payment.id }, transaction, lock: transaction.LOCK.UPDATE }) : null;
    if (familyLink || String(snapshots?.membershipType || subscription.membershipType || '').toUpperCase() === 'FAMILY') {
      throw createError('Family joining fees must be waived in the family quote before payment.', 409, 'family_quote_required');
    }
    const invoice = snapshots?.invoiceId
      ? await Invoice.findByPk(snapshots.invoiceId, { transaction, lock: transaction.LOCK.UPDATE })
      : await Invoice.findOne({ where: { referenceEntityId: subscription.id, status: 'ISSUED' }, order: [['createdAt', 'DESC']], transaction, lock: transaction.LOCK.UPDATE });
    if (!invoice || invoice.status !== 'ISSUED') throw createError('The issued membership invoice was not found.', 409, 'joining_fee_invoice_unavailable');
    const lines = InvoiceLine ? await InvoiceLine.findAll({ where: { invoiceId: invoice.id }, order: [['createdAt', 'ASC']], transaction, lock: transaction.LOCK.UPDATE }) : [];
    let quotedLines = snapshots?.lines || lines.map((line) => ({ type: line.type, description: line.description, quantity: line.quantity, unitAmount: line.unitAmount, amount: line.amount }));
    const planFeeMinor = toMinorUnits(plan?.joiningFee || 0);
    let joiningLine = quotedLines.find((line) => line.type === 'JOINING_FEE' && toMinorUnits(line.amount) > 0);
    if (!snapshots && !joiningLine) {
      const inferred = Math.max(0, toMinorUnits(payment.amount) - toMinorUnits(plan?.price || 0) - toMinorUnits(plan?.securityFee || 0));
      const firstPayment = await require('./subscription.service').priceFirstPayment(tenantDb.models, plan, subscription.userId, subscription.branchId, { transaction });
      if (firstPayment.isNewMember && firstPayment.joiningMinor > 0 && inferred > 0) {
        joiningLine = { type: 'JOINING_FEE', description: 'Joining fee', quantity: 1, unitAmount: toMajorUnitsNumber(Math.min(planFeeMinor, inferred)), amount: toMajorUnitsNumber(Math.min(planFeeMinor, inferred)) };
        quotedLines = [...quotedLines, joiningLine];
      }
    }
    const waivedMinor = Math.min(planFeeMinor, toMinorUnits(joiningLine?.amount || 0));
    if (waivedMinor <= 0) throw createError('This membership does not owe a joining fee.', 409, 'joining_fee_not_owed');
    if (toMinorUnits(payment.amount) < waivedMinor) throw createError('The joining fee exceeds the pending payment amount.', 409, 'joining_fee_waiver_unavailable');
    const originalAmountMinor = toMinorUnits(payment.amount);
    const nextTotalMinor = originalAmountMinor - waivedMinor;
    const nextLines = adjustedLines(quotedLines, waivedMinor);
    const adjustedJoiningLine = nextLines.find((line) => line.type === 'JOINING_FEE');
    await payment.update({ amount: fromMinorUnits(nextTotalMinor) }, { transaction });
    let updatedJoiningLine = false;
    for (const line of lines) {
      if (line.type !== 'JOINING_FEE') continue;
      updatedJoiningLine = true;
      await line.update({ amount: '0.00', snapshot: { ...(line.snapshot || {}), originalAmount: toMajorUnitsNumber(toMinorUnits(line.amount)), amount: 0, waived: true, waivedAmount: toMajorUnitsNumber(waivedMinor) } }, { transaction });
    }
    if (!updatedJoiningLine && InvoiceLine) await InvoiceLine.create({ invoiceId: invoice.id, type: 'JOINING_FEE', description: 'Joining fee (waived)', quantity: 1, unitAmount: toMajorUnitsNumber(waivedMinor), amount: '0.00', currency: payment.currency || snapshots?.currency || 'PKR', snapshot: { ...adjustedJoiningLine, originalAmount: toMajorUnitsNumber(waivedMinor), waived: true } }, { transaction });
    await invoice.update({
      discountAmount: fromMinorUnits(toMinorUnits(invoice.discountAmount || 0) + waivedMinor),
      totalAmount: fromMinorUnits(nextTotalMinor),
    }, { transaction });
    let audit;
    try {
      audit = await AuditLog.create({
        branchId: payment.branchId || subscription.branchId || null,
        actorUserId,
        actorRoleKey,
        action: ACTION,
        targetType: 'Payment',
        targetId: String(payment.id),
        beforeState: { originalAmount: toMajorUnitsNumber(originalAmountMinor), originalLines: quotedLines },
        afterState: {
          originalAmount: toMajorUnitsNumber(originalAmountMinor),
          finalAmount: toMajorUnitsNumber(nextTotalMinor),
          waivedAmount: toMajorUnitsNumber(waivedMinor),
          reason: cleanReason,
          trigger,
          adjustedLines: nextLines,
          invoiceId: invoice.id,
          subscriptionId: subscription.id,
          ...(options.waiverRequest ? {
            waiverRequestId: options.waiverRequest.id,
            requestedBy: options.waiverRequest.requestedBy,
            approvedBy: options.waiverRequest.decidedBy,
            requestedAt: options.waiverRequest.requestedAt,
            approvedAt: options.waiverRequest.decidedAt,
          } : {}),
        },
      }, { transaction });
    } catch {
      throw createError('The joining-fee waiver audit could not be saved.', 500, 'joining_fee_waiver_audit_failed');
    }
    if (!audit) throw createError('The joining-fee waiver audit could not be saved.', 503, 'joining_fee_waiver_audit_failed');
    if (options.waiverRequest) await tenantDb.models.JoiningFeeWaiverRequest.update({ openTargetId: null }, { where: { id: options.waiverRequest.id, status: 'APPROVED' }, transaction });
    return { payment, invoice, waivedAmount: toMajorUnitsNumber(waivedMinor), alreadyApplied: false, adjustedLines: nextLines };
  };
  return options.transaction ? applyInTransaction(options.transaction) : tenantDb.sequelize.transaction(applyInTransaction);
};

const applyFamily = async (tenantDb, paymentId, actorUserId, reason, actorRoleKey = 'HOST', trigger = 'COLLECT', options = {}) => {
  const cleanReason = validateReason(reason);
  const applyInTransaction = async (transaction) => {
    const { Payment, FamilySubscription, Invoice, InvoiceLine, FamilyMember, AuditLog } = tenantDb.models;
    const payment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!payment || payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) throw createError('Family payment not found.', 404, 'family_payment_not_found');
    assertNotOnlinePayment(payment);
    assertCollectionMethodAllowed(payment, options.collectionMethod);
    if (payment.status !== 'PENDING') throw createError('A joining fee cannot be waived after payment is collected.', 409, 'payment_already_collected');
    const link = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId, transaction);
    const family = link && await FamilySubscription.findByPk(link.family.id, { transaction, lock: transaction.LOCK.UPDATE });
    if (options.waiverRequest) {
      const validation = await require('./joining-fee-waiver-request.service').validateApprovedForCollection(tenantDb, options.waiverRequest, {
        paymentId: payment.id, collectionMethod: options.collectionMethod || payment.method,
        startDate: options.startDate, actorUserId, transaction,
      });
      if (!validation.valid) return { waiverRequestCancelled: true, cancelReason: validation.cancelReason };
      options = { ...options, waiverRequest: validation.request };
    }
    if (!family || family.status !== 'PENDING' || family.paymentId !== payment.id) throw createError('Family collection is no longer awaiting collection.', 409, 'family_collection_not_collectable');
    const prior = await adjustmentForPayment(tenantDb, payment.id, transaction);
    if (prior) return { payment, alreadyApplied: true, waivedAmount: Number(prior.afterState?.waivedAmount || 0) };
    const invoice = family.invoiceId && await Invoice.findByPk(family.invoiceId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!invoice || invoice.status !== 'ISSUED') throw createError('The issued family invoice was not found.', 409, 'joining_fee_invoice_unavailable');
    const lines = await InvoiceLine.findAll({ where: { invoiceId: invoice.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
    const joiningLines = lines.filter((line) => line.type === 'JOINING_FEE' && toMinorUnits(line.amount) > 0);
    const waivedMinor = joiningLines.reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
    if (waivedMinor <= 0) throw createError('This family does not owe a joining fee.', 409, 'joining_fee_not_owed');
    const originalAmountMinor = toMinorUnits(payment.amount);
    if (originalAmountMinor < waivedMinor) throw createError('The joining fee exceeds the pending family payment amount.', 409, 'joining_fee_waiver_unavailable');
    const nextTotalMinor = originalAmountMinor - waivedMinor;
    const originalLines = lines.map((line) => ({ ...line.get({ plain: true }), snapshot: line.snapshot || null }));
    const nextLines = originalLines.map((line) => line.type === 'JOINING_FEE' && toMinorUnits(line.amount) > 0
      ? { ...line, amount: 0, waived: true, originalAmount: toMajorUnitsNumber(toMinorUnits(line.amount)) }
      : line);
    await payment.update({ amount: fromMinorUnits(nextTotalMinor) }, { transaction });
    for (const line of joiningLines) {
      await line.update({ amount: '0.00', snapshot: { ...(line.snapshot || {}), originalAmount: toMajorUnitsNumber(toMinorUnits(line.amount)), amount: 0, waived: true } }, { transaction });
    }
    await invoice.update({ discountAmount: fromMinorUnits(toMinorUnits(invoice.discountAmount || 0) + waivedMinor), totalAmount: fromMinorUnits(nextTotalMinor) }, { transaction });
    const request = options.waiverRequest || null;
    await AuditLog.create({ branchId: family.branchId, actorUserId: request?.decidedBy || actorUserId, actorRoleKey,
      action: ACTION, targetType: 'Payment', targetId: String(payment.id), beforeState: { originalAmount: toMajorUnitsNumber(originalAmountMinor), originalLines },
      afterState: { originalAmount: toMajorUnitsNumber(originalAmountMinor), finalAmount: toMajorUnitsNumber(nextTotalMinor),
        waivedAmount: toMajorUnitsNumber(waivedMinor), reason: cleanReason, trigger, adjustedLines: nextLines,
        invoiceId: invoice.id, familyId: family.id,
        ...(request ? { waiverRequestId: request.id, requestedBy: request.requestedBy, approvedBy: request.decidedBy, requestedAt: request.requestedAt, approvedAt: request.decidedAt } : {}) },
    }, { transaction });
    if (request) await tenantDb.models.JoiningFeeWaiverRequest.update({ openTargetId: null }, { where: { id: request.id, status: 'APPROVED' }, transaction });
    return { payment, invoice, waivedAmount: toMajorUnitsNumber(waivedMinor), alreadyApplied: false, adjustedLines: nextLines };
  };
  return options.transaction ? applyInTransaction(options.transaction) : tenantDb.sequelize.transaction(applyInTransaction);
};

module.exports = { ACTION, ONLINE_REFUSAL, OFFLINE_METHODS, parseFlag, isOnlinePayment, assertNotOnlinePayment, validateReason, adjustedLines, effectiveQuotedLines, apply, applyFamily, adjustmentForPayment, recordQuote };
