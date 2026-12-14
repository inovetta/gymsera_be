const { createError } = require('../utils/response.utils');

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
  const { MemberSubscription } = tenantDb.models;
  const { activatedWhere } = require('./membership-eligibility.service');
  const subscription = await MemberSubscription.findOne({
    // Pending requests are not member-list records and may still have a NULL
    // gender. Looking at one of those rows lets an out-of-scope member bypass
    // the guard after their activated subscription was assigned a gender.
    where: activatedWhere({ userId: memberId, branchId }),
    attributes: ['gymGender'],
    order: [['endDate', 'DESC'], ['updatedAt', 'DESC']],
    paranoid: false,
  });
  if (!subscription || !allows(genderScope, subscription.gymGender)) throw createError('Member not found', 404, 'not_found');
  return true;
};

const filterSubscriptions = (rows, genderScope) => rows.filter((row) => allows(genderScope, row.gymGender));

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
      : !current || String(row.endDate || '') > String(current.endDate || '')
        || (row.endDate === current.endDate && String(row.activatedAt || row.updatedAt || '') > String(current.activatedAt || current.updatedAt || ''));
    if (better) selected.set(row.userId, row);
  }
  return [...selected.values()].filter((row) => allows(
    genderScopes ? genderScopes[row.branchId] : genderScope,
    row.gymGender,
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
  const rows = await MemberSubscription.findAll({
    where: activatedWhere(where), attributes, raw: true,
    order: [['endDate', 'DESC'], ['activatedAt', 'DESC'], ['updatedAt', 'DESC']],
  });
  return selectAuthoritativeSubscriptions(rows, { genderScope, genderScopes, compare, branchId });
};

const visibleMemberIdsForBranch = async (tenantDb, branchId, genderScope) => {
  const rows = await findAuthoritativeSubscriptions(tenantDb, { where: { branchId }, branchId });
  return new Set(rows.filter((row) => allows(genderScope, row.gymGender)).map((row) => row.userId));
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

module.exports = { SCOPES, normalizeScope, allows, assertInScope, filterSubscriptions, selectAuthoritativeSubscriptions, findAuthoritativeSubscriptions, visibleMemberIdsForBranch, whereForScope, callerCapabilities };
