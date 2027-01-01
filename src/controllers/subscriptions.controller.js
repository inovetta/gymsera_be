const subscriptionService = require('../services/subscription.service');
const parseWaiveJoiningFee = require('../services/joining-fee-waiver.service').parseFlag;
const { sendSuccess, parsePagination, createError } = require('../utils/response.utils');
const { hasBranchAccess, resolveBranchScope } = require('../utils/branchAccess.utils');
const { stripPrivateContactFields, redactContactless } = require('../utils/pii.utils');
const refundService = require('../services/subscription-refund.service');
const { refundPaymentInTransaction } = require('../services/commands/payment.commands');
const { redactGymGender } = require('../utils/gym-gender-response.utils');
const { addDays } = require('../utils/business-date.utils');

const subscriptionForCaller = async (req, subscription, branchId) =>
  redactGymGender(subscription, await hasBranchAccess(req, branchId, 'members.gender.view'));

// ── POST /subscriptions ───────────────────────────────────────────────────────
const subscribe = async (req, res, next) => {
  try {
    const result = await subscriptionService.subscribe(req.user.id, req.body);
    return sendSuccess(res, result, 'Subscription created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions/quote ──────────────────────────────────────────────────
const quote = async (req, res, next) => {
  try {
    const { planId, businessId, branchId, pricingOptionId, membershipType, referralInvitationId } = req.query;
    const result = await subscriptionService.quoteFirstPayment(req.user.id, { planId, businessId, branchId, pricingOptionId, membershipType, referralInvitationId });
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── GET /me/subscriptions ─────────────────────────────────────────────────────
const listMySubscriptions = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 10, 50);
    const { status } = req.query;

    const result = await subscriptionService.listMySubscriptions(req.user.id, {
      status: status || null,
      page,
      limit,
      offset,
    });

    return sendSuccess(
      res,
      { memberships: result.memberships },
      'OK',
      200,
      result.pagination
    );
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/:id/freeze ────────────────────────────────────────────
const freeze = async (req, res, next) => {
  try {
    const result = await subscriptionService.freeze(
      req.user.id,
      req.params.id,
      req.body,
      null,
      { idempotencyKey: req.headers['idempotency-key'] || null, userId: req.user.id, roleKey: 'MEMBER', req }
    );
    return sendSuccess(res, { status: 'PENDING', code: 'freeze_request_pending', request: result.request, duplicate: result.duplicate },
      'Freeze request sent for approval. Your membership remains active until the gym approves it.', 202);
  } catch (err) {
    next(err);
  }
};

const setExpiryReminder = async (req, res, next) => {
  try {
    const { tenantDb, resolvedSubscriptionId } = await subscriptionService.resolveOwnSubscription(req.params.id, req.user.id);
    const sub = await tenantDb.models.MemberSubscription.findOne({ where: { id: resolvedSubscriptionId, userId: req.user.id } });
    if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
    const reminder = await require('../services/membership-lifecycle.service').scheduleReminder(tenantDb, sub, req.body.daysBefore);
    return sendSuccess(res, { reminder: require('../services/membership-lifecycle.service').notificationCard(reminder) }, 'Expiry reminder set');
  } catch (err) { next(err); }
};

const removeExpiryReminder = async (req, res, next) => {
  try {
    const { tenantDb, resolvedSubscriptionId } = await subscriptionService.resolveOwnSubscription(req.params.id, req.user.id);
    const sub = await tenantDb.models.MemberSubscription.findOne({ where: { id: resolvedSubscriptionId, userId: req.user.id } });
    if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
    await require('../services/membership-lifecycle.service').scheduleReminder(tenantDb, sub, null);
    return sendSuccess(res, { reminder: null }, 'Expiry reminder removed');
  } catch (err) { next(err); }
};

const withdrawFreezeRequest = async (req, res, next) => {
  try {
    const { tenantDb, resolvedSubscriptionId } = await subscriptionService.resolveOwnSubscription(req.params.id, req.user.id);
    const request = await require('../services/membership-lifecycle.service').withdrawFreezeRequest(
      tenantDb, resolvedSubscriptionId, req.user.id,
      { userId: req.user.id, roleKey: 'MEMBER', req }
    );
    return sendSuccess(res, { request }, 'Freeze request withdrawn');
  } catch (err) { next(err); }
};

// ── POST /subscriptions/:id/cancel ────────────────────────────────────────────
const cancel = async (req, res, next) => {
  try {
    const subscription = await subscriptionService.cancel(req.user.id, req.params.id);
    return sendSuccess(res, { subscription: await subscriptionForCaller(req, subscription, subscription.branchId) }, 'Subscription cancelled');
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions/:id/cancel-preview (NEW-338) ──────────────────────────
const cancelPreview = async (req, res, next) => {
  try {
    return sendSuccess(res, await subscriptionService.previewCancel(req.user.id, req.params.id));
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/:id/renew ─────────────────────────────────────────────
const renew = async (req, res, next) => {
  try {
    const result = await subscriptionService.renew(
      req.user.id,
      req.params.id,
      req.body.planId,
      req.body.startDate,
      { pricingOptionId: req.body.pricingOptionId, membershipType: req.body.membershipType || 'INDIVIDUAL', quoteId: req.body.quoteId }
    );
    return sendSuccess(res, await subscriptionForCaller(req, result, result.branchId), 'Renewal requested — it starts once the payment is verified');
  } catch (err) {
    next(err);
  }
};

const renewQuote = async (req, res, next) => {
  try {
    const result = await subscriptionService.quoteRenewal(req.user.id, req.params.id, req.query.planId || null, req.query.pricingOptionId || null, req.query.membershipType || null);
    return sendSuccess(res, result, 'Renewal price calculated');
  } catch (err) { next(err); }
};

const changePlanQuote = async (req, res, next) => {
  try {
    const result = await subscriptionService.quotePlanChange(req.user.id, req.params.id, req.query.planId || null, req.query.pricingOptionId || null, req.query.membershipType || 'INDIVIDUAL');
    return sendSuccess(res, result, 'Plan change price calculated');
  } catch (err) { next(err); }
};

// ── POST /subscriptions/:id/change-plan ───────────────────────────────────────
const changePlan = async (req, res, next) => {
  try {
    const result = await subscriptionService.changePlan(req.user.id, req.params.id, req.body.planId || null, { pricingOptionId: req.body.pricingOptionId, membershipType: req.body.membershipType || 'INDIVIDUAL', quoteId: req.body.quoteId });
    return sendSuccess(res, result, 'Plan change registered');
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions — staff list all ───────────────────────────────────────
const listForStaff = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { status, branchId, userId, view, pricingOptionId, durationUnit, durationValue, membershipType, audience } = req.query;
    if (pricingOptionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(pricingOptionId)) throw createError('pricingOptionId must be a valid UUID', 400, 'validation_failed');
    if (durationUnit && !['DAY', 'WEEK', 'MONTH', 'YEAR', 'LEGACY'].includes(durationUnit)) throw createError('Invalid durationUnit', 400, 'validation_failed');
    if (durationValue != null && (!/^\d+$/.test(String(durationValue)) || Number(durationValue) < 1)) throw createError('durationValue must be a positive integer', 400, 'validation_failed');
    if (membershipType && !['INDIVIDUAL', 'FAMILY'].includes(membershipType)) throw createError('Invalid membershipType', 400, 'validation_failed');
    if (audience && !['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw createError('Invalid audience', 400, 'validation_failed');
    if (view && !['new_member_requests', 'regular'].includes(view)) throw createError('view must be new_member_requests or regular', 422, 'validation_failed');
    const scope = await resolveBranchScope(req, branchId, 'subscriptions.view', 'subscriptions');
    const ownerOrOrg = scope.branchIds === null && !scope.branchId;
    const branchIdsForPermissions = scope.branchId ? [scope.branchId] : (scope.branchIds || []);
    const permissionRows = await Promise.all(branchIdsForPermissions.map(async (id) => [id, {
      record: await hasBranchAccess(req, id, 'payments.record'),
      verify: await hasBranchAccess(req, id, 'payments.verify'),
      pii: await hasBranchAccess(req, id, 'members.pii.view'),
      genderView: await hasBranchAccess(req, id, 'members.gender.view'),
      genderManage: await hasBranchAccess(req, id, 'members.gender.manage'),
      freezeReview: await hasBranchAccess(req, id, 'subscriptions.freeze.request.review'),
      genderScope: (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, id)).genderScope,
    }]));
    const permissionsByBranch = Object.fromEntries(permissionRows);

    const result = await subscriptionService.listForStaff(req.tenantDb, {
      status: status || null,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      userId: userId || null,
      view: view || null,
      pricingOptionId: pricingOptionId || null,
      durationUnit: durationUnit || null,
      durationValue: durationValue || null,
      membershipType: membershipType || null,
      audience: audience || null,
      page,
      limit,
      offset,
      permissions: ownerOrOrg ? { record: true, verify: true, pii: true, genderView: true, genderManage: true } : { permissionsByBranch },
      genderScopes: Object.fromEntries(permissionRows.map(([id, value]) => [id, value.genderScope])),
    });

    const rowBranchIds = [...new Set(result.subscriptions.map((subscription) => subscription.branchId).filter(Boolean))];
    const freezeReviewByBranch = { ...Object.fromEntries(Object.entries(permissionsByBranch).map(([id, permissions]) => [id, permissions.freezeReview])) };
    for (const id of rowBranchIds) {
      if (freezeReviewByBranch[id] === undefined) freezeReviewByBranch[id] = await hasBranchAccess(req, id, 'subscriptions.freeze.request.review');
    }
    const response = {
      ...result,
      subscriptions: result.subscriptions.map((subscription) => {
        const shaped = permissionsByBranch[subscription.branchId]?.pii || ownerOrOrg
          ? subscription
          : stripPrivateContactFields(subscription);
        return {
          ...shaped,
          allowedActions: {
            ...(shaped.allowedActions || {}),
            freezeReview: {
              allowed: freezeReviewByBranch[subscription.branchId] === true,
              ...(freezeReviewByBranch[subscription.branchId] === true ? {} : { reason: 'permission_denied' }),
            },
          },
        };
      }),
    };
    return sendSuccess(
      res,
      { subscriptions: response.subscriptions },
      'OK',
      200,
      result.pagination,
      result.meta
    );
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions/:id — staff detail ─────────────────────────────────────
const getForStaff = async (req, res, next) => {
  try {
    const target = await req.tenantDb.models.MemberSubscription.findByPk(req.params.id, { attributes: ['id', 'branchId'] });
    if (!target) throw createError('Subscription not found', 404, 'subscription_not_found');
    if (!(await hasBranchAccess(req, target.branchId, 'subscriptions.view'))) {
      throw createError('You do not have permission to view this subscription at this branch', 403, 'permission_denied');
    }
    const permissions = {
      record: await hasBranchAccess(req, target.branchId, 'payments.record'),
      verify: await hasBranchAccess(req, target.branchId, 'payments.verify'),
      cancel: await hasBranchAccess(req, target.branchId, 'subscriptions.cancel'),
      waiveJoiningFee: await hasBranchAccess(req, target.branchId, 'payments.waive_joining_fee'),
      setStartDate: await hasBranchAccess(req, target.branchId, 'subscriptions.set_start_date'),
      renew: await hasBranchAccess(req, target.branchId, 'subscriptions.create'),
      changePlan: await hasBranchAccess(req, target.branchId, 'subscriptions.plan.change'),
      upgrade: await hasBranchAccess(req, target.branchId, 'subscriptions.plan.change'),
      activateWithoutPayment: await hasBranchAccess(req, target.branchId, 'payments.verify'),
      pii: await hasBranchAccess(req, target.branchId, 'members.pii.view'),
      genderView: await hasBranchAccess(req, target.branchId, 'members.gender.view'),
      genderManage: await hasBranchAccess(req, target.branchId, 'members.gender.manage'),
      freezeReview: await hasBranchAccess(req, target.branchId, 'subscriptions.freeze.request.review'),
    };
    const result = await subscriptionService.getForStaff(req.tenantDb, req.params.id, permissions);
    return sendSuccess(res, permissions.pii ? result : stripPrivateContactFields(result), 'Subscription retrieved');
  } catch (err) {
    next(err);
  }
};

// NEW-425: server-priced collection quote for an existing membership.
const collectionPreview = async (req, res, next) => {
  try {
    const waiveJoiningFee = parseWaiveJoiningFee(req.body);
    const sub = await req.tenantDb.models.MemberSubscription.findByPk(req.params.id, { attributes: ['id', 'branchId'] });
    if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
    const canView = await hasBranchAccess(req, sub.branchId, 'subscriptions.view');
    const canRecord = await hasBranchAccess(req, sub.branchId, 'payments.record');
    const canWaive = await hasBranchAccess(req, sub.branchId, 'payments.waive_joining_fee');
    if (!canView && !canRecord) {
      throw createError('You do not have permission to preview collections at this branch', 403, 'permission_denied');
    }
    if (waiveJoiningFee && !canWaive) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    if (req.body.startDate && !(await hasBranchAccess(req, sub.branchId, 'subscriptions.set_start_date'))) {
      throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
    }
    const payment = await req.tenantDb.models.Payment.findOne({ where: { referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP' }, order: [['createdAt', 'DESC']] });
    if (waiveJoiningFee && payment?.status === 'PENDING') {
      await require('../services/joining-fee-waiver-request.service').cancelOpenForPayment(req.tenantDb, payment, req.user.id || req.user.sub,
        'DIRECT_WAIVER_APPLIED');
    }
    const requests = require('../services/joining-fee-waiver-request.service');
    const request = !waiveJoiningFee && payment?.status === 'PENDING'
      ? await require('../services/joining-fee-waiver-request.service').effectiveForPayment(req.tenantDb, payment, { startDate: req.body.startDate, actorUserId: req.user.id || req.user.sub })
      : null;
    if (payment) await requests.validateLatestOpenRequest(req.tenantDb, payment, { startDate: req.body.startDate, actorUserId: req.user.id || req.user.sub });
    const familyLink = payment?.referenceEntityId
      ? await require('../services/family-lifecycle.service').familyForSubscription(req.tenantDb.models, payment.referenceEntityId) : null;
    const familyWaiver = Boolean(familyLink && (waiveJoiningFee || (request && request.targetType === 'FAMILY')));
    let result = await subscriptionService.previewCollection(req.tenantDb, req.params.id, {
      ...req.body, waiveJoiningFee: familyLink ? false : (request && request.targetType === 'PAYMENT' ? true : waiveJoiningFee),
      reason: request ? request.reason : req.body.reason,
      actorId: req.user.id || req.user.sub, actorRole: req.user.roleKey || req.user.role, req,
    });
    if (familyWaiver) {
      const familyState = await requests.targetState(req.tenantDb, 'FAMILY', familyLink.family.id);
      const waivedAmount = request?.targetType === 'FAMILY' ? Number(request.joiningFeeAmount) : Number(familyState.joiningFeeAmount);
      const lines = (result.quotedLines || []).map((line) => line.type === 'JOINING_FEE'
        ? { ...line, amount: 0, originalAmount: Number(line.amount || waivedAmount), waived: true }
        : line);
      result = { ...result, total: Number(result.total) - waivedAmount,
        quotedTotal: result.quotedTotal == null ? result.quotedTotal : Number(result.quotedTotal) - waivedAmount,
        quotedLines: lines, waivedAmount, joiningFeeWaived: true };
    }
    result.waiverRequest = payment ? await requests.latestDetailsForPayment(req.tenantDb, payment.id) : null;
    if (result.waiverRequest?.status === 'APPROVED') result.waiverRequest.approvedBy = result.waiverRequest.approver;
    result.allowedActions = {
      waiveJoiningFee: payment ? await requests.directAvailability(req.tenantDb, payment, canWaive) : { allowed: false, reasonCode: 'joining_fee_waiver_unavailable' },
      requestJoiningFeeWaiver: payment ? await requests.requestAvailability(req.tenantDb, payment, { canRecord, canWaive }) : { allowed: false, reasonCode: 'joining_fee_waiver_unavailable' },
    };
    return sendSuccess(res, result, 'Collection preview calculated');
  } catch (err) { next(err); }
};

const createJoiningFeeWaiverRequest = async (req, res, next) => {
  try {
    const row = await require('../services/joining-fee-waiver-request.service').create(req, req.body || {});
    return sendSuccess(res, { request: require('../services/joining-fee-waiver-request.service').toPublic(row) }, 'Joining-fee waiver request submitted', 201);
  } catch (err) { return next(err); }
};

const listJoiningFeeWaiverRequests = async (req, res, next) => {
  try {
    const rows = await require('../services/joining-fee-waiver-request.service').listPending(req, req.query.branchId || null);
    return sendSuccess(res, { requests: rows }, 'Joining-fee waiver requests retrieved');
  } catch (err) { return next(err); }
};

const decideJoiningFeeWaiverRequest = async (req, res, next) => {
  try {
    const row = await require('../services/joining-fee-waiver-request.service').decide(req, req.params.requestId, req.body || {});
    return sendSuccess(res, { request: require('../services/joining-fee-waiver-request.service').toPublic(row) }, row.status === 'APPROVED' ? 'Joining-fee waiver approved' : 'Joining-fee waiver declined');
  } catch (err) { return next(err); }
};

// ── POST /subscriptions/preview — dry-run calculation ─────────────────────────
const preview = async (req, res, next) => {
  try {
    const plan = await require('../services/plan-availability.service').getPlan(req.tenantDb.models, req.body.planId, { attributes: ['id', 'branchId', 'status', 'isDeactivated'] });
    if (plan.branchId && req.body.branchId && plan.branchId !== req.body.branchId) {
      throw createError('Plan not found or inactive', 404);
    }
    const branchId = plan.branchId || req.body.branchId || req.branchId;
    if (!branchId || !(await hasBranchAccess(req, branchId, 'members.create'))) {
      throw createError('You do not have permission to preview enrollment here', 403, 'permission_denied');
    }
    if (req.body.waiveJoiningFee === true && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    const result = await subscriptionService.previewSubscription(req.tenantDb, { ...req.body, branchId });
    return sendSuccess(res, result, 'Preview calculated');
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions/:id/detail — member gets full detail (invoice + payment) ─
const getMySubscriptionDetail = async (req, res, next) => {
  try {
    const result = await subscriptionService.getMySubscriptionDetail(req.user.id, req.params.id);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── GET /subscriptions/:id/qr-token ───────────────────────────────────────────
const getSubscriptionQrToken = async (req, res, next) => {
  try {
    const result = await subscriptionService.getSubscriptionQrToken(req.user.id, req.params.id);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/:id/proof — member uploads payment proof ───────────────
const uploadSubscriptionProof = async (req, res, next) => {
  try {
    if (!req.file) {
      const err = new Error('Proof image file is required');
      err.statusCode = 422;
      return next(err);
    }
    const payment = await subscriptionService.uploadSubscriptionProof(req.user.id, req.params.id, req.file);
    return sendSuccess(res, { payment }, 'Proof uploaded successfully');
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/staff/:id/activate — staff activates without payment ───
const activateSubscription = async (req, res, next) => {
  try {
    const { MemberSubscription } = req.tenantDb.models;
    const existing = await MemberSubscription.findByPk(req.params.id, { attributes: ['id', 'branchId'] });
    if (!existing) throw createError('Subscription not found', 404, 'subscription_not_found');
    // NEW-368 (R-130): activating without payment takes the permission that approves a payment.
    if (!(await hasBranchAccess(req, existing.branchId, 'payments.verify'))) {
      // A branch the caller cannot see answers like a wrong id.
      if (!(await hasBranchAccess(req, existing.branchId, 'subscriptions.view'))) {
        throw createError('Subscription not found', 404, 'subscription_not_found');
      }
      throw createError('You do not have permission to activate a membership without payment here', 403, 'permission_denied');
    }
    if (req.body.startDate && !(await hasBranchAccess(req, existing.branchId, 'subscriptions.set_start_date'))) {
      throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
    }
    if (Object.prototype.hasOwnProperty.call(req.body, 'gymGender')
      && !(await hasBranchAccess(req, existing.branchId, 'members.gender.manage'))) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }
    const subscription = await subscriptionService.activateSubscription(req.tenantDb, req.params.id, {
      startDate: req.body.startDate || null,
      reason: req.body.reason || null,
      gymGender: Object.prototype.hasOwnProperty.call(req.body, 'gymGender') ? req.body.gymGender : undefined,
      actorUserId: req.user.id || req.user.sub,
      actorRole: req.user.roleKey || req.user.role,
      req,
    });
    await require('../services/audit.service').record(
      { tenantDb: req.tenantDb, userId: req.user.id || req.user.sub, roleKey: req.user.roleKey || req.user.role, branchId: existing.branchId, req },
      { action: 'subscriptions.activate_without_payment', targetType: 'MemberSubscription', targetId: existing.id, after: { status: subscription.status, startDate: subscription.startDate, requestedStartDate: req.body.startDate || null, reason: req.body.reason || null } }
    );
    return sendSuccess(res, { subscription: await subscriptionForCaller(req, subscription, existing.branchId) }, 'Subscription activated');
  } catch (err) {
    next(err);
  }
};

// ── GET /member/branches/:branchId/subscription-status ────────────────────────
const getMemberBranchSubscriptionStatus = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const result = await subscriptionService.getMemberBranchSubscriptionStatus(
      req.tenantDb,
      userId,
      req.params.branchId
    );
    return sendSuccess(res, result, 'Subscription status retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /member/subscriptions/:id/upgrade-options ────────────────────────────
const getUpgradeOptions = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const result = await subscriptionService.getUpgradeOptions(userId, req.params.id);
    return sendSuccess(res, result, 'Upgrade options retrieved');
  } catch (err) {
    next(err);
  }
};

const upgradeQuote = async (req, res, next) => {
  try {
    const result = await subscriptionService.quoteUpgrade(req.user.id, req.params.id, { planId: req.query.planId, pricingOptionId: req.query.pricingOptionId, membershipType: req.query.membershipType || 'INDIVIDUAL' });
    return sendSuccess(res, result, 'Upgrade price calculated');
  } catch (err) { next(err); }
};

const staffLifecycleQuote = (operation) => async (req, res, next) => {
  try {
    const staffContext = { tenantDb: req.tenantDb, branchId: req.subscriptionBranchId };
    const { planId = null, pricingOptionId = null, membershipType = null } = req.body || {};
    const sub = await req.tenantDb.models.MemberSubscription.findByPk(req.params.id, { attributes: ['membershipPlanId', 'branchId', 'status'] });
    if (sub) subscriptionService.assertLifecycleActionAllowed(operation === 'RENEW' ? 'renew' : operation === 'CHANGE_PLAN' ? 'changePlan' : 'upgrade', sub);
    const option = pricingOptionId && await req.tenantDb.models.MembershipPricingOption.findByPk(pricingOptionId, { attributes: ['membershipPlanId'] });
    const targetPlanId = planId || option?.membershipPlanId || sub?.membershipPlanId;
    const targetPlan = targetPlanId && await req.tenantDb.models.MembershipPlan.findByPk(targetPlanId, { attributes: ['id', 'branchId', 'audience'] });
    if (!targetPlan) throw createError('Not found', 404, 'not_found');
    if (operation === 'UPGRADE') await assertStaffCanViewUpgradePlan(req, targetPlan, sub?.branchId);
    const existingPlanRenewal = operation === 'RENEW' && (targetPlanId === sub?.membershipPlanId);
    if (!existingPlanRenewal) await assertStaffCanUsePlanAudience(req, targetPlan, true);
    const result = operation === 'RENEW'
      ? await subscriptionService.quoteRenewal(req.user.id, req.params.id, planId, pricingOptionId, membershipType, staffContext)
      : operation === 'CHANGE_PLAN'
        ? await subscriptionService.quotePlanChange(req.user.id, req.params.id, planId, pricingOptionId, membershipType, staffContext)
        : await subscriptionService.quoteUpgrade(req.user.id, req.params.id, { planId, pricingOptionId, membershipType: membershipType || 'INDIVIDUAL' }, staffContext);
    return sendSuccess(res, result, `${operation.toLowerCase()} price calculated`);
  } catch (err) { next(err); }
};

const assertStaffCanUsePlanAudience = async (req, plan, purchasing = false) => {
  const branchId = req.subscriptionBranchId || plan.branchId;
  const grants = await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, branchId);
  const genderScope = grants.genderScope || 'BOTH';
  if (genderScope === 'BOTH') return true;
  const allowed = genderScope === 'FEMALE_ONLY' ? ['WOMEN', 'EVERYONE'] : ['MEN', 'EVERYONE'];
  if (!allowed.includes(plan.audience || 'EVERYONE') || (purchasing && plan.audience !== (genderScope === 'FEMALE_ONLY' ? 'WOMEN' : 'MEN'))) throw createError('Not found', 404, 'not_found');
  return true;
};
const assertStaffCanViewUpgradePlan = async (req, plan, subscriptionBranchId) => {
  const branchId = plan.branchId || subscriptionBranchId;
  if (!branchId || !(await hasBranchAccess(req, branchId, 'plans.view'))) {
    throw createError('Not found', 404, 'plan_not_available');
  }
  return true;
};
const staffRenewQuote = staffLifecycleQuote('RENEW');
const staffChangePlanQuote = staffLifecycleQuote('CHANGE_PLAN');
const staffUpgradeQuote = staffLifecycleQuote('UPGRADE');

const staffApplyLifecycle = (operation) => async (req, res, next) => {
  try {
    const sub = await req.tenantDb.models.MemberSubscription.findByPk(req.params.id, { attributes: ['id', 'userId', 'membershipPlanId', 'branchId', 'status'] });
    if (!sub) throw createError('Subscription not found', 404, 'not_found');
    subscriptionService.assertLifecycleActionAllowed(operation === 'RENEW' ? 'renew' : operation === 'CHANGE_PLAN' ? 'changePlan' : 'upgrade', sub);
    const { planId = null, pricingOptionId = null, membershipType = null, quoteId = null, startDate = null, reason = null } = req.body || {};
    if (operation === 'RENEW' && startDate) {
      const branch = await req.tenantDb.models.Branch.findByPk(sub.branchId, { attributes: ['id', 'timezone'] });
      const today = require('../services/ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      if (startDate < today && !(await hasBranchAccess(req, sub.branchId, 'subscriptions.set_start_date'))) {
        throw createError('You do not have permission to set a past membership start date.', 403, 'permission_denied');
      }
    }
    const option = pricingOptionId && await req.tenantDb.models.MembershipPricingOption.findByPk(pricingOptionId, { attributes: ['membershipPlanId'] });
    const targetPlanId = planId || option?.membershipPlanId || sub.membershipPlanId;
    const plan = await req.tenantDb.models.MembershipPlan.findByPk(targetPlanId, { attributes: ['id', 'branchId', 'audience'] });
    if (!plan) throw createError('Not found', 404, 'not_found');
    if (operation === 'UPGRADE') await assertStaffCanViewUpgradePlan({ ...req, subscriptionBranchId: sub.branchId }, plan, sub.branchId);
    await assertStaffCanUsePlanAudience({ ...req, subscriptionBranchId: sub.branchId }, plan, true);
    const result = operation === 'RENEW'
      ? await subscriptionService.renew(sub.userId, sub.id, planId, startDate, { staffManaged: true, pricingOptionId, membershipType, quoteId, reason })
      : operation === 'CHANGE_PLAN'
        ? await subscriptionService.changePlan(sub.userId, sub.id, targetPlanId, { pricingOptionId, membershipType, quoteId, staffManaged: true, collectNow: true })
        : await subscriptionService.upgradeSubscription(sub.userId, sub.id, targetPlanId, { staffManaged: true, pricingOptionId, membershipType, quoteId });
    return sendSuccess(res, result, `${operation.toLowerCase()} request created`);
  } catch (err) { next(err); }
};
const staffApplyRenewal = staffApplyLifecycle('RENEW');
const staffApplyChangePlan = staffApplyLifecycle('CHANGE_PLAN');
const staffApplyUpgrade = staffApplyLifecycle('UPGRADE');

// ── POST /member/subscriptions/:id/upgrade ───────────────────────────────────
const upgradeSubscription = async (req, res, next) => {
  try {
    const userId = req.user.id;
    const result = await subscriptionService.upgradeSubscription(userId, req.params.id, req.body.newPlanId || req.body.planId, { pricingOptionId: req.body.pricingOptionId, membershipType: req.body.membershipType || null, quoteId: req.body.quoteId });
    return sendSuccess(res, result, 'Upgrade requested — the new plan starts once the payment is verified');
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/staff ─────────────────────────────────────────────────
const createStaffSubscription = async (req, res, next) => {
  try {
    const { userId, planId, branchId, startDate, reason, notes, paymentMethod, waiveJoiningFee, pricingOptionId, membershipType, quoteId } = req.body;
    const { User } = require('../models/platform');
    const gymService = require('../services/gym.service');
    const { createError } = require('../utils/response.utils');

    // NEW-366: this enrols a member, so it takes what the other enrolment routes take.
    if (!(await hasBranchAccess(req, branchId, 'members.create'))) {
      throw createError('You do not have permission to add members at this branch', 403, 'permission_denied');
    }
    if (startDate) {
      const branch = await req.tenantDb.models.Branch.findByPk(branchId, { attributes: ['id', 'timezone'] });
      const today = require('../services/ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      if (startDate < today && !(await hasBranchAccess(req, branchId, 'subscriptions.set_start_date'))) {
        throw createError('You do not have permission to set a past membership start date.', 403, 'permission_denied');
      }
    }
    const plan = await req.tenantDb.models.MembershipPlan.findByPk(planId, { attributes: ['id', 'branchId', 'audience'] });
    if (!plan) throw createError('Not found', 404, 'not_found');
    await assertStaffCanUsePlanAudience({ ...req, subscriptionBranchId: branchId }, plan, true);
    const user = await User.findByPk(userId);
    if (!user) return next(createError('User not found', 404));
    if (waiveJoiningFee === true && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }

    const canVerify = await hasBranchAccess(req, branchId, 'payments.verify');
    const result = await gymService.enrollMember(
      req.tenantDb,
      req.organizationId || req.user.organizationId,
      {
        email: user.email,
        fullName: user.fullName,
        phone: user.phone,
        planId,
        branchId,
        startDate,
        reason,
        notes,
        paymentMethod,
        waiveJoiningFee,
        pricingOptionId,
        membershipType,
        quoteId,
      },
      { ...req.user, canVerify },
      req.body.paymentCollected === true || req.body.collected === true || req.body.payment?.collected === true
        ? { collectedBy: req.user.id, collectedAt: new Date(), collectionMethod: req.body.collectionMethod || req.body.paymentMethod || 'CASH' }
        : null
    );
    const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
    return sendSuccess(res, redactContactless(pii ? result : stripPrivateContactFields(result)), 'Subscription created for member', 201);
  } catch (err) {
    next(err);
  }
};

const staffFirstPaymentQuote = async (req, res, next) => {
  try {
    const { memberId = null, newMember = null, planId, branchId, pricingOptionId, membershipType = 'INDIVIDUAL', concession = null, startDate = null, waiveJoiningFee = false, reason = null, referralPartnerId = null, referralReason = null } = req.body || {};
    if (Boolean(memberId) === Boolean(newMember) || !branchId || !planId || !pricingOptionId) throw createError('Provide exactly one of memberId or newMember, plus branchId, planId, and pricingOptionId.', 400, 'validation_failed');
    if (!(await hasBranchAccess(req, branchId, 'members.create'))) throw createError('You do not have permission to add members at this branch', 403, 'permission_denied');
    if (Boolean(referralPartnerId) !== Boolean(referralReason)) throw createError('referralPartnerId and referralReason must be provided together.', 400, 'validation_failed');
    if (referralPartnerId) {
      if (!(await hasBranchAccess(req, branchId, 'referrals.attach'))) throw createError('You do not have permission to attach a referral at this branch.', 403, 'permission_denied');
      if (String(referralReason).trim().length < 10) throw createError('A referral reason of at least 10 characters is required.', 422, 'referral_reason_required');
    }
    const { User } = require('../models/platform');
    let memberUserId = null;
    if (memberId) {
      const member = await User.findByPk(memberId, { attributes: ['id', 'role'] });
      if (!member || member.role !== 'MEMBER') throw createError('Member not found at this branch', 404, 'member_not_found');
      memberUserId = member.id;
    } else if (!String(newMember.fullName || '').trim()) throw createError('New member fullName is required.', 400, 'validation_failed');
    if (concession) {
      if (!(await hasBranchAccess(req, branchId, 'subscriptions.discount.apply'))) throw createError('You do not have permission to apply a discount at this branch', 403, 'permission_denied');
      const grants = await require('../services/access.service').resolve(req.tenantDb, req.organizationId || req.user.organizationId, req.user.id, branchId);
      req.grants = grants;
      const roleKeys = grants.roleKeys || [];
      const allowed = req.user?.role === 'GYM_HOST' || roleKeys.some((key) => ['OWNER', 'ORGANIZATION_ADMIN', 'BRANCH_MANAGER'].includes(key));
      if (!allowed) throw createError('You do not have permission to apply a manual concession', 403, 'permission_denied');
      if (!String(concession.reason || '').trim()) throw createError('A reason is required for a manual concession.', 422, 'manual_concession_reason_required');
    }
    if (waiveJoiningFee === true) {
      if (!(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
      require('../services/joining-fee-waiver.service').validateReason(reason);
    }
    const plan = await req.tenantDb.models.MembershipPlan.findByPk(planId, { attributes: ['id', 'branchId', 'audience'] });
    if (!plan) throw createError('Not found', 404, 'not_found');
    await assertStaffCanUsePlanAudience({ ...req, subscriptionBranchId: branchId }, plan, true);
    const quote = await subscriptionService.quoteFirstPayment(memberUserId, { planId, branchId, pricingOptionId, membershipType, startDate, reason, tenantDb: req.tenantDb, concession, actorId: req.user.id, req, newMember, waiveJoiningFee, waiverReason: reason, referralPartnerId, referralReason });
    return sendSuccess(res, quote, 'Membership price quoted');
  } catch (err) { next(err); }
};

// ── POST /subscriptions/staff/:id/freeze | /cancel (NEW-250) ─────────────────
// The subscription is read from the caller's own tenant (tenantContext), the grants are resolved at
// its branch, and the approval engine runs it now (DIRECT) or queues a request (REQUEST, 202).
const staffSubscriptionAction = (actionKey, doneMessage, bodyFields = []) => async (req, res, next) => {
  try {
    const { MemberSubscription } = req.tenantDb.models;
    const sub = await MemberSubscription.findByPk(req.params.id, { attributes: ['id', 'branchId', 'userId'] });
    if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
    // A branch the caller cannot see answers like a wrong id.
    if (!(await hasBranchAccess(req, sub.branchId, 'subscriptions.view'))) {
      throw createError('Subscription not found', 404, 'subscription_not_found');
    }

    const accessService = require('../services/access.service');
    const approvalService = require('../services/approval.service');
    const { User } = require('../models/platform');
    const organizationId = req.organizationId || req.user?.organizationId;
    const userId = req.user.id || req.user.sub;
    const grants = await accessService.resolve(req.tenantDb, organizationId, userId, sub.branchId);
    const member = await User.findByPk(sub.userId, { attributes: ['fullName'] });

    const payload = { subscriptionId: sub.id, memberName: member?.fullName || null };
    for (const field of bodyFields) payload[field] = req.body[field];

    const outcome = await approvalService.perform(
      { tenantDb: req.tenantDb, organizationId, userId, branchId: sub.branchId, grants, roleKey: (grants.roleKeys || [])[0] || null, req },
      actionKey,
      payload,
      { idempotencyKey: req.headers['idempotency-key'] || null }
    );

    if (outcome.status === 'EXECUTED') {
      return sendSuccess(res, { status: 'EXECUTED', subscription: await subscriptionForCaller(req, outcome.result, sub.branchId) }, doneMessage, 200);
    }
    return sendSuccess(
      res,
      { status: 'PENDING', requestId: outcome.request.id, summary: outcome.request.summary, duplicate: outcome.duplicate || false },
      'Sent for approval. You will be notified once it is decided.',
      202
    );
  } catch (err) {
    next(err);
  }
};

const staffFreeze = async (req, res, next) => {
  try {
    const { MemberSubscription } = req.tenantDb.models;
    const sub = await MemberSubscription.findByPk(req.params.id);
    if (!sub || !(await hasBranchAccess(req, sub.branchId, 'subscriptions.view'))) {
      throw createError('Subscription not found', 404, 'not_found');
    }
    if (!(await hasBranchAccess(req, sub.branchId, 'subscriptions.freeze.request.review'))) {
      throw createError('You do not have permission to manage membership freezes', 403, 'permission_denied');
    }
    const updated = await require('../services/membership-lifecycle.service').staffFreeze(req.tenantDb, sub.id, req.body, {
      organizationId: req.organizationId || req.user.organizationId, userId: req.user.id || req.user.sub, branchId: sub.branchId, req,
    });
    return sendSuccess(res, { status: 'EXECUTED', subscription: await subscriptionForCaller(req, updated, sub.branchId) }, 'Subscription freeze scheduled', 200);
  } catch (err) { next(err); }
};
const staffCancelPlain = staffSubscriptionAction('subscriptions.cancel', 'Subscription cancelled', ['voidReason']);

// ── NEW-253 (R-103): refunds on cancellation ──────────────────────────────────

/** Staff: the subscription row, its branch checked like the other staff routes, and grants there. */
const _staffSubscriptionContext = async (req) => {
  const { MemberSubscription } = req.tenantDb.models;
  const sub = await MemberSubscription.findByPk(req.params.id);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  if (!(await hasBranchAccess(req, sub.branchId, 'subscriptions.view'))) throw createError('Subscription not found', 404, 'subscription_not_found');
  const accessService = require('../services/access.service');
  const organizationId = req.organizationId || req.user?.organizationId;
  const userId = req.user.id || req.user.sub;
  const grants = await accessService.resolve(req.tenantDb, organizationId, userId, sub.branchId);
  const ctx = { tenantDb: req.tenantDb, organizationId, userId, branchId: sub.branchId, grants, roleKey: (grants.roleKeys || [])[0] || null, req };
  return { sub, ctx, grants };
};

// ── GET /subscriptions/staff/:id/refund-quote ─────────────────────────────────
// What the cancel dialog may offer: the policy, the suggested (prorated) amount, the maximum, and
// whether this caller refunds directly, through approval, or not at all.
const staffRefundQuote = async (req, res, next) => {
  try {
    const { sub, grants } = await _staffSubscriptionContext(req);
    const q = await refundService.quote(req.tenantDb, sub);
    return sendSuccess(res, { ...q, refundTier: grants.tierFor('payments.refund') });
  } catch (err) {
    next(err);
  }
};

// ── POST /subscriptions/staff/:id/cancel with { refund: true } ───────────────
// Owner / Org admin (payments.refund DIRECT): cancel and refund in one transaction (sub row lock, then
// the payment row lock in the PAY-07 refund). Manager (REQUEST): cancel now, the refund is an approval
// request. Refund OFF, or a cancel that itself needs approval: 403, nothing changes.
const staffCancelWithRefund = async (req, res, next) => {
  try {
    const { sub, ctx, grants } = await _staffSubscriptionContext(req);
    const cancelTier = grants.tierFor('subscriptions.cancel');
    const refundTier = grants.tierFor('payments.refund');
    if (cancelTier === 'OFF') throw createError('You do not have permission to cancel a subscription here', 403);
    if (refundTier === 'OFF') {
      const err = createError('You do not have permission to issue a refund here', 403);
      err.code = 'refund_not_permitted';
      throw err;
    }
    if (cancelTier !== 'DIRECT') {
      const err = createError('This cancel needs approval, so it cannot carry a refund. Ask a manager.', 403);
      err.code = 'cancel_needs_approval';
      throw err;
    }
    subscriptionService.assertCancellable(sub);
    const q = await refundService.quote(req.tenantDb, sub);
    refundService.assertEligible(q);
    const amount = refundService.pickAmount(q, req.body.refundAmount);
    const reason = req.body.refundReason ? String(req.body.refundReason).slice(0, 500) : 'Refund on cancellation';
    const refundPayload = { paymentId: q.paymentId, amount, reason, subscriptionId: sub.id };
    const auditService = require('../services/audit.service');
    const approvalService = require('../services/approval.service');

    if (refundTier === 'DIRECT') {
      let refund = null;
      const subscription = await subscriptionService.staffCancel(req.tenantDb, sub.id, {
        voidReason: reason,
        withinTransaction: async (tx) => {
          refund = await refundPaymentInTransaction({ ...ctx, requestedBy: ctx.userId }, refundPayload, tx);
        },
      });
      await auditService.record(ctx, { action: 'subscriptions.cancel', targetType: 'command', targetId: sub.id, after: { payload: { subscriptionId: sub.id }, via: 'DIRECT' } });
      await auditService.record(ctx, { action: 'payments.refund', targetType: 'command', targetId: q.paymentId, after: { payload: refundPayload, via: 'DIRECT' } });
      return sendSuccess(res, { status: 'EXECUTED', subscription: await subscriptionForCaller(req, subscription, subscription.branchId), refund: { ...refund, paymentStatus: refund.status, status: 'EXECUTED' } }, 'Subscription cancelled and payment refunded', 200);
    }

    // REQUEST: cancel now (DIRECT, checked above), refund to the approval inbox.
    const key = req.headers['idempotency-key'] || null;
    const cancelled = await approvalService.perform(ctx, 'subscriptions.cancel', {
      subscriptionId: sub.id,
      memberName: null,
      voidReason: reason,
      deferPaymentVoid: true,
    }, { idempotencyKey: key });
    const pending = await approvalService.perform(ctx, 'payments.refund', refundPayload, { idempotencyKey: key ? `${key}:refund` : null });
    return sendSuccess(
      res,
      { status: 'EXECUTED', subscription: cancelled.result, refund: { status: 'PENDING', requestId: pending.request.id, summary: pending.request.summary } },
      'Subscription cancelled. The refund was sent for approval.',
      200
    );
  } catch (err) {
    next(err);
  }
};

// ── Member: GET / POST /subscriptions/:id/refund-request ──────────────────────
const _memberRefundContext = async (req) => {
  const { tenantDb, organizationId, resolvedSubscriptionId } = await subscriptionService.resolveOwnSubscription(req.params.id, req.user.id);
  const sub = await tenantDb.models.MemberSubscription.findByPk(resolvedSubscriptionId);
  if (!sub) throw createError('Subscription not found', 404, 'subscription_not_found');
  return { sub, ctx: { tenantDb, organizationId, userId: req.user.id, branchId: sub.branchId, roleKey: 'MEMBER', req } };
};

const myRefundStatus = async (req, res, next) => {
  try {
    const { sub, ctx } = await _memberRefundContext(req);
    return sendSuccess(res, await refundService.memberStatus(ctx.tenantDb, sub));
  } catch (err) {
    next(err);
  }
};

const requestMyRefund = async (req, res, next) => {
  try {
    const { sub, ctx } = await _memberRefundContext(req);
    const outcome = sub.status === 'CANCELLED'
      ? await refundService.requestRefund(ctx, sub, { reason: req.body.reason })
      : await refundService.requestRefundAndCancel(ctx, sub.id, { reason: req.body.reason });
    return sendSuccess(res, { request: refundService.serializeRequest(outcome.request), duplicate: outcome.duplicate, status: 'PENDING' },
      outcome.duplicate ? 'Refund already asked for' : 'Membership cancelled and refund requested. The gym will review it.', outcome.duplicate ? 200 : 201);
  } catch (err) {
    next(err);
  }
};

const listFreezeRequests = async (req, res, next) => {
  try {
    const scope = await resolveBranchScope(req, req.query.branchId || null, 'subscriptions.freeze.request.review', 'freeze requests');
    const where = { status: req.query.status || 'PENDING' };
    if (scope.branchId) where.branchId = scope.branchId;
    else if (Array.isArray(scope.branchIds)) where.branchId = scope.branchIds;
    const rows = await req.tenantDb.models.MembershipFreeze.findAll({ where, order: [['createdAt', 'ASC']], limit: 100 });
    const genderScopeService = require('../services/member-gender-scope.service');
    const access = require('../services/access.service');
    const visible = [];
    const { User, DeviceMember } = require('../models/platform');
    for (const row of rows) {
      const grants = await access.resolve(req.tenantDb, req.organizationId, req.user.id || req.user.sub, row.branchId);
      try { await genderScopeService.assertInScope(req.tenantDb, { memberId: row.requestedBy, branchId: row.branchId, genderScope: grants.genderScope }); }
      catch { continue; }
      const sub = await req.tenantDb.models.MemberSubscription.findByPk(row.subscriptionId, { attributes: ['id', 'userId', 'membershipPlanId', 'startDate', 'endDate'] });
      if (!sub) continue;
      const [member, branch, deviceMember] = await Promise.all([
        User.findByPk(sub.userId, { attributes: ['fullName'] }),
        req.tenantDb.models.Branch.findByPk(row.branchId, { attributes: ['branchName'] }),
        DeviceMember.findOne({ where: { userId: sub.userId, organizationId: req.organizationId }, order: [['createdAt', 'ASC']], attributes: ['zkPin'] }),
      ]);
      const plan = sub && await req.tenantDb.models.MembershipPlan.findByPk(sub.membershipPlanId, { attributes: ['name', 'freezeLimitDays'] });
      const history = await req.tenantDb.models.MembershipFreeze.findAll({ where: { subscriptionId: row.subscriptionId, status: { [require('sequelize').Op.in]: ['APPROVED', 'COMPLETED', 'ENDED_EARLY'] } }, attributes: ['approvedDays', 'actualDays'] });
      const used = history.reduce((total, freeze) => total + Number(freeze.actualDays ?? freeze.approvedDays ?? 0), 0);
      const frozenDays = Number(row.actualDays ?? row.approvedDays ?? row.requestedDays ?? 0);
      const freezeStartDate = String(row.startDate).slice(0, 10);
      const freezeEndDate = frozenDays === 1 ? freezeStartDate : frozenDays > 1 ? addDays(freezeStartDate, frozenDays - 1) : null;
      visible.push({ ...row.toJSON(), memberId: sub.userId, memberName: member?.fullName || null,
        memberCode: deviceMember?.zkPin == null ? null : `M-${String(deviceMember.zkPin).padStart(6, '0')}`,
        branchName: branch?.branchName || null, startDate: freezeStartDate, freezeEndDate,
        membershipStartDate: sub.startDate, membershipEndDate: sub.endDate,
        planName: plan?.name || null, allowanceDays: Number(plan?.freezeLimitDays || 0), usedDays: Number(used) });
    }
    return sendSuccess(res, { requests: visible });
  } catch (err) { next(err); }
};

const decideFreezeRequest = async (req, res, next) => {
  try {
    const row = await req.tenantDb.models.MembershipFreeze.findByPk(req.params.requestId);
    if (!row || !(await hasBranchAccess(req, row.branchId, 'subscriptions.freeze.request.review'))) throw createError('Freeze request not found', 404, 'not_found');
    const sub = await req.tenantDb.models.MemberSubscription.findByPk(row.subscriptionId);
    try {
      const grants = await require('../services/access.service').resolve(req.tenantDb, req.organizationId, req.user.id || req.user.sub, row.branchId);
      await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, { memberId: sub?.userId, branchId: row.branchId, genderScope: grants.genderScope });
    } catch { throw createError('Freeze request not found', 404, 'not_found'); }
    const outcome = await require('../services/membership-lifecycle.service').reviewFreeze(req.tenantDb, row, req.body,
      { userId: req.user.id || req.user.sub, roleKey: 'STAFF', req });
    return sendSuccess(res, { request: outcome.row, subscription: outcome.sub }, outcome.decision === 'APPROVE' ? 'Freeze request approved' : 'Freeze request declined');
  } catch (err) { next(err); }
};

const endFreezeEarly = async (req, res, next) => {
  try {
    const row = await req.tenantDb.models.MembershipFreeze.findByPk(req.params.freezeId);
    if (!row || !(await hasBranchAccess(req, row.branchId, 'subscriptions.freeze.request.review'))) throw createError('Freeze not found', 404, 'not_found');
    const outcome = await require('../services/membership-lifecycle.service').earlyEnd(req.tenantDb, row,
      { userId: req.user.id || req.user.sub, roleKey: 'STAFF', req, reason: req.body.reason });
    await require('../models/platform').UserGymMembership.update({ status: outcome.sub.status, endDate: outcome.sub.endDate }, { where: { subscriptionId: outcome.sub.id } });
    await require('../services/audit.service').record({ tenantDb: req.tenantDb, branchId: outcome.sub.branchId, userId: req.user.id || req.user.sub, roleKey: 'STAFF', req },
      { action: 'membership.freeze.end_early', targetType: 'membership_freeze', targetId: row.id, before: outcome.before, after: { status: outcome.sub.status, actualDays: outcome.row.actualDays, startDate: outcome.sub.startDate, endDate: outcome.sub.endDate, freezeFrom: null, freezeTo: null } });
    await require('../services/membership-lifecycle.service').addStatus(req.tenantDb, outcome.sub.id, 'freeze_ended', 'Membership freeze ended', 'The gym ended your membership freeze early. Access is available again.', `/traveler/subscriptions/${outcome.sub.id}`, 'freeze_ended', { freezeRequestId: outcome.row.id });
    return sendSuccess(res, { freeze: outcome.row, subscription: outcome.sub }, 'Freeze ended early');
  } catch (err) { next(err); }
};

// ── Staff: GET /subscriptions/staff/refund-requests, POST …/:requestId/decide ─
const listRefundRequests = async (req, res, next) => {
  try {
    const { branchId, branchIds } = await resolveBranchScope(req, req.query.branchId || null, 'subscriptions.view', 'refund requests');
    const rows = await refundService.listRequests(req.tenantDb, {
      branchIds: branchId ? [branchId] : branchIds,
      status: req.query.status || null,
    });
    return sendSuccess(res, { requests: rows });
  } catch (err) {
    next(err);
  }
};

const decideRefundRequest = async (req, res, next) => {
  try {
    const row = await req.tenantDb.models.RefundRequest.findByPk(req.params.requestId);
    if (!row || !(await hasBranchAccess(req, row.branchId, 'subscriptions.view'))) throw createError('Refund request not found', 404);
    const accessService = require('../services/access.service');
    const organizationId = req.organizationId || req.user?.organizationId;
    const userId = req.user.id || req.user.sub;
    const grants = await accessService.resolve(req.tenantDb, organizationId, userId, row.branchId);
    if (grants.tierFor('payments.refund') !== 'DIRECT') {
      const err = createError('Only someone who can issue refunds directly can decide a refund request', 403);
      err.code = 'refund_not_permitted';
      throw err;
    }
    const ctx = { tenantDb: req.tenantDb, organizationId, userId, branchId: row.branchId, grants, roleKey: (grants.roleKeys || [])[0] || null, req };
    const { request, refund } = await refundService.decide(ctx, row.id, {
      decision: req.body.decision, amount: req.body.amount, reason: req.body.reason,
    });
    return sendSuccess(res, { request: refundService.serializeRequest(request), refund }, request.status === 'APPROVED' ? 'Refund approved' : 'Refund request rejected');
  } catch (err) {
    next(err);
  }
};

// ── Host: GET / PUT /subscriptions/staff/refund-policy (enterprise D12, API contract G9) ──
// The policy belongs to the branch. GET with ?branchId= answers that branch; without it, every branch the caller
// sees. PUT takes `branchId` or `applyToAllBranches: true` (neither: 422 branch_required). Changing a branch needs a
// direct payments.refund at that branch (Owner / Org admin by default); `applyToAllBranches` skips and lists the rest.
const _refundGrants = (req, branchId) => {
  const accessService = require('../services/access.service');
  const organizationId = req.organizationId || req.user?.organizationId;
  const userId = req.user.id || req.user.sub;
  return accessService.resolve(req.tenantDb, organizationId, userId, branchId);
};

const getRefundPolicy = async (req, res, next) => {
  try {
    const branchId = req.query.branchId || null;
    if (branchId) {
      if (!(await hasBranchAccess(req, branchId, 'subscriptions.view'))) throw createError('Branch not found', 404);
      const p = await refundService.policyFor(req.tenantDb, branchId);
      if (!p.branchId) throw createError('Branch not found', 404);
      return sendSuccess(res, { branchId: p.branchId, refundsAllowed: p.refundsAllowed, refundWindowDays: p.refundWindowDays });
    }
    const branches = await refundService.listPolicies(req.tenantDb, (id) => hasBranchAccess(req, id, 'subscriptions.view'));
    return sendSuccess(res, { branches });
  } catch (err) {
    next(err);
  }
};

const updateRefundPolicy = async (req, res, next) => {
  try {
    const branchId = req.body.branchId || null;
    const applyToAll = req.body.applyToAllBranches === true;
    if (!branchId && !applyToAll) {
      const err = createError('Choose a branch, or apply the policy to all branches', 422);
      err.code = 'branch_required';
      throw err;
    }
    const organizationId = req.organizationId || req.user?.organizationId;
    const userId = req.user.id || req.user.sub;
    const input = { refundsAllowed: req.body.refundsAllowed, refundWindowDays: req.body.refundWindowDays };
    const notPermitted = () => {
      const err = createError('Only someone who can issue refunds directly can change the refund policy', 403);
      err.code = 'refund_not_permitted';
      return err;
    };
    const directAt = async (id) => (await _refundGrants(req, id)).tierFor('payments.refund') === 'DIRECT';

    if (applyToAll) {
      const grants = await _refundGrants(req, null);
      const ctx = { tenantDb: req.tenantDb, organizationId, userId, branchId: null, grants, roleKey: (grants.roleKeys || [])[0] || null, req };
      const result = await refundService.updatePolicyForAll(ctx, input, async (id) => (await hasBranchAccess(req, id, 'subscriptions.view')) && (await directAt(id)));
      if (result.updatedBranchIds.length === 0 && result.skippedBranchIds.length > 0) throw notPermitted();
      return sendSuccess(res, result, 'Refund policy saved');
    }

    if (!(await hasBranchAccess(req, branchId, 'subscriptions.view'))) throw createError('Branch not found', 404);
    const grants = await _refundGrants(req, branchId);
    if (grants.tierFor('payments.refund') !== 'DIRECT') throw notPermitted();
    const ctx = { tenantDb: req.tenantDb, organizationId, userId, branchId, grants, roleKey: (grants.roleKeys || [])[0] || null, req };
    const policy = await refundService.updatePolicy(ctx, branchId, input);
    return sendSuccess(res, policy, 'Refund policy saved');
  } catch (err) {
    next(err);
  }
};

/** POST /subscriptions/staff/:id/cancel: `refund: true` cancels with a refund (NEW-253); otherwise as before. */
const staffCancel = (req, res, next) =>
  (req.body && req.body.refund === true ? staffCancelWithRefund : staffCancelPlain)(req, res, next);

module.exports = {
  staffFreeze, staffCancel,
  setExpiryReminder, removeExpiryReminder, withdrawFreezeRequest, listFreezeRequests, decideFreezeRequest, endFreezeEarly,
  staffRefundQuote, myRefundStatus, requestMyRefund, listRefundRequests, decideRefundRequest, getRefundPolicy, updateRefundPolicy,
  subscribe, quote, listMySubscriptions, freeze, cancel, cancelPreview, renew, renewQuote, changePlanQuote, changePlan,
  listForStaff, getForStaff, collectionPreview, createJoiningFeeWaiverRequest, listJoiningFeeWaiverRequests, decideJoiningFeeWaiverRequest, preview, createStaffSubscription,
  getMySubscriptionDetail, uploadSubscriptionProof, activateSubscription,
  getMemberBranchSubscriptionStatus, getUpgradeOptions, upgradeQuote, upgradeSubscription,
  staffRenewQuote, staffChangePlanQuote, staffUpgradeQuote,
  staffApplyRenewal, staffApplyChangePlan, staffApplyUpgrade,
  staffFirstPaymentQuote,
  getSubscriptionQrToken,
};
