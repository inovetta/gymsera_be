const { createError } = require('../utils/response.utils');

const normalizeGender = (value) => {
  const gender = String(value || '').trim().toUpperCase();
  if (['FEMALE', 'WOMAN', 'WOMEN'].includes(gender)) return 'WOMEN';
  if (['MALE', 'MAN', 'MEN'].includes(gender)) return 'MEN';
  return null;
};

const allowedAudiences = (gender) => gender === 'WOMEN' ? ['EVERYONE', 'WOMEN']
  : gender === 'MEN' ? ['EVERYONE', 'MEN'] : ['EVERYONE'];

const assertGymAudienceCompatible = (gymGenderType, audience) => {
  if ((gymGenderType === 'FEMALE_ONLY' && audience === 'MEN') || (gymGenderType === 'MALE_ONLY' && audience === 'WOMEN')) {
    throw createError('This plan audience is incompatible with the gym gender setting.', 422, 'plan_audience_incompatible_with_gym_gender');
  }
};

const assertAudience = async (models, plan, memberId, { staffManaged = false, gymGender = null, allowSamePlanRenewal = false, currentPlanId = null } = {}) => {
  if (!plan || plan.audience === 'EVERYONE' || (allowSamePlanRenewal && String(plan.id) === String(currentPlanId))) return true;
  let genderValue = null;
  if (staffManaged) {
    genderValue = gymGender;
    if (!genderValue && memberId && models.MemberSubscription) {
      const membership = await models.MemberSubscription.findOne({ where: { userId: memberId }, attributes: ['gymGender'], order: [['updatedAt', 'DESC']] });
      genderValue = membership?.gymGender;
    }
  } else {
    const profile = memberId && await models.MemberProfile.findOne({ where: { userId: memberId }, attributes: ['gender'] });
    genderValue = profile?.gender;
  }
  const gender = normalizeGender(genderValue);
  if (!gender) throw createError('Complete the member profile gender before purchasing this plan.', 409, 'profile_gender_required');
  if (plan.audience !== gender) throw createError('This member does not match the plan audience.', 409, 'plan_audience_mismatch');
  return true;
};

module.exports = { normalizeGender, allowedAudiences, assertGymAudienceCompatible, assertAudience };
