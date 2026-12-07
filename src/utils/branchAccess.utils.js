const accessService = require('../services/access.service');
const { createError } = require('./response.utils');

/**
 * Check whether the caller has the specified permission on a given branch.
 *
 * @param {object} req Express request
 * @param {string} branchId Branch UUID
 * @param {string} permissionKey Permission string (e.g. 'payments.view', 'subscriptions.view')
 * @returns {Promise<boolean>}
 */
const hasBranchAccess = async (req, branchId, permissionKey) => {
  if (await hasAllBranches(req)) return true;
  if (!branchId) return false;

  const userId = req.user?.id || req.user?.sub;
  const organizationId = req.user?.organizationId || req.tenantDb?.organizationId || req.organizationId;
  if (userId && organizationId && req.tenantDb) {
    try {
      const grants = await accessService.resolve(req.tenantDb, organizationId, userId, branchId);
      if (grants.has(permissionKey)) return true;
    } catch (err) {
      console.warn('[branchAccess] permission resolution failed:', err.message);
    }
  }

  return false;
};

/**
 * Check whether the caller holds the DIRECT-tier twin of permissionKey on branchId.
 */
const hasDirectBranchAccess = async (req, branchId, permissionKey) => {
  if (await hasAllBranches(req)) return true;
  if (!branchId) return false;

  const userId = req.user?.id || req.user?.sub;
  const organizationId = req.user?.organizationId || req.tenantDb?.organizationId || req.organizationId;
  if (!userId || !organizationId || !req.tenantDb) return false;

  try {
    const grants = await accessService.resolve(req.tenantDb, organizationId, userId, branchId);
    return grants.has(`${permissionKey}.direct`);
  } catch (err) {
    console.warn('[branchAccess] direct permission resolution failed:', err.message);
    return false;
  }
};

/**
 * Callers who are not limited to particular branches: platform admins and the
 * owner of *this* tenant. Ownership is checked against the tenant the request
 * resolved to (membershipService.listOwnedTenants, NEW-47): the account role
 * GYM_HOST / isHost only says the user owns some gym, not this one (NEW-108).
 * `isOwner` is set only by checks made for this request's tenant (tenantContext's
 * role shim, authorize, and this function).
 */
const hasAllBranches = async (req) => {
  if (req?.user?.role === 'PLATFORM_ADMIN') {
    return true;
  }
  if (req?.user?.isOwner === true) {
    return true;
  }
  const userId = req?.user?.id || req?.user?.sub;
  const organizationId = req?.tenantDb?.organizationId || req?.organizationId || req?.user?.organizationId;
  if (!userId || !organizationId) return false;

  try {
    const membershipService = require('../services/membership.service');
    const owned = await membershipService.listOwnedTenants(userId, {
      statuses: ['ACTIVE', 'SUSPENDED'],
      attributes: ['id'],
    });
    if (owned.some((t) => t.id === organizationId)) {
      if (req.user) req.user.isOwner = true;
      return true;
    }
  } catch (err) {
    console.warn('[branchAccess] hasAllBranches owner check failed:', err.message);
  }
  return false;
};

/**
 * The ACTIVE branches at which the caller holds `permissionKey` (NEW-44).
 *
 * Built on hasBranchAccess, branch by branch, so the answer is exactly what a
 * request for that branch would get. An ORG-scoped assignment resolves at every
 * branch, so "organization-wide" needs no separate case.
 *
 * @returns {Promise<string[]|null>} branch ids, or null for "every branch" (owner,
 *   host, platform admin) — null means do not filter, not "no branches".
 */
const branchIdsWithPermission = async (req, permissionKey) => {
  if (await hasAllBranches(req)) return null;
  const { Branch } = req.tenantDb.models;
  const branches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const allowed = [];
  for (const { id } of branches) {
    if (await hasBranchAccess(req, id, permissionKey)) allowed.push(id);
  }
  return allowed;
};

/** Resolve contact visibility the same way for every serializer. */
const canViewMemberPii = async (req, branchId = null) => {
  if (branchId) return hasBranchAccess(req, branchId, 'members.pii.view');
  const branches = await branchIdsWithPermission(req, 'members.pii.view');
  return branches === null || branches.length > 0;
};

/**
 * The ACTIVE branches at which the caller holds any permission at all — "the
 * branches I work at" (NEW-44). Same null convention as branchIdsWithPermission:
 * null means every branch (owner, host, platform admin), not "none".
 */
const branchIdsWithAnyGrant = async (req) => {
  if (await hasAllBranches(req)) return null;
  const userId = req.user?.id || req.user?.sub;
  const organizationId = req.user?.organizationId || req.tenantDb?.organizationId || req.organizationId;
  if (!userId || !organizationId || !req.tenantDb) return [];

  const { Branch } = req.tenantDb.models;
  const branches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const allowed = [];
  for (const { id } of branches) {
    try {
      const grants = await accessService.resolve(req.tenantDb, organizationId, userId, id);
      if (grants.isOwner || grants.keys().length > 0) allowed.push(id);
    } catch (err) {
      console.warn('[branchAccess] permission resolution failed:', err.message);
    }
  }
  return allowed;
};

/**
 * Branch scope for a list endpoint (NEW-49), the NEW-48 pattern in one place.
 *
 * - `branchId` supplied: the caller must hold `permissionKey` there, else 403.
 * - omitted: scope to the branches where they hold it. `branchIds` is null for an
 *   owner/org-wide holder ("do not filter"), never a tenant-wide fallback for anyone else.
 *
 * Reuses the list can.atAnyBranch already attached (req.permittedBranchIds).
 *
 * @returns {Promise<{branchId: string|null, branchIds: string[]|null}>}
 */
const resolveBranchScope = async (req, branchId, permissionKey, noun) => {
  if (branchId) {
    if (!(await hasBranchAccess(req, branchId, permissionKey))) {
      throw createError(`You do not have permission to view ${noun} at this branch`, 403);
    }
    return { branchId, branchIds: null };
  }
  const branchIds = req.permittedBranchIds !== undefined
    ? req.permittedBranchIds
    : await branchIdsWithPermission(req, permissionKey);
  return { branchId: null, branchIds };
};

/**
 * NEW-365 (R-128): permissions were resolved at `actingBranchId`, so whatever the request touches must
 * be at that branch. A caller with no acting branch holds organization-wide grants (or none at all,
 * and was refused earlier).
 */
const assertAtBranch = (actingBranchId, targetBranchId, noun = 'That record') => {
  if (actingBranchId && targetBranchId && targetBranchId !== actingBranchId) {
    throw createError(`${noun} belongs to another branch`, 403, 'permission_denied');
  }
};

module.exports = {
  assertAtBranch,
  resolveBranchScope,
  hasBranchAccess,
  hasDirectBranchAccess,
  hasAllBranches,
  branchIdsWithPermission, canViewMemberPii,
  branchIdsWithAnyGrant,
};
