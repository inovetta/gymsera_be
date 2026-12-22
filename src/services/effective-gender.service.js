const { User } = require('../models/platform');
const { createError } = require('../utils/response.utils');

/**
 * One account/tenant precedence rule for plan eligibility and visibility.
 * Claimed accounts use User.gender (including null). Unclaimed/contactless
 * or accountless members use staff gymGender when supplied, then their own
 * MemberProfile.gender. Account lookup failures always fail closed.
 */
const resolveEffectiveGender = async (tenantModels, userId, { staffManaged = false, gymGender = null } = {}) => {
  let account;
  try {
    account = userId ? await User.findByPk(userId, { attributes: ['id', 'gender', 'contactless', 'claimedAt'] }) : null;
  } catch (_) {
    throw createError('Unable to verify this member’s gender right now. Please retry.', 503, 'gender_lookup_unavailable');
  }
  const unclaimedContactless = account?.contactless && !account.claimedAt;
  if (account && !unclaimedContactless) return account.gender || null;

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

module.exports = { resolveEffectiveGender };
