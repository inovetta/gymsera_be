const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');

const quote = async (req, familyId, { pricingOptionId } = {}) => {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, MembershipPricingOption, MembershipPlan, MemberSubscription } = req.tenantDb.models;
  const family = await FamilySubscription.findOne({ where: { id: familyId, status: { [Op.in]: ['ACTIVE', 'FROZEN', 'EXPIRED'] } }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found or cannot be renewed.', 404, 'family_not_found');
  const familyPlan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = familyPlan && await MembershipPricingOption.findOne({
    where: { id: pricingOptionId || familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']],
  });
  const plan = option && await MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!familyPlan || !option || option.id !== familyPlan.pricingOptionId || !plan) throw createError('Family plan or pricing option is unavailable.', 409, 'renewal_not_available');

  const roster = await FamilyMember.findAll({
    where: { familySubscriptionId: family.id, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  const capacity = Number(familyPlan.maxMembers || familyPlan.capacity);
  const minimum = Number(familyPlan.minMembers || familyPlan.capacity);
  if (roster.length < minimum || roster.length > capacity || roster.some((row) => !row.memberSubscriptionId || !['ACTIVE', 'FROZEN', 'EXPIRED'].includes(row.state))) {
    throw createError('Every included family member must have a renewable subscription.', 409, 'renewal_not_available');
  }
  const subscriptions = await MemberSubscription.findAll({
    where: { id: { [Op.in]: roster.map((row) => row.memberSubscriptionId) }, branchId: family.branchId },
    order: [['id', 'ASC']],
  });
  const byId = new Map(subscriptions.map((row) => [row.id, row]));
  if (subscriptions.length !== roster.length || roster.some((row) => {
    const sub = byId.get(row.memberSubscriptionId);
    return !sub || sub.userId !== (row.userId || row.contactlessMemberId) || sub.status === 'CANCELLED';
  })) throw createError('Family member subscriptions are incomplete.', 409, 'renewal_not_available');

  const branch = await req.tenantDb.models.Branch.findOne({ where: { id: family.branchId }, order: [['id', 'ASC']] });
  const today = require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone);
  const periods = {};
  for (const row of roster) {
    const sub = byId.get(row.memberSubscriptionId);
    await require('./member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: row.userId || row.contactlessMemberId,
      branchId: family.branchId,
      genderScope: req.grants?.genderScope || 'BOTH',
    });
    await require('./membership-audience.service').assertAudience(req.tenantDb.models, plan, sub.userId, { staffManaged: true, gymGender: sub.gymGender });
    periods[row.id] = await require('./subscription.service').paymentPeriodFor(req.tenantDb.models, sub, plan.id);
  }

  const baseMinor = require('./family-purchase.service').calculateFamilyBaseMinor(familyPlan, option, roster.length);
  const currency = branch?.currency || 'PKR';
  const discountRules = await req.tenantDb.models.MembershipPricingDiscountRule.findAll({ where: { pricingOptionId: option.id, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const pricing = require('./membership-pricing.service').calculateQuote({
    option: { ...option.get({ plain: true }), price: fromMinorUnits(baseMinor), currency },
    joiningFeeMinor: 0,
    joiningFeeIncluded: false,
    securityDepositMinor: 0,
    discountCandidates: discountRules.map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value })),
    maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
  });
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const shares = require('./family-purchase.service').splitMinorUnits(toMinorUnits(pricing.subtotal), roster.length);
  const lines = roster.map((member, index) => ({
    type: 'MEMBERSHIP', description: `Family renewal — slot ${member.slotNumber}`, quantity: 1,
    unitAmount: fromMinorUnits(shares[index]), amount: fromMinorUnits(shares[index]), slotNumber: member.slotNumber,
    familyMemberId: member.id, memberSubscriptionId: member.memberSubscriptionId,
  }));
  if (pricing.discountTotal > 0) lines.push({ type: 'DISCOUNT', description: 'Family renewal discount', quantity: 1, unitAmount: -pricing.discountTotal, amount: -pricing.discountTotal });
  const snapshot = {
    operation: 'FAMILY_RENEW', familyId: family.id, familyPlanId: familyPlan.id,
    familyPlanUpdatedAt: familyPlan.updatedAt, pricingOptionId: option.id, pricingOptionUpdatedAt: option.updatedAt,
    membershipPlanId: plan.id, membershipPlanUpdatedAt: plan.updatedAt,
    roster: roster.map((row) => ({ familyMemberId: row.id, memberSubscriptionId: row.memberSubscriptionId, userId: row.userId || row.contactlessMemberId, slotNumber: row.slotNumber, state: row.state })),
    amountMinor: toMinorUnits(pricing.total), periods, period: periods[roster.find((row) => Number(row.slotNumber) === 1)?.id] || { startDate: today, endDate: today },
  };
  await req.tenantDb.models.MembershipPriceQuote.create({
    quoteId, userId: family.primaryUserId, memberId: family.primaryUserId, branchId: family.branchId,
    membershipPlanId: plan.id, pricingOptionId: option.id, membershipType: 'FAMILY',
    currency, amount: pricing.total, lines, pricingSnapshot: { ...snapshot, pricing }, expiresAt,
  });
  return { familyId: family.id, quoteId, expiresAt, branchId: family.branchId, pricingOptionId: option.id, membershipType: 'FAMILY', currency, memberCount: roster.length, lines, total: pricing.total, period: snapshot.period };
};

module.exports = { quote };
