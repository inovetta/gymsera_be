const { createError } = require('../utils/response.utils');

const normalizeGender = (value) => {
  const gender = String(value || '').trim().toUpperCase();
  if (['FEMALE', 'WOMAN', 'WOMEN'].includes(gender)) return 'WOMEN';
  if (['MALE', 'MAN', 'MEN'].includes(gender)) return 'MEN';
  if (gender === 'OTHER') return 'OTHER';
  return null;
};

const allowedAudiences = (gender) => gender === 'WOMEN' ? ['EVERYONE', 'WOMEN']
  : gender === 'MEN' ? ['EVERYONE', 'MEN'] : ['EVERYONE'];

const assertGymAudienceCompatible = (gymGenderType, audience) => {
  if ((gymGenderType === 'FEMALE_ONLY' && audience === 'MEN') || (gymGenderType === 'MALE_ONLY' && audience === 'WOMEN')) {
    throw createError('This plan audience is incompatible with the gym gender setting.', 422, 'plan_audience_incompatible_with_gym_gender');
  }
};

const assertPlanAudiencesCompatible = (gymGenderType, plans) => {
  for (const plan of Array.isArray(plans) ? plans : []) {
    const audience = plan?.audience === undefined ? 'EVERYONE' : plan.audience;
    if (!['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) {
      throw createError('Plan audience must be EVERYONE, WOMEN, or MEN.', 422, 'validation_failed');
    }
    assertGymAudienceCompatible(gymGenderType, audience);
  }
  return true;
};

const assertAudience = async (models, plan, memberId, { staffManaged = false, gymGender = null, allowSamePlanRenewal = false, currentPlanId = null } = {}) => {
  if (!plan || plan.audience === 'EVERYONE') return true;
  const samePlanRenewal = allowSamePlanRenewal && String(plan.id) === String(currentPlanId);
  const genderValue = await require('./effective-gender.service').resolveEffectiveGender(models, memberId, { staffManaged, gymGender });
  const gender = normalizeGender(genderValue);
  // Existing members may renew when their current gender is unknown, but a known
  // current mismatch and an unavailable platform lookup must still fail closed.
  if (samePlanRenewal && !gender) return true;
  if (!gender) throw createError('Complete the member profile gender before purchasing this plan.', 409, 'profile_gender_required');
  if (plan.audience !== gender) throw createError('This member does not match the plan audience.', 409, 'plan_audience_mismatch');
  return true;
};

module.exports = { normalizeGender, allowedAudiences, assertGymAudienceCompatible, assertPlanAudiencesCompatible, assertAudience };
