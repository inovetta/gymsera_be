const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const idOf = (user) => user.id || user.sub;

const completeDeskIdentity = async (req, familyId, familyMemberId, input = {}) => {
  const identity = input.identity;
  const consent = input.deskConsent;
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)
    || Object.keys(identity).some((key) => key !== 'memberCode')
    || !/^M-\d{6,9}$/.test(String(identity.memberCode || '').trim().toUpperCase())) {
    throw createError('identity.memberCode must be a NEW-424 member code.', 422, 'validation_failed');
  }
  if (!consent || typeof consent !== 'object' || Array.isArray(consent)
    || Object.keys(consent).some((key) => !['method', 'scope', 'textVersion', 'evidenceReference'].includes(key))
    || consent.method !== 'IN_PERSON' || consent.scope !== 'FAMILY_MEMBERSHIP'
    || typeof consent.textVersion !== 'string' || !consent.textVersion.trim() || consent.textVersion.length > 100
    || (consent.evidenceReference != null && (typeof consent.evidenceReference !== 'string' || consent.evidenceReference.trim().length > 191))
    || typeof input.fingerprintEnrollmentRequested !== 'boolean') {
    throw createError('Desk consent fields are invalid.', 422, 'validation_failed');
  }

  const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  const member = family && await req.tenantDb.models.FamilyMember.findOne({
    where: { id: familyMemberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']],
  });
  if (!family || !member) throw createError('Family member not found.', 404, 'family_member_not_found');
  if (!['PENDING', 'ACTIVE'].includes(family.status)) throw createError('Family cannot accept desk identity completion in this state.', 409, 'family_not_active');

  const memberCode = String(identity.memberCode).trim().toUpperCase();
  const pin = memberCode.slice(2);
  const deviceIdentity = await require('./devices/device-identity.service').ownerOfPin(req.tenantDb, pin);
  if (!deviceIdentity || deviceIdentity.retired) throw createError('Contactless identity was not found.', 404, 'member_not_found');
  const memberId = deviceIdentity.memberId;
  const { User } = require('../models/platform');
  const account = await User.findByPk(memberId, { attributes: ['id', 'fullName', 'contactless', 'loginDisabled', 'status'] });
  if (!account || !account.contactless || !account.loginDisabled || account.status !== 'ACTIVE') {
    throw createError('Contactless identity was not found.', 404, 'member_not_found');
  }
  await require('./member-gender-scope.service').assertInScope(req.tenantDb, {
    memberId, branchId: family.branchId, genderScope: req.grants?.genderScope || 'BOTH',
  });
  const plan = await req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = plan && await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!membershipPlan) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, memberId);

  const actorId = idOf(req.user);
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const lockedFamily = await req.tenantDb.models.FamilySubscription.findOne({
      where: { id: family.id, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE'] } },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    const lockedMember = lockedFamily && await req.tenantDb.models.FamilyMember.findOne({
      where: { id: member.id, familySubscriptionId: lockedFamily.id, branchId: lockedFamily.branchId },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!lockedFamily || !lockedMember) throw createError('Family member not found.', 404, 'family_member_not_found');
    if (!['NEEDS_DESK_COMPLETION', 'DESK_CONSENTED'].includes(lockedMember.state)) {
      throw createError('Family member is not awaiting desk identity completion.', 409, 'family_member_not_ready');
    }
    if (lockedMember.contactlessMemberId && lockedMember.contactlessMemberId !== memberId) {
      throw createError('Contactless identity does not match this family slot.', 409, 'contactless_identity_mismatch');
    }
    const duplicate = await req.tenantDb.models.FamilyMember.findOne({
      where: { familySubscriptionId: lockedFamily.id, contactlessMemberId: memberId, id: { [Op.ne]: lockedMember.id }, state: { [Op.notIn]: ['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'] } },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (duplicate) throw createError('This contactless identity already occupies another family slot.', 409, 'family_member_already_linked');
    const overlappingSubscription = await req.tenantDb.models.MemberSubscription.findOne({
      where: { userId: memberId, branchId: lockedFamily.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
      order: [['createdAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (overlappingSubscription && overlappingSubscription.id !== lockedMember.memberSubscriptionId) {
      throw createError('This member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
    }
    const priorConsent = await req.tenantDb.models.FamilyMemberConsent.findOne({
      where: { familySubscriptionId: lockedFamily.id, familyMemberId: lockedMember.id, contactlessMemberId: memberId, scope: 'FAMILY_MEMBERSHIP', revokedAt: null },
      order: [['confirmedAt', 'DESC'], ['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (lockedMember.state === 'DESK_CONSENTED' && lockedMember.contactlessMemberId === memberId && priorConsent) {
      return { family: lockedFamily, member: lockedMember, replayed: true };
    }

    const now = new Date();
    await req.tenantDb.models.FamilyMemberConsent.create({
      familySubscriptionId: lockedFamily.id, familyMemberId: lockedMember.id, contactlessMemberId: memberId,
      confirmedByUserId: actorId, method: consent.method, scope: consent.scope,
      consentTextVersionHash: digest(consent.textVersion.trim()),
      confirmationNote: 'Identity checked at desk and family membership consent recorded.',
      evidenceReference: consent.evidenceReference?.trim() || null, confirmedAt: now, createdByUserId: actorId,
    }, { transaction });
    await lockedMember.update({
      userId: null, contactlessMemberId: memberId, state: 'DESK_CONSENTED', acceptedAt: lockedMember.acceptedAt || now, updatedBy: actorId,
    }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: lockedFamily.id, familyMemberId: lockedMember.id, actorUserId: actorId,
      action: 'DESK_IDENTITY_COMPLETED', occurredAt: now,
      priceImpactSnapshot: { fingerprintEnrollmentRequested: input.fingerprintEnrollmentRequested, biometricConsentRecorded: false },
    }, { transaction });
    return { family: lockedFamily, member: lockedMember, replayed: false };
  });
  if (!result.replayed) await require('./audit.service').record({ tenantDb: req.tenantDb, userId: actorId, branchId: family.branchId, req }, {
    action: 'family.desk_identity.completed', targetType: 'family_member', targetId: member.id,
    after: { familyId: family.id, state: 'DESK_CONSENTED', fingerprintEnrollmentRequested: input.fingerprintEnrollmentRequested, biometricConsentRecorded: false },
  });
  return {
    familyId: family.id, familyMemberId: result.member.id, memberId, slotNumber: result.member.slotNumber,
    state: result.member.state, replayed: result.replayed,
    fingerprintEnrollment: { requested: input.fingerprintEnrollmentRequested, separateBiometricConsentRequired: true, templateWritten: false },
  };
};

module.exports = { completeDeskIdentity };
