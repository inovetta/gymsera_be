const { createError } = require('../utils/response.utils');
const familyAccess = require('./family-member-access.service');

const findFamilyMember = async (tenantDb, familyId, familyMemberId) => {
  const family = await tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  const member = await tenantDb.models.FamilyMember.findOne({ where: { id: familyMemberId, familySubscriptionId: family.id }, order: [['id', 'ASC']] });
  if (!member) throw createError('Family member not found.', 404, 'family_member_not_found');
  return { family, member };
};

const getMemberQr = async (req, familyId, familyMemberId) => {
  const { FamilyMemberConsent, MemberSubscription } = req.tenantDb.models;
  const callerId = req.user.id || req.user.sub;
  const { family, member } = await findFamilyMember(req.tenantDb, familyId, familyMemberId);
  if (!familyAccess.memberCanUseQr(family, member) && !(family.status === 'ACTIVE' && member.state === 'DESK_CONSENTED')) {
    throw createError('This family member is no longer eligible for QR access.', 404, 'family_member_not_found');
  }
  const memberUserId = member.userId || member.contactlessMemberId;
  const isOwnMember = String(memberUserId) === String(callerId);
  let delegatedDeskAccess = false;

  if (!isOwnMember) {
    if (String(family.primaryUserId) !== String(callerId) || member.state !== 'DESK_CONSENTED') {
      throw createError('This family member QR is not available to this caller.', 404, 'family_member_not_found');
    }
    const { User } = require('../models/platform');
    const account = await User.findByPk(memberUserId, { attributes: ['id', 'contactless', 'phone'] });
    if (!account || account.contactless !== true || account.phone) {
      throw createError('Only a phone-less desk-consented family member can be accessed by the payer.', 404, 'family_member_not_found');
    }
    const consent = await FamilyMemberConsent.findOne({
      where: { familySubscriptionId: family.id, familyMemberId: member.id, scope: 'FAMILY_MEMBERSHIP', revokedAt: null },
      order: [['confirmedAt', 'DESC'], ['id', 'ASC']],
    });
    if (!consent || String(consent.confirmationNote || '').trim().length < 10) {
      throw createError('Recorded family desk consent is required.', 403, 'desk_consent_required');
    }
    delegatedDeskAccess = true;
  }

  const subscription = member.memberSubscriptionId && await MemberSubscription.findOne({
    where: { id: member.memberSubscriptionId, userId: memberUserId }, order: [['id', 'ASC']],
  });
  if (!subscription || subscription.status !== 'ACTIVE') {
    throw createError('This member subscription is not active.', 409, 'qr_member_inactive');
  }
  const { generateAttendanceQrToken, QR_TOKEN_TTL_SECONDS } = require('../utils/qr.utils');
  const qrToken = generateAttendanceQrToken({
    subscriptionId: subscription.id,
    userId: subscription.userId,
    organizationId: req.tenantDb.organizationId,
    branchId: subscription.branchId,
  });

  if (delegatedDeskAccess) await require('./audit.service').record({
    tenantDb: req.tenantDb, userId: callerId, branchId: family.branchId, req,
  }, {
    action: 'families.member.qr.view', targetType: 'family_member', targetId: member.id,
    after: { familyId: family.id, memberSubscriptionId: subscription.id, delegatedByPrimary: true },
  });
  return { qrToken, qrCode: qrToken, expiresIn: QR_TOKEN_TTL_SECONDS };
};

const getPrintCard = async (req, familyId, familyMemberId) => {
  const { MemberSubscription, Branch, MembershipPlan } = req.tenantDb.models;
  const { family, member } = await findFamilyMember(req.tenantDb, familyId, familyMemberId);
  if (!familyAccess.memberCanUseQr(family, member)) throw createError('This family member is no longer eligible for a card.', 404, 'family_member_not_found');
  const memberUserId = member.userId || member.contactlessMemberId;
  const subscription = member.memberSubscriptionId && await MemberSubscription.findOne({
    where: { id: member.memberSubscriptionId, userId: memberUserId, branchId: family.branchId }, order: [['id', 'ASC']],
  });
  if (!subscription) throw createError('Family member subscription not found.', 404, 'family_member_not_found');
  const [branch, plan, identity, user] = await Promise.all([
    Branch.findOne({ where: { id: family.branchId }, order: [['id', 'ASC']] }),
    MembershipPlan.findOne({ where: { id: subscription.membershipPlanId }, order: [['id', 'ASC']] }),
    require('./devices/device-identity.service').identityOf(req.tenantDb, memberUserId),
    require('../models/platform').User.findByPk(memberUserId, { attributes: ['id', 'fullName'] }),
  ]);
  const hasPii = req.grants?.has('members.pii.view') === true;
  return {
    memberId: memberUserId,
    memberName: hasPii ? user?.fullName || null : null,
    deskCode: identity && !identity.retired_at && identity.pin != null ? `M-${String(identity.pin).padStart(6, '0')}` : null,
    branchName: branch?.branchName || branch?.name || null,
    planName: plan?.name || null,
    validUntil: subscription.endDate || null,
    generatedAt: new Date().toISOString(),
  };
};

module.exports = { getMemberQr, getPrintCard };
