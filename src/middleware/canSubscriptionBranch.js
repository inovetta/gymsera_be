const accessService = require('../services/access.service');
const { hasAllBranches } = require('../utils/branchAccess.utils');
const { createError } = require('../utils/response.utils');

// Resolve permission against the branch on the tenant subscription row itself.
// A caller cannot choose a branchId query parameter to widen quote access.
module.exports = (permissionKey, { requireDirect = false } = {}) => {
  const middleware = async function canSubscriptionBranch(req, _res, next) {
  try {
    if (!req.tenantDb) return next(createError('This route requires a tenant context', 400));
    const sub = await req.tenantDb.models.MemberSubscription.findByPk(req.params.id);
    if (!sub) return next(createError('Subscription not found', 404, 'subscription_not_found'));
    const branchId = sub.branchId || null;
    const userId = req.user?.id || req.user?.sub;
    const organizationId = req.tenantDb.organizationId || req.user?.organizationId;
    const grants = await hasAllBranches(req)
      ? accessService.ownerGrants()
      : await accessService.resolve(req.tenantDb, organizationId, userId, branchId);
    const requiredPermission = requireDirect ? `${permissionKey}.direct` : permissionKey;
    if (!grants.has(requiredPermission)) return next(createError(`You do not have permission to ${permissionKey} here`, 403));
    req.subscriptionTarget = sub;
    req.subscriptionBranchId = branchId;
    req.grants = grants;
    next();
  } catch (err) { next(err); }
  };
  middleware.permissionKey = permissionKey;
  middleware.requiredTier = requireDirect ? 'DIRECT' : 'REQUEST_OR_DIRECT';
  return middleware;
};
