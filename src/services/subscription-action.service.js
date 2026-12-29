/* NEW-425: one caller-aware description of the actions available for a
 * membership.  This is deliberately additive: old clients can ignore it. */
const { addDays } = require('../utils/business-date.utils');
const { computeBusinessDate } = require('./ledger.service');

const ACTIONS = [
  'recordCollection', 'collectAndVerify', 'verify', 'reject',
  'activateWithoutPayment', 'cancel', 'waiveJoiningFee', 'setStartDate',
];

const action = (allowed, reason) => (allowed ? { allowed: true } : { allowed: false, ...(reason ? { reason } : {}) });

const paymentState = (payment) => {
  const status = payment?.status || payment?.paymentStatus;
  const collected = Boolean(payment && (status === 'STAFF_COLLECTED' || payment.collectedBy || payment.staffCollectedBy || payment.collectedAt));
  return { status, collected, pending: status === 'PENDING' && !collected, verifiable: collected && !['COMPLETED', 'FAILED', 'CANCELLED', 'REFUNDED', 'EXPIRED'].includes(status) };
};

const allowedActionsFor = async ({ tenantDb, subscription, payment, permissions = {}, today = null }) => {
  const branch = subscription.branch || (subscription.branchId && tenantDb.models.Branch
    ? await tenantDb.models.Branch.findByPk(subscription.branchId, { attributes: ['id', 'timezone'] }) : null);
  const businessToday = today || computeBusinessDate(new Date(), branch?.timezone);
  const state = paymentState(payment);
  const cancelled = ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(subscription.status || '').toUpperCase());
  const pending = subscription.status === 'PENDING';
  const canRecord = permissions.record === true;
  const canVerify = permissions.verify === true;
  const canCancel = permissions.cancel === true;
  const canWaive = permissions.waiveJoiningFee === true;
  const requestJoiningFeeWaiver = await require('./joining-fee-waiver-request.service').requestAvailability(
    tenantDb, payment, { canRecord, canWaive }
  );
  const canSetStart = permissions.setStartDate === true;
  const canActivate = permissions.activateWithoutPayment === true;
  const canViewGender = permissions.genderView === true;
  const canEditGender = permissions.genderManage === true;
  const collectionState = state.pending || state.verifiable;
  let waiverEligible = false;
  let waiverReason = 'invalid_state';
  if (canWaive && state.pending && !cancelled && subscription.id && payment?.paymentFor === 'MEMBERSHIP') {
    const { MembershipPlan, MembershipPricingSnapshot } = tenantDb.models;
    const plan = await MembershipPlan.findByPk(subscription.membershipPlanId, { attributes: ['joiningFee', 'price', 'securityFee'] });
    const snapshot = MembershipPricingSnapshot && payment.id
      ? await MembershipPricingSnapshot.findOne({ where: { paymentId: payment.id }, attributes: ['lines', 'membershipType'] }) : null;
    const familyLink = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, subscription.id);
    if (require('./joining-fee-waiver.service').isOnlinePayment(payment)) waiverReason = 'joining_fee_waiver_not_allowed_online';
    else {
      const joiningLine = snapshot?.lines?.find((line) => line.type === 'JOINING_FEE' && Number(line.amount) > 0);
      const unquotedIncluded = Math.max(0, Number(payment.amount || 0) - Number(plan?.price || 0) - Number(plan?.securityFee || 0));
      waiverEligible = Number(plan?.joiningFee || 0) > 0 && (joiningLine ? Number(joiningLine.amount) > 0 : unquotedIncluded > 0);
      waiverReason = waiverEligible ? undefined : 'joining_fee_not_owed';
    }
  } else if (!canWaive) waiverReason = 'permission_denied';
  else if (state.collected) waiverReason = 'already_collected';
  const collectionUnavailableReason = !state.pending && state.verifiable
    ? 'already_collected'
    : (!collectionState ? 'invalid_state' : undefined);
  const allowedActions = {
    canViewGender,
    canEditGender,
    // Once money is already collected, expose the state conflict before caller
    // grants. This keeps the action contract stable for every caller: a
    // STAFF_COLLECTED payment offers verify/reject, never another collection.
    recordCollection: action(state.pending && !cancelled && canRecord, !state.pending && state.verifiable ? 'already_collected' : (!canRecord ? 'permission_denied' : (cancelled ? 'invalid_state' : collectionUnavailableReason))),
    collectAndVerify: action(state.pending && !cancelled && canRecord && canVerify, !state.pending && state.verifiable ? 'already_collected' : (!(canRecord && canVerify) ? 'permission_denied' : (cancelled ? 'invalid_state' : collectionUnavailableReason))),
    verify: action(state.verifiable && !cancelled && canVerify, !canVerify ? 'permission_denied' : (!state.verifiable ? 'invalid_state' : undefined)),
    reject: action(collectionState && !cancelled && canVerify, !canVerify ? 'permission_denied' : (!collectionState ? 'invalid_state' : undefined)),
    activateWithoutPayment: action(pending && canActivate && !cancelled, !canActivate ? 'permission_denied' : (!pending || cancelled ? 'invalid_state' : undefined)),
    cancel: action(!cancelled && canCancel, !canCancel ? 'permission_denied' : (cancelled ? 'invalid_state' : undefined)),
    waiveJoiningFee: action(waiverEligible, waiverReason),
    requestJoiningFeeWaiver,
    setStartDate: {
      ...action(pending && canSetStart && !cancelled, !canSetStart ? 'permission_denied' : (!pending || cancelled ? 'invalid_state' : undefined)),
      minStartDate: addDays(businessToday, -30),
      maxStartDate: businessToday,
    },
  };
  return allowedActions;
};

module.exports = { ACTIONS, allowedActionsFor, paymentState };
