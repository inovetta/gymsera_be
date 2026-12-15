const { Op, UniqueConstraintError } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { addDays, businessTimeInstant } = require('../utils/business-date.utils');
const { computeBusinessDate } = require('./ledger.service');
const audit = require('./audit.service');
const { likeContains } = require('../utils/sql-like');

const FREEZE_ACTIVE = ['APPROVED'];
const FREEZE_USED = ['APPROVED', 'COMPLETED', 'ENDED_EARLY'];
const coded = (message, status, code, details = null) => {
  const err = createError(message, status, code);
  if (details) err.details = details;
  return err;
};
const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
const dateOnly = (d) => String(d).slice(0, 10);
const reminderEligible = (sub, reminder, branchToday) => Boolean(sub
  && branchToday
  && ['ACTIVE', 'FROZEN'].includes(sub.status)
  && dateOnly(sub.endDate) === dateOnly(reminder.endDate)
  && dateOnly(sub.endDate) > branchToday);

const addStatus = async (tenantDb, subscriptionId, type, title, message, deepLink, event, extra = {}) => {
  const { MembershipFreeze, MemberSubscription } = tenantDb.models;
  const sub = await MemberSubscription.findByPk(subscriptionId);
  if (!sub) return;
  const userId = type === 'freeze_requested' ? null : sub.userId;
  const notifications = require('./notifications.service');
  if (userId) await notifications.createNotification({
    userId, role: 'traveler', type, title, message, deepLink,
    metadataJson: { event, type, route: deepLink, subscriptionId, ...extra },
  }).catch(() => {});
  if (type !== 'freeze_requested') return;
  const request = await MembershipFreeze.findOne({ where: { subscriptionId, status: 'PENDING' }, order: [['createdAt', 'DESC']] });
  if (!request) return;
  const { RoleAssignment, RoleAssignmentBranch } = tenantDb.models;
  const assignments = await RoleAssignment.findAll({
    where: { status: 'ACTIVE', roleKey: ['OWNER', 'ORG_ADMIN', 'MANAGER'] },
    include: RoleAssignmentBranch ? [{ model: RoleAssignmentBranch, as: 'branchLinks', required: false }] : [],
  });
  const recipients = new Set(assignments.filter((a) => a.userId && (a.scopeType === 'ORG' || (a.branchLinks || []).some((l) => l.branchId === sub.branchId))).map((a) => a.userId));
  const owner = tenantDb.organizationId && await require('../models/platform').Tenant.findByPk(tenantDb.organizationId, { attributes: ['ownerUserId'] });
  if (owner?.ownerUserId) recipients.add(owner.ownerUserId);
  for (const staffId of recipients) await notifications.createNotification({
    userId: staffId, role: 'staff', type: 'freeze_requested', title: 'Freeze request received',
    message: 'A member requested a membership freeze. Review it in Subscriptions.',
    deepLink: '/host/subscriptions', metadataJson: { event: 'freeze_requested', type: 'freeze_requested', route: '/host/subscriptions', subscriptionId, freezeRequestId: request.id, branchId: sub.branchId },
  }).catch(() => {});
};

const reminderAt = (endDate, daysBefore, timezone) => {
  const day = addDays(endDate, -daysBefore);
  return businessTimeInstant(day, 10, 0, timezone);
};

const scheduleReminder = async (tenantDb, sub, daysBefore) => {
  const { MembershipReminder, Branch } = tenantDb.models;
  const branch = await Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone'] });
  const timezone = branch?.timezone || 'Asia/Karachi';
  const existing = await MembershipReminder.findOne({ where: { subscriptionId: sub.id } });
  if (daysBefore == null) {
    if (existing) await existing.update({ status: 'CANCELLED' });
    return null;
  }
  const today = computeBusinessDate(new Date(), timezone);
  if (!['ACTIVE', 'FROZEN'].includes(sub.status) || !sub.endDate || dateOnly(sub.endDate) <= today) {
    throw coded('Reminders are available only for active or frozen memberships with an end date in the future', 422, 'reminder_not_available');
  }
  if (![1, 3, 7].includes(Number(daysBefore))) throw coded('daysBefore must be 1, 3, or 7', 422, 'invalid_reminder_days');
  const values = { userId: sub.userId, branchId: sub.branchId, daysBefore: Number(daysBefore), endDate: dateOnly(sub.endDate), remindAt: reminderAt(dateOnly(sub.endDate), Number(daysBefore), timezone), sentAt: null, status: 'SCHEDULED' };
  if (existing) { await existing.update(values); return existing.reload(); }
  return MembershipReminder.create({ subscriptionId: sub.id, ...values });
};

const notificationCard = (row) => row ? { daysBefore: row.daysBefore, remindAt: row.remindAt } : null;

const refreshReminderForEndDateChange = async (subscription) => {
  const tenantDb = { models: { MembershipReminder: subscription.sequelize.models.MembershipReminder, Branch: subscription.sequelize.models.Branch } };
  const row = await tenantDb.models.MembershipReminder.findOne({ where: { subscriptionId: subscription.id, status: { [Op.ne]: 'CANCELLED' } } });
  if (!row) return null;
  return scheduleReminder(tenantDb, subscription, row.daysBefore);
};

const describe = async (tenantDb, sub, { now = new Date(), price = null } = {}) => {
  const { MembershipFreeze, MembershipReminder, MembershipPlan, Branch, Payment, RefundRequest } = tenantDb.models;
  const branch = await Branch.findByPk(sub.branchId, { attributes: ['id', 'branchName', 'timezone'] });
  const timezone = branch?.timezone || 'Asia/Karachi';
  const today = computeBusinessDate(now, timezone);
  const plan = await MembershipPlan.findByPk(sub.membershipPlanId);
  const freezes = await MembershipFreeze.findAll({ where: { subscriptionId: sub.id, status: { [Op.in]: FREEZE_USED } } });
  const usedFreezeDays = freezes.reduce((n, f) => n + Number(f.actualDays ?? f.approvedDays ?? 0), 0);
  const elapsedFreezeDays = freezes.reduce((n, f) => {
    const approved = Number(f.actualDays ?? f.approvedDays ?? 0);
    const freezeEnd = addDays(dateOnly(f.startDate), Math.max(0, approved - 1));
    const through = today < freezeEnd ? today : freezeEnd;
    return n + (today < dateOnly(f.startDate) ? 0 : Math.max(0, daysBetween(dateOnly(f.startDate), through) + 1));
  }, 0);
  const totalDays = Math.max(0, daysBetween(dateOnly(sub.startDate), dateOnly(sub.endDate)) + 1);
  let usedDays = Math.max(0, Math.min(totalDays, daysBetween(dateOnly(sub.startDate), today) + 1));
  usedDays = Math.max(0, usedDays - Math.min(usedDays, elapsedFreezeDays));
  const approvedRows = await MembershipFreeze.findAll({ where: { subscriptionId: sub.id, status: 'APPROVED', startDate: { [Op.lte]: today } }, order: [['startDate', 'DESC']] });
  const activeFreeze = approvedRows.find((f) => addDays(dateOnly(f.startDate), Number(f.approvedDays || 0) - 1) >= today) || null;
  const pendingFreeze = await MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: 'PENDING' } });
  const allowanceDays = Number(plan?.freezeLimitDays || 0);
  const remainingFreezeDays = Math.max(0, allowanceDays - usedFreezeDays);
  const minStartDate = today;
  const latestByNotice = addDays(today, 30);
  const latestBeforeExpiry = addDays(dateOnly(sub.endDate), -1);
  const maxStartDate = latestBeforeExpiry < latestByNotice ? latestBeforeExpiry : latestByNotice;
  const payment = await Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: 'COMPLETED' }, order: [['paidAt', 'DESC'], ['createdAt', 'DESC']] });
  const refundRequest = await RefundRequest.findOne({ where: { subscriptionId: sub.id } });
  const refundService = require('./subscription-refund.service');
  const refundQuote = await refundService.quote(tenantDb, sub, { now });
  const unsettledPayment = await Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['STAFF_COLLECTED', 'COMPLETED'] } } });
  const canWithdraw = sub.status === 'PENDING' && !unsettledPayment;
  const liveRenewal = await Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['PENDING', 'STAFF_COLLECTED'] }, pendingChangeJson: { [Op.like]: likeContains('"type":"RENEW"') } } });
  const buyAgainBlockedReason = sub.status === 'PENDING' ? 'first_payment_pending'
    : liveRenewal ? 'renewal_pending'
      : (!plan || plan.status !== 'ACTIVE' || plan.isDeactivated || !plan.isPublic ? 'plan_inactive' : null);
  const reminder = await MembershipReminder.findOne({ where: { subscriptionId: sub.id, status: { [Op.ne]: 'CANCELLED' } } });
  const freezeBlockedReason = sub.status !== 'ACTIVE' ? 'membership_not_active'
    : allowanceDays <= 0 ? 'freeze_not_allowed'
      : remainingFreezeDays <= 0 ? 'freeze_allowance_used'
        : pendingFreeze ? 'freeze_request_pending' : null;
  const endDate = dateOnly(sub.endDate);
  const refundBlockedReason = usedFreezeDays > 0 || sub.status === 'FROZEN' ? 'refund_after_freeze'
    : refundRequest ? 'refund_already_requested'
      : sub.status === 'EXPIRED' ? 'refund_membership_expired'
        : ['CANCELLED', 'REFUNDED'].includes(sub.status) ? 'refund_already_requested'
          : refundQuote.reasonCode;
  const refundEligible = refundQuote.eligible && !refundRequest && !['EXPIRED', 'CANCELLED', 'REFUNDED', 'FROZEN'].includes(sub.status) && usedFreezeDays === 0;
  const deadlineDate = refundQuote.windowEndsAt ? computeBusinessDate(refundQuote.windowEndsAt, timezone) : null;
  return {
    status: activeFreeze ? 'FROZEN' : sub.status, startDate: dateOnly(sub.startDate), endDate, totalDays, canWithdraw,
    usedDays, remainingDays: Math.max(0, totalDays - usedDays), frozenDays: usedFreezeDays,
    canBuyAgain: !buyAgainBlockedReason, buyAgainBlockedReason,
    currentPrice: price ?? (plan?.price == null ? null : String(plan.price)),
    priceChanged: Boolean(payment && plan && Math.round(Number(payment.amount) * 100) !== Math.round((Number(plan.price) + Number(plan.joiningFee || 0) + Number(plan.securityFee || 0)) * 100)),
    reminder: notificationCard(reminder),
    freeze: { allowed: allowanceDays > 0, allowanceDays, usedDays: usedFreezeDays, remainingDays: remainingFreezeDays,
      minStartDate, maxStartDate,
      pendingRequest: pendingFreeze ? { id: pendingFreeze.id, startDate: pendingFreeze.startDate, days: pendingFreeze.requestedDays, status: pendingFreeze.status } : null,
      activeFreeze: activeFreeze ? { id: activeFreeze.id, startDate: activeFreeze.startDate, endDate: sub.freezeTo } : null,
      canRequest: !freezeBlockedReason, blockedReason: freezeBlockedReason },
    refund: { eligible: refundEligible,
      deadline: refundQuote.windowEndsAt ? new Date(refundQuote.windowEndsAt).toISOString() : null, deadlineDate,
      amountPreview: refundEligible ? refundQuote.suggestedAmount : null,
      blockedReason: refundBlockedReason },
  };
};

const staffFreezeSummary = async (tenantDb, sub, { now = new Date() } = {}) => {
  const { Branch, MembershipPlan, MembershipFreeze } = tenantDb.models;
  const [branch, plan, rows] = await Promise.all([
    Branch.findByPk(sub.branchId, { attributes: ['timezone'] }),
    MembershipPlan.findByPk(sub.membershipPlanId, { attributes: ['freezeLimitDays'] }),
    MembershipFreeze.findAll({ where: { subscriptionId: sub.id }, order: [['startDate', 'DESC'], ['createdAt', 'DESC']] }),
  ]);
  const today = computeBusinessDate(now, branch?.timezone || 'Asia/Karachi');
  const freezes = rows.map((row) => {
    const duration = Number(row.actualDays ?? row.approvedDays ?? row.requestedDays ?? 0);
    const endDate = duration > 0 ? addDays(dateOnly(row.startDate), duration - 1) : null;
    return {
      id: row.id,
      status: row.status,
      source: row.source,
      startDate: dateOnly(row.startDate),
      endDate,
      requestedDays: row.requestedDays,
      approvedDays: row.approvedDays,
      actualDays: row.actualDays,
      reason: row.reason,
      reviewNote: row.reviewNote,
      isActive: row.status === 'APPROVED' && dateOnly(row.startDate) <= today && endDate >= today,
    };
  });
  const usedDays = rows.reduce((total, row) => total + (FREEZE_USED.includes(row.status) ? Number(row.actualDays ?? row.approvedDays ?? 0) : 0), 0);
  const allowanceDays = Number(plan?.freezeLimitDays || 0);
  return { freezes, freeze: { allowanceDays, usedDays, remainingDays: Math.max(0, allowanceDays - usedDays) } };
};

const withdrawFreezeRequest = async (tenantDb, subscriptionId, memberId, actor = {}) => tenantDb.sequelize.transaction(async (tx) => {
  const sub = await tenantDb.models.MemberSubscription.findOne({ where: { id: subscriptionId, userId: memberId }, transaction: tx, lock: tx.LOCK.UPDATE });
  if (!sub) throw createError('Subscription not found', 404, 'not_found');
  const row = await tenantDb.models.MembershipFreeze.findOne({ where: { subscriptionId, source: 'MEMBER', status: 'PENDING' }, transaction: tx, lock: tx.LOCK.UPDATE });
  if (!row) {
    const prior = await tenantDb.models.MembershipFreeze.findOne({ where: { subscriptionId, source: 'MEMBER' }, order: [['createdAt', 'DESC']], transaction: tx });
    if (prior) throw coded('Freeze request is no longer pending', 409, 'freeze_request_decided');
    throw createError('Freeze request not found', 404, 'not_found');
  }
  await row.update({ status: 'WITHDRAWN', pendingSubscriptionId: null, reviewedBy: memberId, reviewedAt: new Date(), reviewNote: 'Withdrawn by member' }, { transaction: tx });
  await audit.record({ ...actor, tenantDb, branchId: sub.branchId }, { action: 'membership.freeze.withdraw', targetType: 'membership_freeze', targetId: row.id,
    before: { status: 'PENDING' }, after: { status: 'WITHDRAWN', subscriptionId } });
  return row;
});

const validateFreeze = async (tenantDb, sub, startDate, days, reason, { excludeId = null, now = new Date(), transaction = null } = {}) => {
  if (sub.status !== 'ACTIVE') throw coded('Only an active membership can be frozen', 409, 'freeze_membership_not_active');
  const { Branch, MembershipPlan, MembershipFreeze } = tenantDb.models;
  const branch = await Branch.findByPk(sub.branchId, { attributes: ['timezone'] });
  const today = computeBusinessDate(now, branch?.timezone);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(startDate)) || startDate < today || startDate >= dateOnly(sub.endDate)) throw coded('Freeze must start today or later and before expiry', 422, 'freeze_start_out_of_range');
  if (startDate > addDays(today, 30)) throw coded('Freeze may be requested no more than 30 days ahead', 422, 'freeze_notice_window_exceeded');
  const plan = await MembershipPlan.findByPk(sub.membershipPlanId, { transaction });
  const allowance = Number(plan?.freezeLimitDays || 0);
  if (allowance <= 0) throw coded('This plan does not allow freezing', 422, 'freeze_not_allowed');
  const previous = await MembershipFreeze.findAll({ where: { subscriptionId: sub.id, status: { [Op.in]: FREEZE_USED }, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }, transaction });
  const used = previous.reduce((n, f) => n + Number(f.actualDays ?? f.approvedDays ?? 0), 0);
  const remaining = Math.max(0, allowance - used);
  if (!Number.isInteger(Number(days)) || Number(days) < 1 || Number(days) > remaining) {
    throw coded(`Freeze days exceed the ${remaining}-day remaining allowance`, 422, 'freeze_allowance_exceeded', { remainingDays: remaining });
  }
  const conflicting = await MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: { [Op.in]: [...FREEZE_ACTIVE, 'PENDING'] }, ...(excludeId ? { id: { [Op.ne]: excludeId } } : {}) }, transaction });
  if (conflicting) throw coded('There is already a pending or approved freeze', 409, 'freeze_request_exists');
  return { remaining, approvedDays: Number(days), branch };
};

const requestFreeze = async (tenantDb, sub, input, ctx = {}) => {
  if (input.freezeTo && String(input.freezeTo).slice(0, 10) <= String(input.freezeFrom).slice(0, 10)) throw coded('Freeze end date must be after its start date', 422, 'invalid_freeze_dates');
  const days = Number(input.days ?? (input.freezeFrom && input.freezeTo ? Math.max(1, daysBetween(input.freezeFrom, input.freezeTo)) : 0));
  const reason = String(input.reason || 'Legacy client freeze request').trim().slice(0, 500);
  const key = ctx.idempotencyKey ? String(ctx.idempotencyKey).slice(0, 128) : null;
  if (key) {
    const hit = await tenantDb.models.MembershipFreeze.findOne({ where: { idempotencyKey: key } });
    if (hit && hit.subscriptionId === sub.id) return { request: hit, duplicate: true };
    if (hit) throw coded('Idempotency key was already used for a different subscription', 409, 'idempotency_key_reused');
  }
  try {
    await validateFreeze(tenantDb, sub, input.startDate || input.freezeFrom, days, reason);
  } catch (err) {
    // Two retries carrying the same key can both pass the initial lookup. If
    // one commits while the other is checking the pending-request invariant,
    // replay the committed request instead of surfacing a false conflict.
    if (key && err.code === 'freeze_request_exists') {
      const hit = await tenantDb.models.MembershipFreeze.findOne({ where: { idempotencyKey: key } });
      if (hit && hit.subscriptionId === sub.id) return { request: hit, duplicate: true };
    }
    throw err;
  }
  try {
    const request = await tenantDb.models.MembershipFreeze.create({ subscriptionId: sub.id, pendingSubscriptionId: sub.id, branchId: sub.branchId, source: 'MEMBER', requestedBy: sub.userId, requestedAt: new Date(), startDate: input.startDate || input.freezeFrom, requestedDays: days, reason, status: 'PENDING', idempotencyKey: key });
    await audit.record({ ...ctx, tenantDb, branchId: sub.branchId }, { action: 'membership.freeze.request', targetType: 'membership_freeze', targetId: request.id, after: { subscriptionId: sub.id, startDate: request.startDate, requestedDays: days, reason } });
    await addStatus(tenantDb, sub.id, 'freeze_requested', 'Freeze request received', 'Your freeze request was sent to the gym for review.', '/traveler/subscriptions', 'freeze_requested', { freezeRequestId: request.id });
    return { request, duplicate: false };
  } catch (err) {
    if (err instanceof UniqueConstraintError) {
      const request = await tenantDb.models.MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: 'PENDING' } });
      return { request, duplicate: true };
    }
    throw err;
  }
};

const staffFreeze = async (tenantDb, subscriptionId, input, actor = {}) => {
  const sub = await tenantDb.models.MemberSubscription.findByPk(subscriptionId);
  if (!sub) throw createError('Subscription not found', 404);
  const startDate = input.startDate || input.freezeFrom;
  if (input.freezeTo && String(input.freezeTo).slice(0, 10) <= String(startDate).slice(0, 10)) throw coded('Freeze end date must be after its start date', 422, 'invalid_freeze_dates');
  const days = Number(input.days ?? (input.freezeTo ? Math.max(1, daysBetween(startDate, input.freezeTo)) : 0));
  const row = await tenantDb.sequelize.transaction(async (tx) => {
    const locked = await tenantDb.models.MemberSubscription.findByPk(sub.id, { transaction: tx, lock: tx.LOCK.UPDATE });
    const { approvedDays } = await validateFreeze(tenantDb, locked, startDate, days, input.reason || 'Staff freeze', { transaction: tx });
    const today = computeBusinessDate(new Date(), (await tenantDb.models.Branch.findByPk(locked.branchId, { transaction: tx, attributes: ['timezone'] }))?.timezone);
    const freezeTo = addDays(startDate, approvedDays - 1);
    const status = startDate <= today ? 'FROZEN' : 'ACTIVE';
    const freeze = await tenantDb.models.MembershipFreeze.create({ subscriptionId: sub.id, pendingSubscriptionId: null, branchId: sub.branchId, source: 'STAFF', requestedBy: actor.userId || null,
      requestedAt: new Date(), startDate, requestedDays: approvedDays, approvedDays, actualDays: null,
      reason: String(input.reason || 'Staff freeze').slice(0, 500), status: 'APPROVED', reviewedBy: actor.userId || null,
      reviewedAt: new Date(), reviewNote: input.reviewNote || null }, { transaction: tx });
    const endDate = addDays(dateOnly(locked.endDate), approvedDays);
    freeze.setDataValue('beforeState', { status: locked.status, endDate: locked.endDate, freezeFrom: locked.freezeFrom, freezeTo: locked.freezeTo });
    await locked.update({ status, freezeFrom: startDate, freezeTo, endDate }, { transaction: tx });
    return freeze;
  });
  const updated = await tenantDb.models.MemberSubscription.findByPk(sub.id);
  await require('../models/platform').UserGymMembership.update({ status: updated.status, endDate: updated.endDate }, { where: { subscriptionId: sub.id } });
  await audit.record({ ...actor, tenantDb, branchId: sub.branchId }, { action: 'membership.freeze.staff_apply', targetType: 'membership_freeze', targetId: row.id,
    before: row.getDataValue('beforeState'), after: { subscriptionId: sub.id, status: updated.status, startDate: updated.startDate, endDate: updated.endDate, freezeFrom: updated.freezeFrom, freezeTo: updated.freezeTo, approvedDays: row.approvedDays } });
  await addStatus(tenantDb, sub.id, 'freeze_approved', 'Membership freeze scheduled', `The gym scheduled a ${row.approvedDays}-day membership freeze.`, `/traveler/subscriptions/${sub.id}`, 'freeze_approved', { freezeRequestId: row.id });
  return updated;
};

const reviewFreeze = async (tenantDb, request, input, actor) => {
  const { MemberSubscription, MembershipFreeze } = tenantDb.models;
  const outcome = await tenantDb.sequelize.transaction(async (tx) => {
    const row = await MembershipFreeze.findByPk(request.id, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (!row || row.status !== 'PENDING') throw coded('Freeze request is no longer pending', 409, 'freeze_request_decided');
    const sub = await MemberSubscription.findByPk(row.subscriptionId, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (!sub) throw createError('Subscription not found', 404, 'not_found');
    const before = { subscriptionStatus: sub.status, startDate: sub.startDate, endDate: sub.endDate, freezeFrom: sub.freezeFrom, freezeTo: sub.freezeTo };
    if (input.decision === 'REJECT') {
      if (!String(input.reason || '').trim()) throw coded('A reason is required when declining a freeze request', 422, 'freeze_review_reason_required');
      await row.update({ status: 'REJECTED', pendingSubscriptionId: null, reviewedBy: actor.userId, reviewedAt: new Date(), reviewNote: input.reason || null }, { transaction: tx });
      return { row, sub, before, decision: 'REJECT' };
    }
    if (input.decision !== 'APPROVE') throw coded('decision must be APPROVE or REJECT', 422, 'invalid_decision');
    const days = Number(input.approvedDays ?? row.requestedDays);
    await validateFreeze(tenantDb, sub, row.startDate, days, row.reason, { excludeId: row.id });
    const endDate = addDays(dateOnly(sub.endDate), days);
    const freezeTo = addDays(row.startDate, days - 1);
    const today = computeBusinessDate(new Date(), (await tenantDb.models.Branch.findByPk(sub.branchId, { transaction: tx, attributes: ['timezone'] }))?.timezone);
    const status = row.startDate <= today ? 'FROZEN' : 'ACTIVE';
    await row.update({ status: 'APPROVED', pendingSubscriptionId: null, approvedDays: days, reviewedBy: actor.userId, reviewedAt: new Date(), reviewNote: input.reason || null }, { transaction: tx });
    await sub.update({ status, endDate, freezeFrom: row.startDate, freezeTo }, { transaction: tx });
    return { row, sub, before, decision: 'APPROVE', status };
  });
  const { UserGymMembership } = require('../models/platform');
  await UserGymMembership.update({ status: outcome.sub.status, endDate: outcome.sub.endDate }, { where: { subscriptionId: outcome.sub.id } });
  await audit.record({ ...actor, tenantDb, branchId: outcome.sub.branchId }, { action: `membership.freeze.${outcome.decision.toLowerCase()}`, targetType: 'membership_freeze', targetId: outcome.row.id,
    before: { requestStatus: 'PENDING', ...outcome.before }, after: { status: outcome.row.status, approvedDays: outcome.row.approvedDays, subscriptionStatus: outcome.sub.status, startDate: outcome.sub.startDate, endDate: outcome.sub.endDate, freezeFrom: outcome.sub.freezeFrom, freezeTo: outcome.sub.freezeTo, reviewNote: outcome.row.reviewNote } });
  if (outcome.decision === 'APPROVE') await addStatus(tenantDb, outcome.sub.id, 'freeze_approved', 'Freeze approved', `Your membership freeze was approved for ${outcome.row.approvedDays} days.`, `/traveler/subscriptions/${outcome.sub.id}`, 'freeze_approved', { freezeRequestId: outcome.row.id });
  else await addStatus(tenantDb, outcome.sub.id, 'freeze_rejected', 'Freeze request declined', `Your freeze request was declined.${input.reason ? ` ${input.reason}` : ''}`, `/traveler/subscriptions/${outcome.sub.id}`, 'freeze_rejected', { freezeRequestId: outcome.row.id });
  return outcome;
};

const earlyEnd = async (tenantDb, freeze, actor) => {
  const { MemberSubscription, MembershipFreeze, Branch } = tenantDb.models;
  return tenantDb.sequelize.transaction(async (tx) => {
    const row = await MembershipFreeze.findByPk(freeze.id, { transaction: tx, lock: tx.LOCK.UPDATE });
    const sub = await MemberSubscription.findByPk(row.subscriptionId, { transaction: tx, lock: tx.LOCK.UPDATE });
    if (row.status !== 'APPROVED') throw coded('Only an active approved freeze can end early', 409, 'freeze_not_active');
    const tz = (await Branch.findByPk(sub.branchId, { transaction: tx, attributes: ['timezone'] }))?.timezone;
    const today = computeBusinessDate(new Date(), tz);
    const actual = Math.max(0, Math.min(Number(row.approvedDays), today < row.startDate ? 0 : daysBetween(row.startDate, today) + 1));
    const unused = Number(row.approvedDays) - actual;
    const nextEnd = addDays(dateOnly(sub.endDate), -unused);
    const status = nextEnd < today ? 'EXPIRED' : 'ACTIVE';
    const before = { status: sub.status, endDate: sub.endDate, freezeFrom: sub.freezeFrom, freezeTo: sub.freezeTo };
    await row.update({ status: 'ENDED_EARLY', actualDays: actual, reviewedBy: actor.userId, reviewedAt: new Date(), reviewNote: actor.reason || null }, { transaction: tx });
    await sub.update({ status, endDate: nextEnd, freezeFrom: null, freezeTo: null }, { transaction: tx });
    return { row, sub, before };
  });
};

const runReminders = async () => {
  const { Tenant } = require('../models/platform');
  const TenantDbManager = require('../database/TenantDbManager');
  const { withDistributedLock } = require('../utils/distributed-lock');
  return withDistributedLock('cron:membership-reminders', 800000, async () => {
    const tenants = await Tenant.findAll({ where: { status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
    let sent = 0;
    for (const tenant of tenants) {
      if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
      try {
        const db = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const rows = await db.models.MembershipReminder.findAll({ where: { status: 'SCHEDULED', remindAt: { [Op.lte]: new Date() } }, limit: 200 });
        for (const reminder of rows) {
          const claimed = await db.models.MembershipReminder.update({ status: 'SENT', sentAt: new Date() }, { where: { id: reminder.id, status: 'SCHEDULED' } });
          if (!claimed[0]) continue;
          const sub = await db.models.MemberSubscription.findByPk(reminder.subscriptionId);
          const branch = sub && await db.models.Branch.findByPk(sub.branchId, { attributes: ['timezone'] });
          const branchToday = branch && computeBusinessDate(new Date(), branch.timezone);
          if (!reminderEligible(sub, reminder, branchToday)) {
            await db.models.MembershipReminder.update({ status: 'CANCELLED', sentAt: null }, { where: { id: reminder.id, status: 'SENT' } });
            continue;
          }
          const route = `/traveler/subscriptions/${sub.id}`;
          await require('./notifications.service').createNotification({ userId: reminder.userId, role: 'traveler', type: 'membership_expiry_reminder', title: 'Membership expiring soon', message: `Your membership expires on ${sub.endDate}.`, deepLink: route, metadataJson: { event: 'membership_expiry_reminder', type: 'membership_expiry_reminder', route, subscriptionId: sub.id, endDate: sub.endDate, daysBefore: reminder.daysBefore } }).catch(() => {});
          sent += 1;
        }
      } catch (err) { console.warn(`[membership-reminders] tenant processing failed: ${err.message}`); }
    }
    return { sent };
  });
};

module.exports = { describe, staffFreezeSummary, scheduleReminder, refreshReminderForEndDateChange, requestFreeze, withdrawFreezeRequest, staffFreeze, validateFreeze, reviewFreeze, earlyEnd, runReminders, notificationCard, reminderEligible, addDays, daysBetween, FREEZE_USED };
