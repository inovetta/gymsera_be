const access = require('./access.service');
const branchAccess = require('../utils/branchAccess.utils');
const { createError } = require('../utils/response.utils');

const familyBranchGrants = async (req, branchId) => {
  if (await branchAccess.hasAllBranches(req)) return access.ownerGrants();
  const grants = await access.resolve(
    req.tenantDb,
    req.tenantDb.organizationId || req.user.organizationId,
    req.user.id || req.user.sub,
    branchId,
  );
  if (!grants.keys().length) throw createError('Family not found.', 404, 'family_not_found');
  return grants;
};

module.exports = { familyBranchGrants };
