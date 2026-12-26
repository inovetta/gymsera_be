const branchAccess = require('../utils/branchAccess.utils');
const accessService = require('../services/access.service');
const { createError } = require('../utils/response.utils');
const { familyBranchGrants } = require('../services/family-access.service');

module.exports = async (req, _res, next) => {
  try {
    const branchId = req.query.branchId || null;
    let permitted;
    const genderScopes = {};
    if (branchId) {
      const grants = await familyBranchGrants(req, branchId);
      if (!grants.has('family.reports.view')) return next(createError('Family report permission is required.', 403, 'permission_denied'));
      permitted = [branchId];
      genderScopes[branchId] = grants.genderScope;
    } else {
      permitted = await branchAccess.branchIdsWithPermission(req, 'family.reports.view');
    }
    if (Array.isArray(permitted) && !permitted.length) return next(createError('Family report permission is required.', 403, 'permission_denied'));
    for (const id of (branchId ? [] : (permitted || []))) {
      const grants = await accessService.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, id);
      if (!grants.has('family.reports.view')) return next(createError('Family report permission is required.', 403, 'permission_denied'));
      genderScopes[id] = grants.genderScope;
    }
    req.familyReportBranchIds = permitted;
    req.familyReportGenderScopes = genderScopes;
    return next();
  } catch (err) { return next(err); }
};
