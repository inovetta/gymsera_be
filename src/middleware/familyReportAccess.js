const branchAccess = require('../utils/branchAccess.utils');
const accessService = require('../services/access.service');
const { createError } = require('../utils/response.utils');

module.exports = async (req, _res, next) => {
  try {
    const branchId = req.query.branchId || null;
    if (branchId && !(await branchAccess.hasBranchAccess(req, branchId, 'family.reports.view'))) {
      return next(createError('Family report permission is required.', 403, 'permission_denied'));
    }
    const permitted = branchId ? [branchId] : await branchAccess.branchIdsWithPermission(req, 'family.reports.view');
    if (Array.isArray(permitted) && !permitted.length) return next(createError('Family report permission is required.', 403, 'permission_denied'));
    const genderScopes = {};
    for (const id of (branchId ? [branchId] : (permitted || []))) {
      const grants = await accessService.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, id);
      if (!grants.has('family.reports.view')) return next(createError('Family report permission is required.', 403, 'permission_denied'));
      genderScopes[id] = grants.genderScope;
    }
    req.familyReportBranchIds = permitted;
    req.familyReportGenderScopes = genderScopes;
    return next();
  } catch (err) { return next(err); }
};
