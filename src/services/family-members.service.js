const { createError } = require('../utils/response.utils');

const removalContext = async (req, familyId, familyMemberId) => {
  const { FamilySubscription, FamilyMember, MemberSubscription } = req.tenantDb.models;
  const family = await FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  const member = family && await FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']] });
  if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
  if (Number(member.slotNumber) === 1) throw createError('The primary family member cannot be removed.', 409, 'primary_member');
  if (family.status !== 'ACTIVE') throw createError('Only active family members can be removed.', 409, 'family_not_active');
  const subscription = member.memberSubscriptionId && await MemberSubscription.findOne({ where: { id: member.memberSubscriptionId, userId: member.userId || member.contactlessMemberId, branchId: family.branchId }, order: [['id', 'ASC']] });
  if (!subscription || subscription.status !== 'ACTIVE' || member.state !== 'ACTIVE') throw createError('Family member subscription is not active.', 409, 'member_not_active');
  return { family, member, subscription };
};

const previewRemove = async (req, familyId, familyMemberId) => {
  const { family, member, subscription } = await removalContext(req, familyId, familyMemberId);
  const userId = member.userId || member.contactlessMemberId;
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['id', 'fullName'] });
  return {
    member: {
      familyMemberId: member.id, slotNumber: member.slotNumber, displayName: req.grants?.has('members.pii.view') ? user?.fullName || null : null,
      relationship: member.relationship, state: member.state, status: subscription.status, memberSubscriptionId: subscription.id,
    },
    period: { startDate: subscription.startDate, endDate: subscription.endDate },
    lines: [], amountDelta: 0,
    refundPolicy: { automaticRefund: false, path: 'existing_staff_refund_path', paymentId: family.paymentId },
    allowedActions: { remove: { allowed: true, reasonCode: null } },
  };
};

const removeMember = async (req, familyId, familyMemberId, { reason, idempotencyKey } = {}) => {
  const cleanReason = String(reason || '').trim();
  const key = String(idempotencyKey || '').trim();
  if (cleanReason.length < 10 || cleanReason.length > 500) throw createError('A 10 to 500 character reason is required.', 422, 'validation_failed');
  if (key.length < 8 || key.length > 128) throw createError('A valid idempotencyKey is required.', 422, 'validation_failed');
  const actorUserId = req.user.id || req.user.sub;
  return req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
    const priorEvent = await req.tenantDb.models.FamilyRosterEvent.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, action: 'MEMBER_REMOVED' },
      order: [['occurredAt', 'DESC'], ['id', 'ASC']], transaction,
    });
    if (member.state === 'REMOVED' && priorEvent?.priceImpactSnapshot?.idempotencyKey === key) {
      return { replay: true, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: member.memberSubscriptionId, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
    }
    if (Number(member.slotNumber) === 1) throw createError('The primary family member cannot be removed.', 409, 'primary_member');
    if (family.status !== 'ACTIVE') throw createError('Only active family members can be removed.', 409, 'family_not_active');
    if (member.state !== 'ACTIVE' || !member.memberSubscriptionId) throw createError('Family member subscription is not active.', 409, 'member_not_active');
    const subscription = await req.tenantDb.models.MemberSubscription.findOne({
      where: { id: member.memberSubscriptionId, userId: member.userId || member.contactlessMemberId, branchId: family.branchId },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!subscription || subscription.status !== 'ACTIVE') throw createError('Family member subscription is not active.', 409, 'member_not_active');
    const now = new Date();
    await subscription.update({ status: 'CANCELLED', cancelledAt: now, qrCode: null }, { transaction });
    await member.update({ state: 'REMOVED', removedAt: now, updatedBy: actorUserId }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: family.id, familyMemberId: member.id, actorUserId, action: 'MEMBER_REMOVED', reason: cleanReason,
      oldMemberSubscriptionId: subscription.id, occurredAt: now,
      priceImpactSnapshot: { amountDelta: 0, paymentId: family.paymentId, invoiceId: family.invoiceId, idempotencyKey: key },
    }, { transaction });
    return { replay: false, familyId: family.id, familyMemberId: member.id, memberSubscriptionId: subscription.id, state: 'REMOVED', paymentId: family.paymentId, invoiceId: family.invoiceId };
  });
};

module.exports = { previewRemove, removeMember };
