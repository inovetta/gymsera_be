const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const loadFamily = async (tenantDb, familyId) => {
  const family = await tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  const members = await tenantDb.models.FamilyMember.findAll({
    where: { familySubscriptionId: family.id, branchId: family.branchId, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
    order: [['slotNumber', 'ASC'], ['id', 'ASC']],
  });
  const primary = members.find((row) => Number(row.slotNumber) === 1);
  if (!primary?.memberSubscriptionId) throw createError('Family payer subscription is missing.', 409, 'family_primary_subscription_missing');
  return { family, members, primary };
};

const assertReason = (reason) => {
  const value = String(reason || '').trim();
  if (value.length < 10 || value.length > 500) throw createError('reason must contain 10 to 500 characters', 422, 'validation_failed');
  return value;
};

const assertStaffScope = async (tenantDb, members, branchId, genderScope) => {
  for (const member of members) {
    await require('./member-gender-scope.service').assertInScope(tenantDb, {
      memberId: member.userId || member.contactlessMemberId, branchId, genderScope,
    });
  }
};

const cancel = async (tenantDb, familyId, { actorUserId, reason, genderScope = null } = {}) => {
  const note = assertReason(reason);
  const { family, members, primary } = await loadFamily(tenantDb, familyId);
  const memberUserIds = members.filter((member) => ['ACCEPTED', 'DESK_CONSENTED', 'READY', 'ACTIVE', 'FROZEN'].includes(member.state))
    .map((member) => member.userId || member.contactlessMemberId).filter(Boolean);
  if (genderScope) await assertStaffScope(tenantDb, members, family.branchId, genderScope);

  let subscriptionIds = [];
  await require('./subscription.service').staffCancel(tenantDb, primary.memberSubscriptionId, {
    voidReason: note,
    withinTransaction: async (transaction) => {
      const lockedFamily = await tenantDb.models.FamilySubscription.findOne({ where: { id: family.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE });
      if (!lockedFamily || lockedFamily.branchId !== family.branchId) throw createError('Family not found.', 404, 'family_not_found');
      const rows = await tenantDb.models.FamilyMember.findAll({
        where: { familySubscriptionId: family.id, branchId: family.branchId, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
        order: [['slotNumber', 'ASC'], ['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
      });
      subscriptionIds = [...new Set(rows.map((row) => row.memberSubscriptionId).filter(Boolean))];
      const subscriptions = await tenantDb.models.MemberSubscription.findAll({
        where: { id: { [Op.in]: subscriptionIds }, branchId: family.branchId },
        order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
      });
      if (subscriptions.length !== subscriptionIds.length || !subscriptionIds.includes(primary.memberSubscriptionId)) {
        throw createError('Family subscription linkage is incomplete.', 409, 'family_member_not_ready');
      }
      for (const subscription of subscriptions) {
        if (subscription.id !== primary.memberSubscriptionId && !['CANCELLED', 'EXPIRED'].includes(subscription.status)) {
          await subscription.update({ status: 'CANCELLED', cancelledAt: new Date() }, { transaction });
        }
      }
      const models = tenantDb.models;
      if (models.Payment) {
        const pendingPayments = await models.Payment.findAll({
          where: { referenceEntityId: { [Op.in]: subscriptionIds }, paymentFor: 'MEMBERSHIP', status: 'PENDING' },
          order: [['id', 'ASC']], transaction, lock: transaction.LOCK.UPDATE,
        });
        for (const payment of pendingPayments) await payment.update({
          status: 'CANCELLED', notes: `${payment.notes ? `${payment.notes}\n` : ''}Family cancellation: ${note}`,
        }, { transaction });
      }
      if (models.Invoice) await models.Invoice.update({ status: 'CANCELLED' }, {
        where: { referenceEntityId: { [Op.in]: subscriptionIds }, status: 'ISSUED' }, transaction,
      });
      if (models.MembershipFreeze) await models.MembershipFreeze.update({ status: 'WITHDRAWN', pendingSubscriptionId: null }, {
        where: { subscriptionId: { [Op.in]: subscriptionIds }, status: 'PENDING' }, transaction,
      });
      if (models.MembershipReminder) await models.MembershipReminder.update({ status: 'CANCELLED' }, {
        where: { subscriptionId: { [Op.in]: subscriptionIds } }, transaction,
      });
      const now = new Date();
      await Promise.all(rows.map((member) => member.update({ state: 'REMOVED', removedAt: now }, { transaction })));
      if (models.FamilyInvitation) await models.FamilyInvitation.update({ status: 'REMOVED', revokedAt: now }, {
        where: { familySubscriptionId: family.id, status: 'INVITED' }, transaction,
      });
      await lockedFamily.update({ status: 'CANCELLED', updatedBy: actorUserId || family.primaryUserId }, { transaction });
      await models.FamilyRosterEvent.create({
        familySubscriptionId: family.id, actorUserId: actorUserId || family.primaryUserId,
        action: 'FAMILY_CANCELLED', reason: note, occurredAt: now,
      }, { transaction });
      return { subscriptionIds };
    },
  });

  // Keep the existing cross-tenant membership index in step with ordinary staff cancellation.
  const UserGymMembership = require('../models/platform').UserGymMembership;
  await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: { [Op.in]: subscriptionIds.length ? subscriptionIds : [primary.memberSubscriptionId] } } });
  await require('./family-notifications.service').notifyFamilyEvent(tenantDb, family.id, 'family_cancelled', {
    memberUserIds,
  });
  return { familyId: family.id, state: 'CANCELLED' };
};

const cancelAsPayer = async (req, familyId, reason) => {
  const note = assertReason(reason);
  const { family, primary } = await loadFamily(req.tenantDb, familyId);
  if (String(family.primaryUserId) !== String(req.user.id || req.user.sub)) throw createError('Family not found.', 404, 'family_not_found');
  const subscription = await req.tenantDb.models.MemberSubscription.findOne({ where: { id: primary.memberSubscriptionId, userId: family.primaryUserId, branchId: family.branchId }, order: [['id', 'ASC']] });
  if (!subscription || subscription.status !== 'PENDING') throw createError('Cancellation is only available before family payment.', 403, 'member_cancel_not_allowed');
  const settled = await req.tenantDb.models.Payment.findOne({ where: { referenceEntityId: primary.memberSubscriptionId, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['STAFF_COLLECTED', 'COMPLETED'] } }, order: [['createdAt', 'DESC']] });
  if (settled) throw createError('Cancellation is only available before family payment.', 403, 'member_cancel_not_allowed');
  return cancel(req.tenantDb, family.id, { actorUserId: req.user.id || req.user.sub, reason: note });
};

const validateAction = async (ctx, payload, subscription) => {
  const { family, members, primary } = await loadFamily(ctx.tenantDb, payload.familySubscriptionId);
  if (primary.memberSubscriptionId !== subscription.id || subscription.branchId !== family.branchId) {
    throw createError('Family action must target its primary subscription at the family branch.', 409, 'family_member_not_found');
  }
  const note = assertReason(payload.reason);
  if (ctx.grants?.genderScope) await assertStaffScope(ctx.tenantDb, members, family.branchId, ctx.grants.genderScope);
  return { family, primary, reason: note };
};

module.exports = { loadFamily, assertReason, assertStaffScope, validateAction, cancel, cancelAsPayer };
