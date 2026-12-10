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

module.exports = { SCOPES, normalizeScope, allows, assertInScope, filterSubscriptions, whereForScope, callerCapabilities };
