const { User } = require('../models/platform');
const { createError } = require('../utils/response.utils');

const isAccountGenderAuthoritative = (account) => Boolean(
  account && account.status !== 'DELETED' && !account.deletedAt && !(account.contactless && !account.claimedAt),
);

/**
 * One account/tenant precedence rule for plan eligibility and visibility.
 * Claimed accounts use User.gender (including null). Unclaimed/contactless
 * or accountless members use staff gymGender when supplied, then their own
 * MemberProfile.gender. Account lookup failures always fail closed.
 */
const resolveEffectiveGender = async (tenantModels, userId, { staffManaged = false, gymGender = null } = {}) => {
  let account;
  try {
    account = userId ? await User.findByPk(userId, { attributes: ['id', 'gender', 'contactless', 'claimedAt', 'status', 'deletedAt'] }) : null;
  } catch (_) {
    throw createError('Unable to verify this member’s gender right now. Please retry.', 503, 'gender_lookup_unavailable');
  }
  if (isAccountGenderAuthoritative(account)) return account.gender || null;

  if (staffManaged && gymGender) return gymGender;
  if (staffManaged && userId && tenantModels.MemberSubscription) {
    const membership = await tenantModels.MemberSubscription.findOne({
      where: { userId }, attributes: ['gymGender'], order: [['updatedAt', 'DESC']],
    });
    if (membership?.gymGender) return membership.gymGender;
  }

  const profile = userId && tenantModels.MemberProfile
    ? await tenantModels.MemberProfile.findOne({ where: { userId }, attributes: ['gender'] })
    : null;
  return profile?.gender || null;
};

module.exports = { resolveEffectiveGender, isAccountGenderAuthoritative };
