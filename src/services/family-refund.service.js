const { createError } = require('../utils/response.utils');

const quote = async (req, familyId) => {
  const family = req.family || await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  if (!family || family.id !== familyId) throw createError('Family not found.', 404, 'family_not_found');
  const primary = await req.tenantDb.models.FamilyMember.findOne({
    where: { familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 1 },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  if (!primary?.memberSubscriptionId || primary.branchId !== family.branchId) {
    throw createError('Family payer subscription is missing.', 409, 'family_primary_subscription_missing');
  }
  const subscription = await req.tenantDb.models.MemberSubscription.findOne({
    where: { id: primary.memberSubscriptionId, userId: family.primaryUserId, branchId: family.branchId },
    order: [['id', 'ASC']],
  });
  if (!subscription) throw createError('Family payer subscription is missing.', 409, 'family_primary_subscription_missing');
  const refundQuote = await require('./subscription-refund.service').quote(req.tenantDb, subscription);
  return { ...refundQuote, refundTier: req.grants?.tierFor?.('payments.refund') || null };
};

module.exports = { quote };
