const EVENT_TEXT = Object.freeze({
  family_payment_failed: ['Family payment was not completed', 'A payment for the family membership was not completed.'],
  family_activated: ['Family membership activated', 'The family membership is active.'],
  family_renewed: ['Family membership renewed', 'The family membership has been renewed.'],
  family_member_added: ['Family member added', 'A person was added to the family membership.'],
  family_member_removed: ['Family member removed', 'A person was removed from the family membership.'],
  family_member_replaced: ['Family member replaced', 'A family membership slot has a new member.'],
  family_member_frozen: ['Family member frozen', 'A family member’s membership freeze has started.'],
  family_cancelled: ['Family membership cancelled', 'The family membership has been cancelled.'],
  family_refunded: ['Family membership refunded', 'The family membership was cancelled after a full refund.'],
  family_expired: ['Family membership expired', 'The family membership has expired.'],
});

const inScope = async (tenantDb, members, branchId, genderScope) => {
  try {
    for (const member of members) {
      await require('./member-gender-scope.service').assertInScope(tenantDb, {
        memberId: member.userId || member.contactlessMemberId, branchId, genderScope,
      });
    }
    return true;
  } catch (err) {
    if (err.statusCode === 404 || err.status === 404) return false;
    throw err;
  }
};

const emailNotice = async (userId, event, planName, familyId, { businessId, branchId } = {}) => {
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['email', 'isVerified', 'contactless', 'loginDisabled'] });
  if (user?.email && user.isVerified && !user.contactless && !user.loginDisabled) {
    await require('./email.service').sendFamilyInvitationUpdateEmail(user.email, event, planName, planName, familyId, { businessId, branchId });
  }
};

const notifyFamilyEvent = async (tenantDb, familyId, event, details = {}) => {
  const copy = EVENT_TEXT[event];
  if (!copy || !familyId) return;
  try {
    const family = details.family || await tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
    if (!family) return;
    const members = details.members || await tenantDb.models.FamilyMember.findAll({
      where: { familySubscriptionId: family.id, branchId: family.branchId }, order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    });
    const plan = await tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId }, order: [['id', 'ASC']] });
    const branch = await tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['businessId'] });
    const businessId = branch?.businessId || null;
    const organizationId = tenantDb.organizationId || null;
    const planName = plan?.name || 'family plan';
    const notifyingStates = new Set(['ACCEPTED', 'DESK_CONSENTED', 'READY', 'ACTIVE', 'FROZEN']);
    const currentParticipants = members
      .filter((member) => notifyingStates.has(member.state))
      .map((member) => member.userId || member.contactlessMemberId);
    const recipients = new Set([family.primaryUserId, ...currentParticipants, ...(details.memberUserIds || [])].filter(Boolean));
    if (details.memberUserId) recipients.add(details.memberUserId);
    const memberDeepLink = businessId
      ? `/traveler/families/${family.id}?businessId=${encodeURIComponent(businessId)}&branchId=${encodeURIComponent(family.branchId)}`
      : `/traveler/families/${family.id}`;
    const metadata = {
      event, familyId: family.id, ...(details.familyMemberId ? { familyMemberId: details.familyMemberId } : {}),
      ...(details.memberSubscriptionId ? { memberSubscriptionId: details.memberSubscriptionId } : {}),
      ...(details.paymentId ? { paymentId: details.paymentId } : {}), organizationId, businessId,
      branchId: family.branchId, occurredAt: new Date().toISOString(), planName,
    };
    const notifications = require('./notifications.service');
    for (const userId of recipients) {
      await notifications.createNotification({
        userId, role: 'traveler', type: event, title: copy[0], message: `${copy[1]} Plan: ${planName}.`,
        deepLink: memberDeepLink, metadataJson: metadata,
      }).catch(() => {});
      await emailNotice(userId, event, planName, family.id, { businessId, branchId: family.branchId }).catch(() => {});
    }

    const { RoleAssignment, RoleAssignmentBranch } = tenantDb.models;
    if (!RoleAssignment) return;
    const assignments = await RoleAssignment.findAll({
      where: { status: 'ACTIVE', roleKey: ['OWNER', 'ORG_ADMIN', 'MANAGER'] },
      include: RoleAssignmentBranch ? [{ model: RoleAssignmentBranch, as: 'branchLinks', required: false }] : [],
    });
    const staffIds = new Set(assignments.filter((assignment) => assignment.userId
      && (assignment.scopeType === 'ORG' || (assignment.branchLinks || []).some((link) => link.branchId === family.branchId)))
      .map((assignment) => assignment.userId));
    const { Tenant } = require('../models/platform');
    const tenant = tenantDb.organizationId && await Tenant.findByPk(tenantDb.organizationId, { attributes: ['ownerUserId'] });
    if (tenant?.ownerUserId) staffIds.add(tenant.ownerUserId);
    const access = require('./access.service');
    for (const userId of staffIds) {
      const grants = await access.resolve(tenantDb, tenantDb.organizationId, userId, family.branchId).catch(() => null);
      if (!grants?.has('family.view') || !await inScope(tenantDb, members, family.branchId, grants.genderScope)) continue;
      await notifications.createNotification({
        userId, role: 'staff', type: event, title: copy[0], message: `${copy[1]} Plan: ${planName}.`,
        deepLink: businessId
          ? `/host/families/${family.id}?businessId=${encodeURIComponent(businessId)}&branchId=${encodeURIComponent(family.branchId)}`
          : `/host/families/${family.id}`,
        metadataJson: metadata,
      }).catch(() => {});
    }
  } catch (err) {
    console.warn('[family-notifications] Lifecycle notification was not sent:', err.message);
  }
};

module.exports = { notifyFamilyEvent };
