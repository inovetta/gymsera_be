const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const familyForSubscription = async (models, subscriptionId, transaction = null) => {
  if (!models.FamilyMember || !models.FamilySubscription || !subscriptionId) return null;
  const member = await models.FamilyMember.findOne({
    where: { memberSubscriptionId: subscriptionId, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['id', 'ASC']],
    ...(transaction ? { transaction } : {}),
  });
  if (!member) return null;
  const family = await models.FamilySubscription.findOne({
    where: { id: member.familySubscriptionId },
    order: [['id', 'ASC']],
    ...(transaction ? { transaction } : {}),
  });
  return family ? { family, member } : null;
};

const activateGroup = async (tenantDb, primarySubscriptionId, { transaction, activateSubscription, requestedStartDate = null, startDateReason = null } = {}) => {
  if (!transaction || typeof activateSubscription !== 'function') {
    throw new TypeError('Family activation requires the caller transaction and ordinary subscription activator.');
  }
  const { FamilySubscription, FamilyMember, FamilyMembershipPlan, MemberSubscription } = tenantDb.models;
  const match = await familyForSubscription(tenantDb.models, primarySubscriptionId, transaction);
  if (!match) return null;
  const { family } = match;
  if (family.status === 'ACTIVE') return family;

  const familyPlan = await FamilyMembershipPlan.findOne({
    where: { id: family.familyPlanId, branchId: family.branchId },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK?.UPDATE,
  });
  if (!familyPlan) throw createError('Family plan not found', 409, 'family_plan_unavailable');

  const members = await FamilyMember.findAll({
    where: { familySubscriptionId: family.id, state: { [Op.in]: ['READY', 'ACTIVE'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    transaction,
    lock: transaction.LOCK?.UPDATE,
  });
  const minimum = familyPlan.minMembers || familyPlan.capacity;
  const filled = members.length;
  const activationAllowed = familyPlan.allowUnderfilledActivation
    ? filled >= minimum
    : filled === familyPlan.maxMembers;
  if (!activationAllowed) {
    throw createError('The family roster does not meet its activation requirement.', 409, 'family_minimum_not_met');
  }
  if (!members.some((row) => row.memberSubscriptionId === primarySubscriptionId)) {
    throw createError('The payer subscription is not linked to this family.', 409, 'family_primary_subscription_missing');
  }
  if (members.some((row) => !row.memberSubscriptionId || row.branchId !== family.branchId)) {
    throw createError('Every family member must have an eligible subscription at the family branch.', 409, 'family_member_identity_incomplete');
  }

  const subscriptions = await MemberSubscription.findAll({
    where: { id: { [Op.in]: members.map((row) => row.memberSubscriptionId) } },
    order: [['id', 'ASC']],
    transaction,
    lock: transaction.LOCK?.UPDATE,
  });
  const byId = new Map(subscriptions.map((row) => [row.id, row]));
  if (subscriptions.length !== members.length || members.some((row) => {
    const subscription = byId.get(row.memberSubscriptionId);
    return !subscription || subscription.branchId !== family.branchId || !['PENDING', 'EXPIRED', 'ACTIVE'].includes(subscription.status);
  })) {
    throw createError('Every family member must have an eligible subscription at the family branch.', 409, 'family_member_identity_incomplete');
  }

  // Reuse the ordinary membership activation authority for every person. The
  // caller supplies one Sequelize transaction, so no subset can be committed.
  for (const row of members) {
    await activateSubscription(tenantDb, row.memberSubscriptionId, transaction, requestedStartDate, startDateReason);
  }

  const primary = byId.get(primarySubscriptionId);
  await Promise.all(members.map((row) => row.update({ state: 'ACTIVE' }, { transaction })));
  await family.update({
    status: 'ACTIVE',
    startDate: primary.startDate || family.startDate,
    endDate: primary.endDate || family.endDate,
  }, { transaction });
  return family;
};

module.exports = { familyForSubscription, activateGroup };
