const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const waiver = require('./joining-fee-waiver.service');

const stable = (value) => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])])) : value;
const same = (left, right) => JSON.stringify(stable(left)) === JSON.stringify(stable(right));
const dateText = (value) => value ? String(value instanceof Date ? value.toISOString() : value).slice(0, 10) : null;
const toPublic = (row) => {
  const value = typeof row?.get === 'function' ? row.get({ plain: true }) : row;
  return Object.fromEntries(['id', 'targetType', 'targetId', 'branchId', 'status', 'reason', 'requestedBy', 'requestedAt',
    'decidedBy', 'decidedAt', 'decisionNote', 'cancelReason', 'joiningFeeAmount'].filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
};

const targetState = async (tenantDb, targetType, targetId, options = {}) => {
  const { lock = null, transaction = null } = options;
  const { Payment, FamilySubscription, MemberSubscription, MembershipPlan, Invoice, InvoiceLine, MembershipPricingSnapshot } = tenantDb.models;
  let family = null;
  let payment;
  if (targetType === 'FAMILY') {
    family = await FamilySubscription.findByPk(targetId, { ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
    if (!family || family.status !== 'PENDING' || !family.paymentId) throw createError('Family collection not found or no longer awaiting collection.', 404, 'family_collection_not_found');
    payment = await Payment.findByPk(family.paymentId, { ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  } else {
    payment = await Payment.findByPk(targetId, { ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  }
  if (!payment || payment.status !== 'PENDING' || payment.collectedAt || payment.collectedBy || payment.staffCollectedBy) {
    throw createError('This payment is not awaiting collection.', 409, 'payment_not_awaiting_collection');
  }
  if (payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) throw createError('A membership collection is required.', 422, 'joining_fee_waiver_unavailable');
  waiver.assertNotOnlinePayment(payment);
  const subscription = await MemberSubscription.findByPk(payment.referenceEntityId, { ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  if (!subscription || subscription.branchId !== payment.branchId) throw createError('Membership collection not found.', 404, 'subscription_not_found');
  if (['CANCELLED', 'REJECTED', 'FAILED'].includes(String(subscription.status).toUpperCase())) {
    throw createError('This membership is no longer awaiting collection.', 409, 'payment_not_awaiting_collection');
  }
  const familyLink = Object.prototype.hasOwnProperty.call(options, 'familyLink')
    ? options.familyLink
    : await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, subscription.id);
  if ((targetType === 'FAMILY') !== Boolean(familyLink)) throw createError('Choose the family collection target for this payment.', 422, 'waiver_target_type_invalid');
  if (family && familyLink.family.id !== family.id) throw createError('Family collection not found.', 404, 'family_collection_not_found');
  const invoice = family?.invoiceId
    ? await Invoice.findByPk(family.invoiceId, { ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) })
    : await Invoice.findOne({ where: { referenceEntityId: subscription.id, status: 'ISSUED' }, order: [['createdAt', 'DESC']], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  if (!invoice || invoice.status !== 'ISSUED') throw createError('The issued membership invoice was not found.', 409, 'joining_fee_invoice_unavailable');
  const lines = await InvoiceLine.findAll({ where: { invoiceId: invoice.id }, order: [['id', 'ASC']], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  const joiningFeeAmount = lines.filter((line) => line.type === 'JOINING_FEE').reduce((sum, line) => sum + Number(line.amount || 0), 0);
  if (joiningFeeAmount <= 0) throw createError('This membership does not owe a joining fee.', 409, 'joining_fee_not_owed');
  const subscriptions = family
    ? await tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id, memberSubscriptionId: { [Op.ne]: null } }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) })
    : [{ memberSubscriptionId: subscription.id }];
  const familyPlan = family && await tenantDb.models.FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['id', 'pricingOptionId', 'updatedAt'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  const pricingOption = familyPlan?.pricingOptionId
    ? await tenantDb.models.MembershipPricingOption.findByPk(familyPlan.pricingOptionId, { attributes: ['id', 'updatedAt', 'price', 'durationUnit', 'durationValue'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) })
    : null;
  const snapshot = {
    paymentId: payment.id,
    method: String(payment.method || '').toUpperCase(),
    amount: Number(payment.amount),
    currency: String(payment.currency || invoice.currency || 'PKR').toUpperCase(),
    invoiceId: invoice.id,
    familyId: family?.id || null,
    familyPlanId: familyPlan?.id || null,
    familyPlanUpdatedAt: familyPlan?.updatedAt ? new Date(familyPlan.updatedAt).toISOString() : null,
    pricingOptionId: pricingOption?.id || null,
    pricingOptionUpdatedAt: pricingOption?.updatedAt ? new Date(pricingOption.updatedAt).toISOString() : null,
    pricingOptionPrice: pricingOption ? Number(pricingOption.price) : null,
    durationUnit: pricingOption?.durationUnit || null,
    durationValue: pricingOption?.durationValue || null,
    quoteId: family?.quoteId || (await MembershipPricingSnapshot.findOne({ where: { paymentId: payment.id }, attributes: ['quoteId'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) }))?.quoteId || null,
    subscriptions: await Promise.all(subscriptions.map(async (row) => {
      const sub = await MemberSubscription.findByPk(row.memberSubscriptionId, { attributes: ['id', 'membershipPlanId', 'pricingOptionId', 'startDate'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
      const plan = sub?.membershipPlanId ? await MembershipPlan.findByPk(sub.membershipPlanId, { attributes: ['updatedAt', 'price', 'joiningFee'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) }) : null;
      const option = sub?.pricingOptionId ? await tenantDb.models.MembershipPricingOption.findByPk(sub.pricingOptionId, { attributes: ['updatedAt', 'price', 'durationUnit', 'durationValue'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) }) : null;
      return { id: sub?.id || null, planId: sub?.membershipPlanId || null, planUpdatedAt: plan?.updatedAt ? new Date(plan.updatedAt).toISOString() : null,
        planPrice: plan ? Number(plan.price) : null, planJoiningFee: plan ? Number(plan.joiningFee) : null,
        pricingOptionId: sub?.pricingOptionId || null, optionUpdatedAt: option?.updatedAt ? new Date(option.updatedAt).toISOString() : null,
        optionPrice: option ? Number(option.price) : null, optionDurationUnit: option?.durationUnit || null, optionDurationValue: option?.durationValue || null,
        startDate: dateText(sub?.startDate) };
    })),
  };
  const plans = await MembershipPlan.findAll({ where: { id: { [Op.in]: snapshot.subscriptions.map((row) => row.planId).filter(Boolean) } }, attributes: ['id', 'joiningFee'], ...(transaction ? { transaction } : {}), ...(lock ? { lock } : {}) });
  if (!plans.some((plan) => Number(plan.joiningFee || 0) > 0)) throw createError('This membership does not owe a joining fee.', 409, 'joining_fee_not_owed');
  return { targetType, targetId: targetType === 'FAMILY' ? family.id : payment.id, branchId: payment.branchId, payment, family, invoice, joiningFeeAmount, snapshot };
};

const audit = async (tenantDb, request, actorUserId, action, extra = {}, transaction = null) => {
  await tenantDb.models.AuditLog.create({
    branchId: request.branchId,
    actorUserId,
    actorRoleKey: 'HOST',
    action,
    targetType: 'JoiningFeeWaiverRequest',
    targetId: request.id,
    beforeState: action.endsWith('.decided') ? { status: 'PENDING' } : null,
    afterState: { targetType: request.targetType, targetId: request.targetId, status: request.status, reason: request.reason,
      joiningFeeAmount: Number(request.joiningFeeAmount), requestedBy: request.requestedBy, requestedAt: request.requestedAt,
      decidedBy: request.decidedBy || null, decidedAt: request.decidedAt || null, decisionNote: request.decisionNote || null, ...extra },
  }, transaction ? { transaction } : {});
};

const create = async (req, { targetType, targetId, reason }) => {
  const cleanReason = waiver.validateReason(reason);
  if (!['PAYMENT', 'FAMILY'].includes(targetType)) throw createError('targetType must be PAYMENT or FAMILY.', 422, 'validation_failed');
  const actorId = req.user.id || req.user.sub;
  const state = await targetState(req.tenantDb, targetType, targetId);
  const access = require('../utils/branchAccess.utils');
  if (!(await access.hasBranchAccess(req, state.branchId, 'payments.record'))) throw createError('You do not have permission to record collections at this branch.', 403, 'permission_denied');
  if (await access.hasBranchAccess(req, state.branchId, 'payments.waive_joining_fee')) {
    throw createError('You already have permission to waive this joining fee. Use the direct joining-fee waiver action.', 409, 'waiver_direct_action_required');
  }
  const Request = req.tenantDb.models.JoiningFeeWaiverRequest;
  const existing = await Request.findOne({ where: { targetType, targetId, status: { [Op.in]: ['PENDING', 'APPROVED'] } }, order: [['requestedAt', 'DESC'], ['id', 'ASC']] });
  if (existing) throw createError(existing.status === 'PENDING' ? 'A waiver request is already open for this collection.' : 'A waiver has already been approved for this collection.', 409, existing.status === 'PENDING' ? 'waiver_request_already_open' : 'waiver_already_approved');
  const now = new Date();
  let request;
  try {
    request = await Request.create({ targetType, targetId, branchId: state.branchId, status: 'PENDING', reason: cleanReason,
      requestedBy: actorId, requestedAt: now, joiningFeeAmount: state.joiningFeeAmount,
      targetSnapshot: state.snapshot, openTargetId: targetId });
  } catch (error) {
    if (error?.name === 'SequelizeUniqueConstraintError') throw createError('A waiver request is already open for this collection.', 409, 'waiver_request_already_open');
    throw error;
  }
  await audit(req.tenantDb, request, actorId, 'joining_fee_waiver.requested');
  const approvalService = require('./approval.service');
  const policy = await approvalService.policyFor(req.tenantDb, state.branchId, 'payments.waive_joining_fee');
  await approvalService.notifyApprovers({ tenantDb: req.tenantDb, organizationId: req.organizationId || req.user.organizationId, userId: actorId },
    { id: request.id, targetType, targetId, branchId: state.branchId, requestedBy: actorId, actionKey: 'payments.waive_joining_fee', summary: 'Joining-fee waiver request' }, policy);
  return request;
};

const listPending = async (req, branchId = null) => {
  const access = require('../utils/branchAccess.utils');
  const { JoiningFeeWaiverRequest: Request } = req.tenantDb.models;
  let branches;
  if (branchId) {
    if (!(await access.hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) throw createError('You do not have permission to review waiver requests at this branch.', 403, 'permission_denied');
    branches = [branchId];
  } else {
    branches = await access.branchIdsWithPermission(req, 'payments.waive_joining_fee');
    if (branches === null) branches = (await req.tenantDb.models.Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] })).map((row) => row.id);
    else if (!branches.length) throw createError('You do not have permission to review waiver requests at any branch.', 403, 'permission_denied');
  }
  if (!branches.length) return [];
  const rows = await Request.findAll({ where: { status: 'PENDING', branchId: { [Op.in]: branches } }, order: [['requestedAt', 'ASC'], ['id', 'ASC']], limit: 200 });
  const { User } = require('../models/platform');
  const ids = [...new Set(rows.map((row) => row.requestedBy))];
  const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'fullName'], raw: true }) : [];
  const names = new Map(users.map((user) => [user.id, user.fullName]));
  return Promise.all(rows.map(async (row) => {
    const state = await targetState(req.tenantDb, row.targetType, row.targetId).catch(() => null);
    const branch = await req.tenantDb.models.Branch.findByPk(row.branchId, { attributes: ['branchName', 'currency'] });
    const subscription = state?.payment?.referenceEntityId
      ? await req.tenantDb.models.MemberSubscription.findByPk(state.payment.referenceEntityId, { attributes: ['userId', 'membershipPlanId'] }) : null;
    const plan = row.targetType === 'FAMILY' && state?.family
      ? await req.tenantDb.models.FamilyMembershipPlan.findByPk(state.family.familyPlanId, { attributes: ['name'] })
      : (subscription?.membershipPlanId ? await req.tenantDb.models.MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['name'] }) : null);
    const canViewPii = await access.hasBranchAccess(req, row.branchId, 'members.pii.view');
    const member = canViewPii && subscription?.userId
      ? await User.findByPk(subscription.userId, { attributes: ['fullName'], raw: true }) : null;
    return { ...toPublic(row), requester: { id: row.requestedBy, name: names.get(row.requestedBy) || null },
      memberName: member?.fullName || null, planName: plan?.name || null, branchName: branch?.branchName || null,
      currency: state?.payment?.currency || branch?.currency || 'PKR' };
  }));
};

const decide = async (req, requestId, { decision, decisionNote = null }) => {
  if (!['APPROVE', 'DECLINE'].includes(decision)) throw createError('decision must be APPROVE or DECLINE.', 422, 'validation_failed');
  if (decisionNote != null && (typeof decisionNote !== 'string' || decisionNote.trim().length > 500)) throw createError('decisionNote must be at most 500 characters.', 422, 'validation_failed');
  const row = await req.tenantDb.models.JoiningFeeWaiverRequest.findByPk(requestId);
  if (!row) throw createError('Waiver request not found.', 404, 'waiver_request_not_found');
  if (!(await require('../utils/branchAccess.utils').hasBranchAccess(req, row.branchId, 'payments.waive_joining_fee'))) throw createError('You do not have permission to decide waiver requests at this branch.', 403, 'permission_denied');
  if (row.status !== 'PENDING') throw createError('This waiver request has already been decided.', 409, 'waiver_request_decided');
  const actorId = req.user.id || req.user.sub;
  if (String(row.requestedBy) === String(actorId)) {
    throw createError('You cannot approve or decline your own waiver request.', 409, 'waiver_self_decision_forbidden');
  }
  let state;
  try { state = await targetState(req.tenantDb, row.targetType, row.targetId); }
  catch (error) {
    await cancel(req.tenantDb, row, req.user.id || req.user.sub, 'COLLECTION_NO_LONGER_AWAITING');
    throw createError('The collection changed. Request a new joining-fee waiver.', 409, 'waiver_request_stale');
  }
  if (!same(row.targetSnapshot, state.snapshot) || Number(row.joiningFeeAmount) !== Number(state.joiningFeeAmount)) {
    await cancel(req.tenantDb, row, req.user.id || req.user.sub, 'TARGET_CHANGED_BEFORE_DECISION');
    throw createError('The collection changed. Request a new joining-fee waiver.', 409, 'waiver_request_stale');
  }
  const decidedAt = new Date();
  const status = decision === 'APPROVE' ? 'APPROVED' : 'DECLINED';
  const [updated] = await req.tenantDb.models.JoiningFeeWaiverRequest.update({ status, decidedBy: actorId, decidedAt,
    decisionNote: decisionNote == null ? null : decisionNote.trim() || null, openTargetId: status === 'APPROVED' ? row.targetId : null }, { where: { id: row.id, status: 'PENDING' } });
  if (!updated) throw createError('This waiver request has already been decided.', 409, 'waiver_request_decided');
  await row.reload();
  await audit(req.tenantDb, row, actorId, 'joining_fee_waiver.decided', { decision });
  return row;
};

const cancel = async (tenantDb, row, actorId, note = 'QUOTE_CHANGED', transaction = null) => {
  if (!row?.id) return false;
  const cancelInTransaction = async (tx) => {
    const options = { transaction: tx, lock: tx.LOCK.UPDATE };
    const current = await tenantDb.models.JoiningFeeWaiverRequest.findByPk(row.id, options);
    if (!current || !['PENDING', 'APPROVED'].includes(current.status)) return false;

    // The applied waiver adjustment is the durable marker written in the same
    // transaction as collection. Lock the request first: a concurrent collector
    // either sees this cancellation before applying, or this check sees the
    // committed adjustment and leaves the approved request intact.
    let paymentId = current.targetType === 'PAYMENT' ? current.targetId : null;
    if (current.targetType === 'FAMILY') {
      const family = await tenantDb.models.FamilySubscription.findByPk(current.targetId, {
        attributes: ['paymentId'], transaction: tx,
      });
      paymentId = family?.paymentId || null;
    }
    if (paymentId) {
      const adjustment = await waiver.adjustmentForPayment(tenantDb, paymentId, tx);
      if (adjustment?.afterState?.waiverRequestId === current.id) return false;
    }

    const [updated] = await tenantDb.models.JoiningFeeWaiverRequest.update({
      status: 'CANCELLED', decidedBy: actorId || null, decidedAt: new Date(),
      cancelReason: note.slice(0, 500), openTargetId: null,
    }, { where: { id: current.id, status: { [Op.in]: ['PENDING', 'APPROVED'] } }, transaction: tx });
    if (!updated) return false;
    await current.reload({ transaction: tx });
    await audit(tenantDb, current, actorId, 'joining_fee_waiver.decided', { decision: 'CANCELLED' }, tx);
    return true;
  };
  return transaction ? cancelInTransaction(transaction) : tenantDb.sequelize.transaction(cancelInTransaction);
};

// Collection is a second trust boundary: preview/authorization can race with a
// quote edit. Call only after payment, subscription/family, invoice and lines
// are locked in the collection transaction. A failed check is committed as a
// cancellation by the caller, then returned to the client as a 409.
const validateApprovedForCollection = async (tenantDb, request, {
  paymentId, collectionMethod = null, startDate = null, actorUserId = null, transaction,
}) => {
  if (!request || !transaction) return { valid: true, request };
  const row = await tenantDb.models.JoiningFeeWaiverRequest.findByPk(request.id, {
    transaction, lock: transaction.LOCK.UPDATE,
  });
  if (!row || row.status !== 'APPROVED') return { valid: false, code: 'waiver_request_stale', cancelReason: null };

  let state;
  try {
    state = await targetState(tenantDb, row.targetType, row.targetId, {
      transaction, lock: transaction.LOCK.UPDATE,
    });
  } catch (error) {
    const cancelReason = error?.code === 'joining_fee_waiver_not_allowed_online' ? 'PAYMENT_METHOD_CHANGED'
      : ['payment_not_awaiting_collection', 'family_collection_not_found', 'joining_fee_invoice_unavailable'].includes(error?.code)
        ? 'COLLECTION_NO_LONGER_AWAITING' : 'QUOTE_CHANGED_AT_COLLECTION';
    await cancel(tenantDb, row, actorUserId, cancelReason, transaction);
    return { valid: false, code: 'waiver_request_quote_changed_at_collection', cancelReason };
  }

  const targetMatches = row.targetType === state.targetType
    && String(row.targetId) === String(state.targetId)
    && String(state.payment.id) === String(paymentId);
  const expectedMethod = String(row.targetSnapshot?.method || '').toUpperCase();
  const methodChanged = (collectionMethod && String(collectionMethod).toUpperCase() !== expectedMethod)
    || String(state.payment.method || '').toUpperCase() !== expectedMethod;
  const requestedDateChanged = startDate
    && !row.targetSnapshot?.subscriptions?.some((sub) => sub.startDate === dateText(startDate));
  const storedDateChanged = row.targetSnapshot?.subscriptions?.some((oldSub) => {
    const current = state.snapshot.subscriptions.find((sub) => String(sub.id) === String(oldSub.id));
    return !current || current.startDate !== oldSub.startDate;
  });
  const snapshotChanged = !same(row.targetSnapshot, state.snapshot)
    || Number(row.joiningFeeAmount) !== Number(state.joiningFeeAmount)
    || String(row.targetSnapshot?.currency || '').toUpperCase() !== String(state.snapshot.currency || '').toUpperCase();
  if (!targetMatches || methodChanged || requestedDateChanged || storedDateChanged || snapshotChanged) {
    const cancelReason = methodChanged ? 'PAYMENT_METHOD_CHANGED'
      : (requestedDateChanged || storedDateChanged) ? 'START_DATE_CHANGED'
        : 'QUOTE_CHANGED_AT_COLLECTION';
    await cancel(tenantDb, row, actorUserId, cancelReason, transaction);
    return { valid: false, code: 'waiver_request_quote_changed_at_collection', cancelReason };
  }
  return { valid: true, request: row };
};

const forPayment = async (tenantDb, payment) => {
  if (!payment) return null;
  const family = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
  const targetType = family ? 'FAMILY' : 'PAYMENT';
  const targetId = family ? family.family.id : payment.id;
  return tenantDb.models.JoiningFeeWaiverRequest.findOne({ where: { targetType, targetId, status: 'APPROVED' }, order: [['decidedAt', 'DESC'], ['id', 'ASC']] });
};

const latestForPayment = async (tenantDb, payment) => {
  if (!payment) return null;
  const family = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
  const targetType = family ? 'FAMILY' : 'PAYMENT';
  const targetId = family ? family.family.id : payment.id;
  return tenantDb.models.JoiningFeeWaiverRequest.findOne({ where: { targetType, targetId }, order: [['requestedAt', 'DESC'], ['id', 'DESC']] });
};

const validateLatestOpenRequest = async (tenantDb, payment, { method = null, startDate = null, actorUserId = null } = {}) => {
  const row = await latestForPayment(tenantDb, payment);
  if (!row || !['PENDING', 'APPROVED'].includes(row.status)) return row;
  let state;
  try { state = await targetState(tenantDb, row.targetType, row.targetId); }
  catch { await cancel(tenantDb, row, actorUserId, 'COLLECTION_NO_LONGER_AWAITING'); return row.reload(); }
  let cancelReason = null;
  if (!same(row.targetSnapshot, state.snapshot) || Number(row.joiningFeeAmount) !== Number(state.joiningFeeAmount)) cancelReason = 'QUOTE_CHANGED';
  else if (method && String(method).toUpperCase() !== row.targetSnapshot.method) cancelReason = 'PAYMENT_METHOD_CHANGED';
  else if (startDate && !row.targetSnapshot.subscriptions.some((sub) => sub.startDate === dateText(startDate))) cancelReason = 'START_DATE_CHANGED';
  if (cancelReason) await cancel(tenantDb, row, actorUserId, cancelReason);
  return row.reload();
};

const requestAvailability = async (tenantDb, payment, { canRecord = false, canWaive = false, familyLink: knownFamilyLink } = {}) => {
  const denied = (reasonCode) => ({ allowed: false, reasonCode });
  if (!canRecord) return denied('permission_denied');
  if (payment?.status !== 'PENDING' || payment.collectedAt || payment.collectedBy || payment.staffCollectedBy) return denied('payment_not_awaiting_collection');
  if (canWaive) return denied('direct_waiver_available');
  let state;
  const familyLink = knownFamilyLink === undefined
    ? (payment?.referenceEntityId ? await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId) : null)
    : knownFamilyLink;
  try { state = await targetState(tenantDb, familyLink ? 'FAMILY' : 'PAYMENT', familyLink?.family?.id || payment?.id, { familyLink }); }
  catch (error) { return denied(error.code || 'joining_fee_waiver_unavailable'); }
  const existing = await tenantDb.models.JoiningFeeWaiverRequest.findOne({ where: { targetType: state.targetType, targetId: state.targetId, status: { [Op.in]: ['PENDING', 'APPROVED'] } }, order: [['requestedAt', 'DESC'], ['id', 'ASC']] });
  if (existing) return denied(existing.status === 'PENDING' ? 'waiver_request_already_open' : 'waiver_already_approved');
  return { allowed: true, reasonCode: null };
};

const directAvailability = async (tenantDb, payment, canWaive = false, { familyLink: knownFamilyLink } = {}) => {
  if (!canWaive) return { allowed: false, reasonCode: 'permission_denied' };
  if (payment?.status !== 'PENDING' || payment.collectedAt || payment.collectedBy || payment.staffCollectedBy) {
    return { allowed: false, reasonCode: 'payment_not_awaiting_collection' };
  }
  const family = knownFamilyLink === undefined
    ? (payment?.referenceEntityId ? await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId) : null)
    : knownFamilyLink;
  try {
    await targetState(tenantDb, family ? 'FAMILY' : 'PAYMENT', family?.family?.id || payment?.id, { familyLink: family });
    return { allowed: true, reasonCode: null };
  } catch (error) { return { allowed: false, reasonCode: error.code || 'joining_fee_waiver_unavailable' }; }
};

const cancelOpenForPayment = async (tenantDb, payment, actorUserId, note = 'COLLECTION_WITHOUT_APPROVED_WAIVER') => {
  if (!payment?.referenceEntityId) return false;
  const family = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
  const targetType = family ? 'FAMILY' : 'PAYMENT';
  const targetId = family ? family.family.id : payment.id;
  const row = await tenantDb.models.JoiningFeeWaiverRequest.findOne({ where: { targetType, targetId, status: { [Op.in]: ['PENDING', 'APPROVED'] } }, order: [['requestedAt', 'ASC'], ['id', 'ASC']] });
  return row ? cancel(tenantDb, row, actorUserId, note) : false;
};

const effectiveForPayment = async (tenantDb, payment, { method = null, startDate = null, actorUserId = null } = {}) => {
  const row = await forPayment(tenantDb, payment);
  if (!row) return null;
  const priorAdjustment = await waiver.adjustmentForPayment(tenantDb, payment.id);
  if (priorAdjustment?.afterState?.waiverRequestId === row.id) return { ...row.get({ plain: true }), alreadyApplied: true };
  let state;
  try { state = await targetState(tenantDb, row.targetType, row.targetId); }
  catch {
    await cancel(tenantDb, row, actorUserId, 'COLLECTION_NO_LONGER_AWAITING');
    return null;
  }
  const current = { ...state.snapshot };
  const changed = !same(row.targetSnapshot, current)
    || Number(row.joiningFeeAmount) !== Number(state.joiningFeeAmount)
    || (method && String(method).toUpperCase() !== row.targetSnapshot.method)
    || (startDate && !row.targetSnapshot.subscriptions.some((sub) => sub.startDate === dateText(startDate)));
  if (changed) {
    const cancelReason = method && String(method).toUpperCase() !== row.targetSnapshot.method ? 'PAYMENT_METHOD_CHANGED'
      : startDate && !row.targetSnapshot.subscriptions.some((sub) => sub.startDate === dateText(startDate)) ? 'START_DATE_CHANGED' : 'QUOTE_CHANGED';
    await cancel(tenantDb, row, actorUserId, cancelReason);
    return null;
  }
  return row;
};

const verificationDetails = async (tenantDb, paymentId) => {
  const payment = await tenantDb.models.Payment.findByPk(paymentId, { attributes: ['id', 'referenceEntityId'] });
  if (!payment) return null;
  const adjustment = await waiver.adjustmentForPayment(tenantDb, payment.id);
  const appliedRequestId = adjustment?.afterState?.waiverRequestId || null;
  let row = appliedRequestId ? await tenantDb.models.JoiningFeeWaiverRequest.findOne({ where: { id: appliedRequestId, status: 'APPROVED' } }) : null;
  if (!row) {
    const family = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
    const targetType = family ? 'FAMILY' : 'PAYMENT';
    const targetId = family ? family.family.id : payment.id;
    row = await tenantDb.models.JoiningFeeWaiverRequest.findOne({
      where: { targetType, targetId, status: 'APPROVED' }, order: [['decidedAt', 'DESC'], ['id', 'ASC']],
    });
  }
  if (!row) return null;
  const { User } = require('../models/platform');
  const ids = [...new Set([row.requestedBy, row.decidedBy].filter(Boolean))];
  const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'fullName'], raw: true }) : [];
  const names = new Map(users.map((user) => [user.id, user.fullName]));
  return { id: row.id, status: row.status, reason: row.reason, joiningFeeAmount: Number(row.joiningFeeAmount),
    requester: { id: row.requestedBy, name: names.get(row.requestedBy) || null }, requestedAt: row.requestedAt,
    approvedBy: { id: row.decidedBy, name: names.get(row.decidedBy) || null }, approvedAt: row.decidedAt };
};

const latestDetailsForPayment = async (tenantDb, paymentId) => {
  const payment = await tenantDb.models.Payment.findByPk(paymentId, { attributes: ['id', 'referenceEntityId'] });
  const row = await latestForPayment(tenantDb, payment);
  if (!row) return null;
  const { User } = require('../models/platform');
  const ids = [...new Set([row.requestedBy, row.decidedBy].filter(Boolean))];
  const users = ids.length ? await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'fullName'], raw: true }) : [];
  const names = new Map(users.map((user) => [user.id, user.fullName]));
  return { id: row.id, targetType: row.targetType, targetId: row.targetId, status: row.status, reason: row.reason,
    joiningFeeAmount: Number(row.joiningFeeAmount), requestedAt: row.requestedAt, decidedAt: row.decidedAt || null,
    decisionNote: row.decisionNote || null, cancelReason: row.cancelReason || null,
    requester: { id: row.requestedBy, name: names.get(row.requestedBy) || null },
    ...(row.decidedBy ? { approver: { id: row.decidedBy, name: names.get(row.decidedBy) || null } } : {}) };
};

module.exports = { create, listPending, decide, cancel, targetState, forPayment, latestForPayment, validateLatestOpenRequest, validateApprovedForCollection, requestAvailability, directAvailability, cancelOpenForPayment, effectiveForPayment, verificationDetails, latestDetailsForPayment, toPublic };
