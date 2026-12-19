const serviceCatalog = require('../services/service-catalog.service');
const memberGenderScope = require('../services/member-gender-scope.service');
const { hasBranchAccess } = require('../utils/branchAccess.utils');
const { sendSuccess, createError } = require('../utils/response.utils');

const pagination = (query = {}) => ({
  page: Math.max(1, Number(query.page) || 1),
  limit: Math.min(100, Math.max(1, Number(query.limit) || 20)),
});

const action = (allowed, reasonCode = null) => ({ allowed, reasonCode: allowed ? null : reasonCode });

const purchaseActions = async (req, purchase, details) => {
  const branchId = purchase.branchId;
  const status = String(purchase.status || '').toUpperCase();
  const paymentStatus = String(details.payment?.status || '').toUpperCase();
  const [canRecordPayment, canManageSessions, canCancel] = await Promise.all([
    hasBranchAccess(req, branchId, 'payments.record'),
    require('../utils/branchAccess.utils').hasDirectBranchAccess(req, branchId, 'services.sessions.manage'),
    require('../utils/branchAccess.utils').hasDirectBranchAccess(req, branchId, 'services.cancel'),
  ]);
  const events = details.sessionEvents || [];
  const netSessionsUsed = events.reduce((balance, event) => {
    if (event.eventType === 'SESSION_USED') return balance + Number(event.quantity || 0);
    if (event.eventType === 'SESSION_RESTORED') return balance - Number(event.quantity || 0);
    return balance;
  }, 0);
  const paymentDecisionPending = ['PENDING', 'STAFF_COLLECTED'].includes(paymentStatus);
  const active = status === 'ACTIVE';
  const hasSessionBalance = purchase.remainingSessions !== null && purchase.remainingSessions !== undefined;

  return {
    view: action(true),
    recordPayment: action(canRecordPayment && !details.payment,
      !canRecordPayment ? 'permission_denied' : 'pending_payment_exists'),
    useSession: action(canManageSessions && active && hasSessionBalance && Number(purchase.remainingSessions) > 0,
      !canManageSessions ? 'permission_denied' : !active ? 'service_purchase_not_active' : !hasSessionBalance ? 'sessions_not_applicable' : 'insufficient_sessions'),
    restoreSession: action(canManageSessions && active && hasSessionBalance && netSessionsUsed > 0,
      !canManageSessions ? 'permission_denied' : !active ? 'service_purchase_not_active' : !hasSessionBalance ? 'sessions_not_applicable' : 'restore_exceeds_used_sessions'),
    cancel: action(canCancel && ['PENDING', 'ACTIVE'].includes(status) && !paymentDecisionPending,
      !canCancel ? 'permission_denied' : !['PENDING', 'ACTIVE'].includes(status) ? 'service_purchase_not_cancellable' : 'service_payment_decision_required'),
  };
};

const list = async (req, res, next) => {
  try {
    const branchId = req.query.branchId;
    if (!branchId) throw createError('Select a branch to view service purchases.', 422, 'branch_required');
    if (!(await hasBranchAccess(req, branchId, 'services.view'))) {
      throw createError('You do not have permission to view services at this branch.', 403, 'permission_denied');
    }
    const scopes = await memberGenderScope.resolveBranchGenderScopes(req, { branchId });
    const visibleUserIds = scopes === null ? null : await memberGenderScope.visibleMemberIdsForBranch(
      req.tenantDb, branchId, scopes[0]?.genderScope || 'BOTH'
    );
    const result = await serviceCatalog.listStaffPurchases(req.tenantDb.models, {
      branchId,
      status: req.query.status || null,
      memberId: req.query.memberId || null,
      visibleUserIds,
      ...pagination(req.query),
    });
    // `listStaffPurchases` filters member visibility before paging and returns
    // only the minimum member display name and service/payment context.
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const get = async (req, res, next) => {
  try {
    const purchase = await req.tenantDb.models.ServicePurchase.findByPk(req.params.purchaseId);
    if (!purchase || !(await hasBranchAccess(req, purchase.branchId, 'services.view'))) {
      throw createError('Service purchase not found', 404, 'service_purchase_not_found');
    }
    const grants = await require('../services/access.service').resolve(
      req.tenantDb,
      req.user?.organizationId || req.tenantDb.organizationId,
      req.user?.id || req.user?.sub,
      purchase.branchId,
    );
    await memberGenderScope.assertInScope(req.tenantDb, {
      memberId: purchase.userId, branchId: purchase.branchId, genderScope: grants.genderScope,
    });
    const details = await serviceCatalog.getStaffPurchase(req.tenantDb.models, purchase);
    details.purchase.allowedActions = await purchaseActions(req, purchase, details);
    return sendSuccess(res, details);
  } catch (err) { return next(err); }
};

const cancel = async (req, res, next) => {
  try {
    const purchase = await req.tenantDb.models.ServicePurchase.findByPk(req.params.purchaseId);
    if (!purchase) throw createError('Service purchase not found', 404, 'service_purchase_not_found');
    const grants = await require('../services/access.service').resolve(
      req.tenantDb,
      req.user?.organizationId || req.tenantDb.organizationId,
      req.user?.id || req.user?.sub,
      purchase.branchId,
    );
    await memberGenderScope.assertInScope(req.tenantDb, {
      memberId: purchase.userId, branchId: purchase.branchId, genderScope: grants.genderScope,
    });
    if (!(await require('../utils/branchAccess.utils').hasDirectBranchAccess(req, purchase.branchId, 'services.cancel'))) {
      throw createError('You do not have permission to cancel services at this branch.', 403, 'permission_denied');
    }
    const actorUserId = req.user?.id || req.user?.sub;
    const result = await serviceCatalog.cancelPurchase(req.tenantDb, purchase.id, actorUserId, req.body.reason);
    await require('../services/audit.service').record(
      { tenantDb: req.tenantDb, userId: actorUserId, roleKey: req.user?.role, branchId: purchase.branchId, req },
      { action: 'services.purchase.cancel', targetType: 'ServicePurchase', targetId: purchase.id,
        before: { status: purchase.status }, after: { status: 'CANCELLED', reason: result.reason } }
    );
    const snapshot = purchase.snapshot || {};
    const parsed = typeof snapshot === 'string' ? JSON.parse(snapshot || '{}') : snapshot;
    const notifications = require('../services/notifications.service');
    await notifications.createNotification({
      userId: purchase.userId,
      role: 'traveler',
      type: 'service_purchase_cancelled',
      title: 'Service purchase cancelled',
      message: `${parsed.service?.name || parsed.serviceName || 'Your service purchase'} was cancelled by staff.`,
      deepLink: `/me/services/${purchase.id}`,
      metadataJson: { event: 'service_purchase_cancelled', purchaseId: purchase.id, serviceId: purchase.serviceId,
        branchId: purchase.branchId, reasonCode: 'staff_cancelled', occurredAt: new Date().toISOString() },
    }).catch((err) => console.warn('[ServicePurchase] cancellation notification failed:', err.message));
    try {
      const { Tenant } = require('../models/platform');
      const tenant = await Tenant.findByPk(req.tenantDb.organizationId, { attributes: ['ownerUserId'] });
      if (tenant?.ownerUserId && tenant.ownerUserId !== actorUserId) {
        await notifications.createNotification({
          userId: tenant.ownerUserId,
          role: 'host',
          type: 'service_purchase_cancelled',
          title: 'Service purchase cancelled',
          message: `A staff member cancelled ${parsed.service?.name || parsed.serviceName || 'a service purchase'}.`,
          deepLink: `/host/services/purchases/${purchase.id}`,
          metadataJson: { event: 'service_purchase_cancelled', purchaseId: purchase.id, serviceId: purchase.serviceId,
            branchId: purchase.branchId, reasonCode: 'staff_cancelled', occurredAt: new Date().toISOString() },
        });
      }
    } catch (err) {
      console.warn('[ServicePurchase] host cancellation notification failed:', err.message);
    }
    return sendSuccess(res, result, 'Service purchase cancelled');
  } catch (err) { return next(err); }
};

module.exports = { list, get, cancel, purchaseActions };
