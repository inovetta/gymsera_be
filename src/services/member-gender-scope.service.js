const { createError } = require('../utils/response.utils');
const { Op } = require('sequelize');
const { membershipDisplayStatus, isBetterMembership } = require('../utils/membership-status.utils');

const SCOPES = Object.freeze(['BOTH', 'MALE_ONLY', 'FEMALE_ONLY']);

const normalizeScope = (scope) => {
  const value = String(scope || 'BOTH').toUpperCase();
  return SCOPES.includes(value) ? value : 'BOTH';
};

const allows = (scope, gender) => {
  const value = gender == null ? null : String(gender).toUpperCase();
  const normalized = normalizeScope(scope);
  return value == null || normalized === 'BOTH' || (normalized === 'MALE_ONLY' && value === 'MALE') || (normalized === 'FEMALE_ONLY' && value === 'FEMALE');
};

const assertInScope = async (tenantDb, { memberId, branchId, genderScope }) => {
  if (!memberId || !branchId || normalizeScope(genderScope) === 'BOTH') return true;
  // Select the same authoritative activated row as member lists first; an old
  // NULL-gender subscription must not override a newer restricted classification.
  const subscriptions = await findAuthoritativeSubscriptions(tenantDb, {
    where: { userId: memberId, branchId },
    branchId,
    genderScope,
  });
  if (!subscriptions.length) throw createError('Member not found', 404, 'not_found');
  return true;
};

const filterSubscriptions = (rows, genderScope) => rows.filter((row) => allows(genderScope, row.effectiveGymGender ?? row.gymGender));

const withEffectiveGymGender = async (tenantDb, rows) => {
  const missing = [...new Set((rows || []).filter((row) => !row.gymGender).map((row) => row.userId).filter(Boolean))];
  if (!missing.length || !tenantDb.models.MemberProfile) return (rows || []).map((row) => ({ ...row, effectiveGymGender: row.gymGender || null }));
  const profiles = await tenantDb.models.MemberProfile.findAll({
    where: { userId: { [Op.in]: missing } }, attributes: ['userId', 'gender'], raw: true,
  });
  const genderByUser = new Map(profiles.map((profile) => [profile.userId, profile.gender || null]));
  return (rows || []).map((row) => ({ ...row, effectiveGymGender: row.gymGender || genderByUser.get(row.userId) || null }));
};

/** Select one authoritative activated subscription per member before applying gender scope. */
const selectAuthoritativeSubscriptions = (rows, {
  genderScope = 'BOTH',
  genderScopes = null,
  compare = null,
  branchId = null,
} = {}) => {
  const selected = new Map();
  for (const row of rows || []) {
    if (branchId && row.branchId !== branchId) continue;
    const current = selected.get(row.userId);
    const better = compare
      ? compare(row, current)
      : !current || (row.displayStatus && current.displayStatus
        ? isBetterMembership(row, current)
        : String(row.endDate || '') > String(current.endDate || '')
          || (row.endDate === current.endDate && String(row.activatedAt || row.updatedAt || '') > String(current.activatedAt || current.updatedAt || '')));
    if (better) selected.set(row.userId, row);
  }
  return [...selected.values()].filter((row) => allows(
    genderScopes ? genderScopes[row.branchId] : genderScope,
    row.effectiveGymGender ?? row.gymGender,
  ));
};

const findAuthoritativeSubscriptions = async (tenantDb, {
  where = {},
  attributes = ['userId', 'branchId', 'gymGender', 'endDate', 'activatedAt', 'updatedAt'],
  genderScope = 'BOTH',
  genderScopes = null,
  compare = null,
  branchId = null,
} = {}) => {
  const { MemberSubscription } = tenantDb.models;
  const { activatedWhere } = require('./membership-eligibility.service');
  let rows = await MemberSubscription.findAll({
    where: activatedWhere(where), attributes, raw: true,
    order: [['endDate', 'DESC'], ['activatedAt', 'DESC'], ['updatedAt', 'DESC']],
  });
  rows = await withEffectiveGymGender(tenantDb, rows);
  let ownerCompare = compare;
  if (!ownerCompare && rows.length) {
    const { computeBusinessDate } = require('./ledger.service');
    const branchIds = [...new Set(rows.map((row) => row.branchId).filter(Boolean))];
    const branches = await tenantDb.models.Branch.findAll({ where: { id: { [Op.in]: branchIds } }, attributes: ['id', 'timezone'] });
    const timezoneByBranch = new Map(branches.map((branch) => [branch.id, branch.timezone]));
    ownerCompare = (a, b) => {
      if (!b) return true;
      const aStatus = membershipDisplayStatus(a, computeBusinessDate(new Date(), timezoneByBranch.get(a.branchId)));
      const bStatus = membershipDisplayStatus(b, computeBusinessDate(new Date(), timezoneByBranch.get(b.branchId)));
      return isBetterMembership({ ...a, displayStatus: aStatus }, { ...b, displayStatus: bStatus });
    };
  }
  return selectAuthoritativeSubscriptions(rows, { genderScope, genderScopes, compare: ownerCompare, branchId });
};

const visibleMemberIdsForBranch = async (tenantDb, branchId, genderScope) => {
  const rows = await findAuthoritativeSubscriptions(tenantDb, { where: { branchId }, branchId, genderScope });
  return new Set(rows.map((row) => row.userId));
};

/** Resolve the caller's per-branch gender scopes for a branch-scoped route. */
const resolveBranchGenderScopes = async (req, { branchId = null, branchIds = null } = {}) => {
  const ids = branchId ? [branchId] : branchIds;
  if (!Array.isArray(ids)) return null; // owner/org-wide caller: no gender restriction
  const access = require('./access.service');
  const organizationId = req.user.organizationId || req.tenantDb.organizationId;
  const userId = req.user.id || req.user.sub;
  const scopes = await Promise.all(ids.map(async (id) => {
    const grants = await access.resolve(req.tenantDb, organizationId, userId, id);
    return { branchId: id, genderScope: normalizeScope(grants.genderScope) };
  }));
  return scopes;
};

/** Build a SQL predicate after selecting each branch/member's authoritative subscription. */
const whereForBranchGenderScopes = async (tenantDb, branchScopes) => {
  if (branchScopes === null) return {};
  const terms = [];
  for (const { branchId, genderScope } of branchScopes || []) {
    if (normalizeScope(genderScope) === 'BOTH') {
      terms.push({ branchId });
      continue;
    }
    const rows = await findAuthoritativeSubscriptions(tenantDb, {
      where: { branchId }, branchId, genderScope,
    });
    const userIds = [...new Set(rows.map((row) => row.userId))];
    if (userIds.length) terms.push({ branchId, userId: { [Op.in]: userIds } });
  }
  return terms.length ? { [Op.or]: terms } : { userId: { [Op.in]: [] } };
};

const assertMemberInBranchGenderScopes = async (tenantDb, memberId, branchScopes) => {
  if (branchScopes === null) return true;
  // A BOTH assignment has no gender exclusion to prove. This also preserves
  // legacy attendance-only member records that predate subscription rows.
  if ((branchScopes || []).some((entry) => normalizeScope(entry.genderScope) === 'BOTH')) return true;
  for (const { branchId, genderScope } of branchScopes || []) {
    const rows = await findAuthoritativeSubscriptions(tenantDb, {
      where: { userId: memberId, branchId }, branchId, genderScope,
    });
    if (rows.length) return true;
  }
  throw createError('Member not found', 404, 'not_found');
};

const whereForScope = (genderScope, sequelize) => {
  const normalized = normalizeScope(genderScope);
  if (normalized === 'BOTH') return {};
  return {
    [sequelize.Op.or]: [
      { gymGender: null },
      { gymGender: normalized === 'MALE_ONLY' ? 'MALE' : 'FEMALE' },
    ],
  };
};

const callerCapabilities = (grants) => ({
  genderScope: normalizeScope(grants?.genderScope),
});

module.exports = { SCOPES, normalizeScope, allows, assertInScope, filterSubscriptions, withEffectiveGymGender, selectAuthoritativeSubscriptions, findAuthoritativeSubscriptions, visibleMemberIdsForBranch, resolveBranchGenderScopes, whereForBranchGenderScopes, assertMemberInBranchGenderScopes, whereForScope, callerCapabilities };
