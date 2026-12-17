const serviceCatalog = require('../services/service-catalog.service');
const memberGenderScope = require('../services/member-gender-scope.service');
const { hasBranchAccess } = require('../utils/branchAccess.utils');
const { sendSuccess, createError } = require('../utils/response.utils');

const pagination = (query = {}) => ({
  page: Math.max(1, Number(query.page) || 1),
  limit: Math.min(100, Math.max(1, Number(query.limit) || 20)),
});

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
    return sendSuccess(res, details);
  } catch (err) { return next(err); }
};

module.exports = { list, get };
