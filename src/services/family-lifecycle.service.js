const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const familyForSubscription = async (models, subscriptionId, transaction = null) => {
  if (!models.FamilyMember || !models.FamilySubscription || !subscriptionId) return null;
  // Read the relationship first without a row lock, then always lock family before member.
  const memberHint = await models.FamilyMember.findOne({
    where: { memberSubscriptionId: subscriptionId, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['id', 'ASC']],
    ...(transaction ? { transaction } : {}),
  });
  if (!memberHint) return null;
  const family = await models.FamilySubscription.findOne({
    where: { id: memberHint.familySubscriptionId },
    order: [['id', 'ASC']],
    ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
  });
  if (!family) return null;
  const member = await models.FamilyMember.findOne({
    where: { id: memberHint.id, memberSubscriptionId: subscriptionId, familySubscriptionId: family.id,
      state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['id', 'ASC']],
    ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
  });
  if (!member) return null;
  return family ? { family, member } : null;
};

const activateGroup = async (tenantDb, primarySubscriptionId, { transaction, activateSubscription, requestedStartDate = null, startDateReason = null } = {}) => {
  if (!transaction || typeof activateSubscription !== 'function') {
    throw new TypeError('Family activation requires the caller transaction and ordinary subscription activator.');
  }
  const { FamilyMember, FamilyMembershipPlan, MemberSubscription } = tenantDb.models;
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
    where: { familySubscriptionId: family.id, state: { [Op.in]: ['ACCEPTED', 'DESK_CONSENTED', 'READY', 'ACTIVE'] } },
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
    const identityId = row.userId || row.contactlessMemberId;
    return !subscription || !identityId || subscription.userId !== identityId || subscription.branchId !== family.branchId
      || !['PENDING', 'EXPIRED', 'ACTIVE'].includes(subscription.status)
      || (identityId !== family.primaryUserId && !['ACCEPTED', 'DESK_CONSENTED', 'READY'].includes(row.state));
  })) {
    throw createError('Every family member must have an eligible subscription at the family branch.', 409, 'family_member_identity_incomplete');
  }

  const pricingOption = await tenantDb.models.MembershipPricingOption.findOne({
    where: { id: familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' },
    order: [['id', 'ASC']],
    transaction,
  });
  const membershipPlan = pricingOption && await tenantDb.models.MembershipPlan.findOne({
    where: { id: pricingOption.membershipPlanId, status: 'ACTIVE' },
    order: [['id', 'ASC']],
    transaction,
  });
  if (!membershipPlan) throw createError('Family plan not found', 409, 'family_plan_unavailable');
  for (const row of members) {
    const subscription = byId.get(row.memberSubscriptionId);
    await require('./membership-audience.service').assertAudience(tenantDb.models, membershipPlan, subscription.userId, {
      staffManaged: false,
      gymGender: subscription.gymGender,
    });
  }
  const contactless = members.filter((row) => row.contactlessMemberId);
  if (contactless.length) {
    const consents = await tenantDb.models.FamilyMemberConsent.findAll({
      where: {
        familySubscriptionId: family.id,
        familyMemberId: { [Op.in]: contactless.map((row) => row.id) },
        scope: 'FAMILY_MEMBERSHIP',
        revokedAt: null,
      },
      attributes: ['familyMemberId'],
      transaction,
    });
    const consented = new Set(consents.map((row) => row.familyMemberId));
    if (contactless.some((row) => !consented.has(row.id))) {
      throw createError('Record valid desk consent before activating this family member.', 409, 'family_member_identity_incomplete');
    }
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
  if (typeof transaction.afterCommit === 'function') transaction.afterCommit(() => require('./family-notifications.service').notifyFamilyEvent(tenantDb, family.id, 'family_activated'));
  return family;
};

const releasePendingGroup = async (tenantDb, primarySubscriptionId, { transaction, actorUserId, reason, action = 'FAMILY_PAYMENT_REJECTED' } = {}) => {
  if (!transaction) throw new TypeError('Family release requires the caller transaction.');
  const { FamilyMember, MemberSubscription } = tenantDb.models;
  const link = await familyForSubscription(tenantDb.models, primarySubscriptionId, transaction);
  if (!link || Number(link.member.slotNumber) !== 1) return null;
  const { family } = link;
  if (family.status !== 'PENDING') return null;
  const members = await FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
  const memberUserIds = members.filter((member) => ['ACCEPTED', 'DESK_CONSENTED', 'READY', 'ACTIVE', 'FROZEN'].includes(member.state))
    .map((member) => member.userId || member.contactlessMemberId).filter(Boolean);
  const ids = members.map((member) => member.memberSubscriptionId).filter(Boolean);
  const subscriptions = ids.length ? await MemberSubscription.findAll({ where: { id: { [Op.in]: ids } }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE }) : [];
  for (const subscription of subscriptions) {
    if (subscription.status === 'PENDING') await subscription.update({ status: 'CANCELLED', cancelledAt: new Date() }, { transaction });
  }
  const now = new Date();
  await Promise.all(members.map((member) => member.update({ state: 'REMOVED', removedAt: now }, { transaction })));
  if (tenantDb.models.FamilyInvitation) await tenantDb.models.FamilyInvitation.update({ status: 'REMOVED', revokedAt: now }, { where: { familySubscriptionId: family.id, status: 'INVITED' }, transaction });
  await family.update({ status: 'CANCELLED', updatedBy: actorUserId || family.primaryUserId }, { transaction });
  await tenantDb.models.FamilyRosterEvent.create({
    familySubscriptionId: family.id, actorUserId: actorUserId || family.primaryUserId, action,
    reason: String(reason || 'Family payment was not completed.').slice(0, 500), occurredAt: now,
  }, { transaction });
  if (typeof transaction.afterCommit === 'function') transaction.afterCommit(() => require('./family-notifications.service').notifyFamilyEvent(tenantDb, family.id, 'family_payment_failed', { memberUserIds }));
  return { family, members, subscriptionIds: subscriptions.map((subscription) => subscription.id) };
};

const cancelRefundedGroup = async (tenantDb, primarySubscriptionId, { transaction, actorUserId, reason } = {}) => {
  if (!transaction) throw new TypeError('Family refund cancellation requires the caller transaction.');
  const { FamilyMember, MemberSubscription } = tenantDb.models;
  const link = await familyForSubscription(tenantDb.models, primarySubscriptionId, transaction);
  if (!link || Number(link.member.slotNumber) !== 1) return null;
  const { family } = link;
  if (!['ACTIVE', 'FROZEN', 'PENDING'].includes(family.status)) return null;
  const members = await FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
  const ids = members.map((member) => member.memberSubscriptionId).filter(Boolean);
  const subscriptions = ids.length ? await MemberSubscription.findAll({ where: { id: { [Op.in]: ids } }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE }) : [];
  const now = new Date();
  for (const subscription of subscriptions) {
    if (subscription.status !== 'CANCELLED') await subscription.update({ status: 'CANCELLED', cancelledAt: subscription.cancelledAt || now }, { transaction });
  }
  await Promise.all(members.map((member) => member.update({ state: 'REMOVED', removedAt: member.removedAt || now }, { transaction })));
  if (tenantDb.models.FamilyInvitation) await tenantDb.models.FamilyInvitation.update({ status: 'REMOVED', revokedAt: now }, { where: { familySubscriptionId: family.id, status: 'INVITED' }, transaction });
  await family.update({ status: 'CANCELLED', updatedBy: actorUserId || family.primaryUserId }, { transaction });
  await tenantDb.models.FamilyRosterEvent.create({
    familySubscriptionId: family.id, actorUserId: actorUserId || family.primaryUserId, action: 'FAMILY_FULL_REFUND',
    reason: String(reason || 'Primary family payment was fully refunded.').slice(0, 500), occurredAt: now,
  }, { transaction });
  const memberUserIds = members.filter((member) => ['ACCEPTED', 'DESK_CONSENTED', 'READY', 'ACTIVE', 'FROZEN'].includes(member.state))
    .map((member) => member.userId || member.contactlessMemberId).filter(Boolean);
  if (typeof transaction.afterCommit === 'function') transaction.afterCommit(async () => {
    const notify = require('./family-notifications.service').notifyFamilyEvent;
    await notify(tenantDb, family.id, 'family_refunded', { memberUserIds });
    await notify(tenantDb, family.id, 'family_cancelled', { memberUserIds });
  });
  return { family, members, subscriptionIds: subscriptions.map((subscription) => subscription.id) };
};

const refreshFamilyStateForSubscription = async (tenantDb, subscriptionId, transaction = null) => {
  if (!transaction && typeof tenantDb.sequelize?.transaction === 'function') {
    return tenantDb.sequelize.transaction((ownedTransaction) => refreshFamilyStateForSubscription(tenantDb, subscriptionId, ownedTransaction));
  }
  const match = await familyForSubscription(tenantDb.models, subscriptionId, transaction);
  if (!match || match.family.status === 'PENDING' || match.family.status === 'CANCELLED') return match?.family || null;
  const { FamilyMember, MemberSubscription } = tenantDb.models;
  const members = await FamilyMember.findAll({
    where: { familySubscriptionId: match.family.id, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    ...(transaction ? { transaction, lock: transaction.LOCK?.UPDATE } : {}),
  });
  const ids = members.map((row) => row.memberSubscriptionId).filter(Boolean);
  const subscriptions = ids.length ? await MemberSubscription.findAll({
    where: { id: { [Op.in]: ids } }, order: [['id', 'ASC']], ...(transaction ? { transaction } : {}),
  }) : [];
  const statuses = subscriptions.map((row) => row.status);
  let state = match.family.status;
  if (statuses.length && statuses.every((status) => status === 'CANCELLED')) state = 'CANCELLED';
  else if (statuses.length && statuses.every((status) => status === 'EXPIRED' || status === 'CANCELLED')) state = 'EXPIRED';
  else if (statuses.length && statuses.every((status) => status === 'FROZEN' || status === 'CANCELLED')) state = 'FROZEN';
  else if (statuses.includes('ACTIVE') || statuses.includes('PENDING')) state = 'ACTIVE';
  const changed = state !== match.family.status;
  if (changed) await match.family.update({ status: state }, transaction ? { transaction } : undefined);
  if (state === 'EXPIRED') {
    const updateOptions = transaction ? { transaction } : {};
    if (tenantDb.models.FamilyInvitation?.update) {
      await tenantDb.models.FamilyInvitation.update({ status: 'EXPIRED' }, {
        where: { familySubscriptionId: match.family.id, status: 'INVITED' }, ...updateOptions,
      });
    }
    if (FamilyMember.update) {
      await FamilyMember.update({ state: 'EXPIRED' }, {
        where: { familySubscriptionId: match.family.id, state: 'INVITED' }, ...updateOptions,
      });
    }
  }
  if (changed && state === 'EXPIRED' && transaction && typeof transaction.afterCommit === 'function') {
    transaction.afterCommit(() => require('./family-notifications.service').notifyFamilyEvent(tenantDb, match.family.id, 'family_expired'));
  } else if (changed && state === 'EXPIRED' && !transaction) {
    await require('./family-notifications.service').notifyFamilyEvent(tenantDb, match.family.id, 'family_expired');
  }
  return match.family;
};

module.exports = { familyForSubscription, activateGroup, releasePendingGroup, cancelRefundedGroup, refreshFamilyStateForSubscription };
