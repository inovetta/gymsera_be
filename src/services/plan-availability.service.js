const { createError } = require('../utils/response.utils');

const unavailable = () => createError(
  'This membership plan or pricing option is not available for sale or renewal. Choose another plan or pricing option.',
  422,
  'plan_not_available'
);

const assertPlanAvailable = (plan) => {
  if (!plan || plan.status !== 'ACTIVE' || Boolean(plan.isDeactivated)) throw unavailable();
  return plan;
};

const assertPricingOptionAvailable = (option) => {
  if (!option || option.status !== 'ACTIVE') throw unavailable();
  return option;
};

const getPlan = async (models, planId, options = {}) => {
  const model = models.MembershipPlan;
  const plan = !planId ? null : model.findByPk
    ? await model.findByPk(planId, options)
    : await model.findOne({ ...options, where: { ...(options.where || {}), id: planId } });
  return assertPlanAvailable(plan);
};

const getPricingOption = async (models, optionId, options = {}) => {
  const model = models.MembershipPricingOption;
  const option = !optionId ? null : model.findByPk
    ? await model.findByPk(optionId, options)
    : await model.findOne({ ...options, where: { ...(options.where || {}), id: optionId } });
  return assertPricingOptionAvailable(option);
};

module.exports = { assertPlanAvailable, assertPricingOptionAvailable, getPlan, getPricingOption };
