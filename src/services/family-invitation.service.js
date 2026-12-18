const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const idOf = (user) => user.id || user.sub;
const expireAt = (now) => new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
const READY_STATES = new Set(['ACCEPTED', 'DESK_CONSENTED']);
const RELATIONSHIPS = new Set(['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER']);
const canManageInvitations = (family) => family.status === 'ACTIVE' || (family.status === 'PENDING' && !family.paymentId);

async function notify({ userId, event, title, message, deepLink, familyId, memberId, invitationId, payerName, planName }) {
  await require('./notifications.service').createNotification({
    userId,
    role: 'traveler',
    type: event,
    title,
    message,
    deepLink,
    metadata: { event, familyId, familyMemberId: memberId, invitationId, occurredAt: new Date().toISOString(), payerName, planName },
  });
}

async function emailNotice(userId, event, personName, planName) {
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['email', 'isVerified', 'contactless'] });
  if (user?.email && user.isVerified && !user.contactless) {
    await require('./email.service').sendFamilyInvitationUpdateEmail(user.email, event, personName, planName);
  }
}

async function expireInvitation(tenantDb, invitation, member, now, transaction) {
  if (invitation.status !== 'INVITED' || new Date(invitation.expiresAt) > now) return false;
  await invitation.update({ status: 'EXPIRED' }, { transaction });
  await member.update({ state: 'EXPIRED', updatedBy: invitation.invitedByUserId }, { transaction });
  await tenantDb.models.FamilyRosterEvent.create({
    familySubscriptionId: invitation.familySubscriptionId,
    familyMemberId: member.id,
    actorUserId: invitation.invitedByUserId,
    action: 'INVITATION_EXPIRED',
    occurredAt: now,
  }, { transaction });
  return true;
}

async function createDraft(req, { familyPlanId, branchId } = {}) {
  const { FamilyMembershipPlan, FamilySubscription, FamilyMember, Branch } = req.tenantDb.models;
  const userId = idOf(req.user);
  const plan = await FamilyMembershipPlan.findOne({ where: { id: familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!branch || !membershipPlan) throw createError('Family plan is unavailable at this branch.', 404, 'family_plan_not_found');
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, userId);
  const family = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const created = await FamilySubscription.create({
      branchId, familyPlanId: plan.id, primaryUserId: userId, payerUserId: userId,
      status: 'PENDING', priceSnapshot: {}, createdBy: userId, updatedBy: userId,
    }, { transaction });
    const primary = await FamilyMember.create({
      familySubscriptionId: created.id, branchId, slotNumber: 1, userId,
      relationship: 'PRIMARY', state: 'ACCEPTED', acceptedAt: new Date(), createdBy: userId, updatedBy: userId,
    }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: created.id, familyMemberId: primary.id, actorUserId: userId,
      action: 'DRAFT_CREATED', occurredAt: new Date(),
    }, { transaction });
    return { created, primary };
  });
  return { familyId: family.created.id, state: family.created.status, primaryMember: { familyMemberId: family.primary.id, slotNumber: 1, state: 'ACCEPTED' } };
}

async function invite(req, familyId, { slotNumber, email, relationship } = {}) {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, FamilyInvitation, MembershipPlan, MembershipPricingOption, MemberSubscription } = req.tenantDb.models;
  const userId = idOf(req.user);
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!Number.isInteger(Number(slotNumber)) || Number(slotNumber) < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || !RELATIONSHIPS.has(relationship)) {
    throw createError('Invitation fields are invalid.', 422, 'validation_failed');
  }
  const family = await FamilySubscription.findOne({ where: { id: familyId, primaryUserId: userId }, order: [['id', 'ASC']] });
  if (!family || !canManageInvitations(family)) throw createError('Family not found.', 404, 'family_not_found');
  const plan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || Number(slotNumber) > Number(plan.maxMembers || plan.capacity)) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const { User } = require('../models/platform');
  const account = await User.findOne({
    where: {
      [Op.and]: [User.sequelize.where(User.sequelize.fn('LOWER', User.sequelize.col('email')), normalizedEmail), {
        isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE',
      }],
    },
    attributes: ['id', 'email', 'fullName'],
    order: [['id', 'ASC']],
  });
  if (!account) throw createError('No active account with that verified email was found.', 404, 'verified_email_not_found');
  const existing = await MemberSubscription.findOne({
    where: { userId: account.id, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
    order: [['createdAt', 'DESC'], ['id', 'ASC']],
  });
  if (existing) throw createError('This member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
  const pricingOption = await MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = pricingOption && await MembershipPlan.findOne({ where: { id: pricingOption.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!membershipPlan) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, account.id);

  const invitation = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const slot = await FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    let member;
    if (slot) {
      if (!['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED'].includes(slot.state)) throw createError('This family slot is already occupied.', 409, 'family_slot_occupied');
      member = await slot.update({ userId: account.id, contactlessMemberId: null, relationship: String(relationship).slice(0, 40), state: 'INVITED', acceptedAt: null, addedAt: null, removedAt: null, updatedBy: userId }, { transaction });
    } else {
      member = await FamilyMember.create({
        familySubscriptionId: family.id, branchId: family.branchId, slotNumber, userId: account.id,
        relationship: String(relationship).slice(0, 40), state: 'INVITED', createdBy: userId, updatedBy: userId,
      }, { transaction });
    }
    const created = await FamilyInvitation.create({
      familySubscriptionId: family.id, familyMemberId: member.id,
      contactHash: digest(normalizedEmail), contactType: 'EMAIL',
      recipientUserId: account.id, status: 'INVITED', expiresAt: expireAt(new Date()), invitedByUserId: userId,
    }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: family.id, familyMemberId: member.id, actorUserId: userId,
      action: 'INVITATION_SENT', occurredAt: new Date(),
    }, { transaction });
    return { created, member };
  });
  const primaryUser = await require('../models/platform').User.findByPk(userId, { attributes: ['fullName'] });
  const familyPlan = await FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['name'] });
  const deepLink = `/traveler/family-invitations/${invitation.created.id}`;
  await notify({
    userId: account.id, event: 'family_invitation_received', title: 'Family membership invitation',
    message: `${primaryUser?.fullName || 'A member'} invited you to ${familyPlan?.name || 'a family plan'}.`,
    deepLink, familyId: family.id, memberId: invitation.member.id, invitationId: invitation.created.id,
    payerName: primaryUser?.fullName || 'A member', planName: familyPlan?.name || 'Family plan',
  });
  await require('./email.service').sendFamilyInvitationEmail(account.email, primaryUser?.fullName || 'A member', familyPlan?.name || 'Family plan', deepLink);
  return { invitationId: invitation.created.id, state: 'INVITED', expiresAt: invitation.created.expiresAt };
}

async function listInvitations(req) {
  const { FamilyInvitation, FamilyMember, FamilySubscription, FamilyMembershipPlan } = req.tenantDb.models;
  const userId = idOf(req.user);
  const rows = await FamilyInvitation.findAll({
    where: { recipientUserId: userId, status: 'INVITED' },
    order: [['createdAt', 'DESC'], ['id', 'ASC']],
  });
  const invitations = [];
  for (const row of rows) {
    const member = await FamilyMember.findOne({ where: { id: row.familyMemberId, userId }, order: [['id', 'ASC']] });
    if (!member) continue;
    const expired = await req.tenantDb.sequelize.transaction((transaction) => expireInvitation(req.tenantDb, row, member, new Date(), transaction));
    if (expired) {
      await notify({ userId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: '/traveler/inbox', familyId: row.familySubscriptionId, memberId: member.id, invitationId: row.id });
      const expiredFamily = await FamilySubscription.findOne({ where: { id: row.familySubscriptionId }, order: [['id', 'ASC']] });
      if (expiredFamily) {
        const [payer, plan] = await Promise.all([
          require('../models/platform').User.findByPk(expiredFamily.primaryUserId, { attributes: ['fullName'] }),
          FamilyMembershipPlan.findByPk(expiredFamily.familyPlanId, { attributes: ['name'] }),
        ]);
        await emailNotice(userId, 'expired', payer?.fullName || 'A member', plan?.name || 'Family plan');
        await emailNotice(expiredFamily.primaryUserId, 'expired', 'A member', plan?.name || 'Family plan');
        await notify({ userId: expiredFamily.primaryUserId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: `/traveler/families/${expiredFamily.id}`, familyId: expiredFamily.id, memberId: member.id, invitationId: row.id, payerName: payer?.fullName, planName: plan?.name });
      }
      continue;
    }
    const family = await FamilySubscription.findOne({ where: { id: row.familySubscriptionId }, order: [['id', 'ASC']] });
    if (!family || !canManageInvitations(family)) continue;
    const primary = await require('../models/platform').User.findByPk(family.primaryUserId, { attributes: ['fullName'] });
    const plan = await FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['name'] });
    const branch = await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['branchName'] });
    invitations.push({ id: row.id, state: 'INVITED', expiresAt: row.expiresAt, payerName: primary?.fullName || 'Member', planName: plan?.name || 'Family plan', branchName: branch?.branchName || null });
  }
  return invitations;
}

async function decide(req, invitationId, decision) {
  const { FamilyInvitation, FamilyMember, FamilySubscription, FamilyMembershipPlan } = req.tenantDb.models;
  const userId = idOf(req.user);
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const invitation = await FamilyInvitation.findOne({ where: { id: invitationId, recipientUserId: userId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!invitation) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const member = await FamilyMember.findOne({ where: { id: invitation.familyMemberId, userId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!member) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    if (await expireInvitation(req.tenantDb, invitation, member, new Date(), transaction)) return { expired: true, family: { id: invitation.familySubscriptionId }, member, invitation };
    if (invitation.status !== 'INVITED' || member.state !== 'INVITED') throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const family = await FamilySubscription.findOne({ where: { id: invitation.familySubscriptionId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !canManageInvitations(family)) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const now = new Date();
    const state = decision === 'accept' ? 'ACCEPTED' : 'DECLINED';
    await invitation.update({ status: state }, { transaction });
    await member.update({ state, acceptedAt: decision === 'accept' ? now : null, updatedBy: userId }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({ familySubscriptionId: family.id, familyMemberId: member.id, actorUserId: userId, action: `INVITATION_${state}`, occurredAt: now }, { transaction });
    return { family, member, state };
  });
  if (result.expired) {
    await notify({ userId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: '/traveler/inbox', familyId: result.family.id, memberId: result.member.id, invitationId });
    const family = await FamilySubscription.findOne({ where: { id: result.family.id }, order: [['id', 'ASC']] });
    if (family) {
      const [payer, plan] = await Promise.all([
        require('../models/platform').User.findByPk(family.primaryUserId, { attributes: ['fullName'] }),
        FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['name'] }),
      ]);
      await emailNotice(userId, 'expired', payer?.fullName || 'A member', plan?.name || 'Family plan');
      await emailNotice(family.primaryUserId, 'expired', 'A member', plan?.name || 'Family plan');
      await notify({ userId: family.primaryUserId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: `/traveler/families/${family.id}`, familyId: family.id, memberId: result.member.id, invitationId, payerName: payer?.fullName, planName: plan?.name });
    }
    throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
  }
  const plan = await FamilyMembershipPlan.findByPk(result.family.familyPlanId, { attributes: ['name'] });
  const primary = await require('../models/platform').User.findByPk(result.family.primaryUserId, { attributes: ['fullName'] });
  const event = decision === 'accept' ? 'family_invitation_accepted' : 'family_invitation_declined';
  await notify({ userId: result.family.primaryUserId, event, title: decision === 'accept' ? 'Family invitation accepted' : 'Family invitation declined', message: `${req.user.fullName || 'A member'} ${decision === 'accept' ? 'accepted' : 'declined'} your invitation.`, deepLink: `/traveler/families/${result.family.id}`, familyId: result.family.id, memberId: result.member.id, invitationId, payerName: primary?.fullName, planName: plan?.name });
  await emailNotice(result.family.primaryUserId, decision === 'accept' ? 'accepted' : 'declined', req.user.fullName || 'A member', plan?.name || 'Family plan');
  return decision === 'accept'
    ? { familyId: result.family.id, familyMemberId: result.member.id, state: 'ACCEPTED' }
    : { state: 'DECLINED' };
}

async function remove(req, familyId, invitationId) {
  const userId = idOf(req.user);
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId: userId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !canManageInvitations(family)) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const invitation = await req.tenantDb.models.FamilyInvitation.findOne({ where: { id: invitationId, familySubscriptionId: family.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const member = invitation && await req.tenantDb.models.FamilyMember.findOne({ where: { id: invitation.familyMemberId, familySubscriptionId: family.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!invitation || !member || invitation.status !== 'INVITED' || member.state !== 'INVITED') throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const now = new Date();
    await invitation.update({ status: 'REMOVED', revokedAt: now }, { transaction });
    await member.update({ state: 'REMOVED', removedAt: now, updatedBy: userId }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({ familySubscriptionId: family.id, familyMemberId: member.id, actorUserId: userId, action: 'INVITATION_REMOVED', occurredAt: now }, { transaction });
    return { family, member, invitation };
  });
  await notify({ userId: result.invitation.recipientUserId, event: 'family_invitation_removed', title: 'Family invitation removed', message: 'A family membership invitation was removed.', deepLink: '/traveler/inbox', familyId: result.family.id, memberId: result.member.id, invitationId });
  const [payer, plan] = await Promise.all([
    require('../models/platform').User.findByPk(userId, { attributes: ['fullName'] }),
    req.tenantDb.models.FamilyMembershipPlan.findByPk(result.family.familyPlanId, { attributes: ['name'] }),
  ]);
  await emailNotice(result.invitation.recipientUserId, 'removed', payer?.fullName || 'A member', plan?.name || 'Family plan');
  return { state: 'REMOVED' };
}

async function addDeskMember(req, familyId, payload, actorId = idOf(req.user)) {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, MembershipPricingOption, MembershipPlan } = req.tenantDb.models;
  if (!payload?.deskConsent || payload.deskConsent.confirmed !== true) throw createError('In-person family desk consent is required.', 422, 'consent_required');
  const note = String(payload.deskConsent.note || '').trim();
  if (note.length < 10 || note.length > 500) throw createError('A desk consent note of at least 10 characters is required.', 422, 'desk_consent_note_required');
  const fullName = String(payload.contactlessMember?.fullName || '').trim();
  const slotNumber = Number(payload.slotNumber);
  if (!RELATIONSHIPS.has(payload.relationship)) throw createError('relationship must be SPOUSE, CHILD, PARENT, SIBLING or OTHER.', 422, 'validation_failed');
  if (!fullName || fullName.length > 100 || payload.contactlessMember?.noContact !== true || payload.contactlessMember?.email || payload.contactlessMember?.phone
    || !Number.isInteger(slotNumber) || slotNumber < 2) {
    throw createError('Contactless member fields are invalid.', 422, 'contactless_identity_incomplete');
  }
  const family = await FamilySubscription.findOne({
    where: { id: familyId, branchId: payload.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE'] } },
    order: [['id', 'ASC']],
  });
  if (!family || !canManageInvitations(family)) throw createError('Family not found.', 404, 'family_not_found');
  const plan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || slotNumber > Number(plan.maxMembers || plan.capacity)) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const slot = await FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber }, order: [['id', 'ASC']] });
  if (slot && !['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED', 'NEEDS_DESK_COMPLETION'].includes(slot.state)) {
    throw createError('This family slot is already occupied.', 409, 'family_slot_occupied');
  }
  const option = await MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!membershipPlan) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  const member = await require('./user.service').createMember({
    fullName,
    noContact: true,
    dateOfBirth: payload.contactlessMember.dateOfBirth || undefined,
    gender: payload.contactlessMember.gender || undefined,
  }, req.tenantDb);
  const memberUserId = member.id;
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, memberUserId);
  const now = new Date();
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const target = slot || await FamilyMember.create({
      familySubscriptionId: family.id, branchId: family.branchId, slotNumber, relationship: String(payload.relationship).slice(0, 40),
      state: 'NEEDS_DESK_COMPLETION', createdBy: actorId, updatedBy: actorId,
    }, { transaction });
    const consent = await req.tenantDb.models.FamilyMemberConsent.create({
      familySubscriptionId: family.id, familyMemberId: target.id, contactlessMemberId: memberUserId,
      confirmedByUserId: actorId, method: 'IN_PERSON', scope: 'FAMILY_MEMBERSHIP',
      consentTextVersionHash: digest('NEW-434:FAMILY_DESK_CONSENT:V1'), confirmationNote: note,
      confirmedAt: now, createdByUserId: actorId,
    }, { transaction });
    await target.update({
      userId: null, contactlessMemberId: memberUserId, relationship: String(payload.relationship).slice(0, 40),
      state: 'DESK_CONSENTED', acceptedAt: now, addedAt: now, removedAt: null, updatedBy: actorId,
    }, { transaction });
    await req.tenantDb.models.FamilyRosterEvent.create({
      familySubscriptionId: family.id, familyMemberId: target.id, actorUserId: actorId, action: 'DESK_CONSENTED', consentId: consent.id, occurredAt: now,
    }, { transaction });
    return target;
  });
  return { familyMemberId: result.id, memberId: memberUserId, slotNumber, state: 'DESK_CONSENTED' };
}

async function expireFamilyInvitations(tenantDb, family, now = new Date()) {
  const invitations = await tenantDb.models.FamilyInvitation.findAll({ where: { familySubscriptionId: family.id, status: 'INVITED', expiresAt: { [Op.lte]: now } }, order: [['id', 'ASC']] });
  for (const invitation of invitations) {
    const member = await tenantDb.models.FamilyMember.findOne({ where: { id: invitation.familyMemberId, familySubscriptionId: family.id }, order: [['id', 'ASC']] });
    if (member) await tenantDb.sequelize.transaction((transaction) => expireInvitation(tenantDb, invitation, member, now, transaction));
  }
}

const maskEmail = (email) => {
  if (!email || !email.includes('@')) return undefined;
  const [local, domain] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
};

async function familyMemberRows(tenantDb, family) {
  const rows = await tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
  const { User } = require('../models/platform');
  return Promise.all(rows.map(async (row) => {
    const [invitation, account] = await Promise.all([
      tenantDb.models.FamilyInvitation.findOne({ where: { familyMemberId: row.id }, order: [['createdAt', 'DESC'], ['id', 'ASC']] }),
      row.userId ? User.findByPk(row.userId, { attributes: ['fullName', 'email'] }) : null,
    ]);
    const canManage = canManageInvitations(family) && family.primaryUserId === family.payerUserId && row.slotNumber > 1;
    const inviteAllowed = canManage && ['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED', 'NEEDS_DESK_COMPLETION'].includes(row.state);
    const removeAllowed = canManage && row.state === 'INVITED';
    return {
      familyMemberId: row.id, slotNumber: row.slotNumber, state: row.state, relationship: row.relationship,
      ...(invitation ? { invitationId: invitation.id } : {}), ...(account?.fullName ? { displayName: account.fullName } : {}),
      ...(account?.email ? { emailMasked: maskEmail(account.email) } : {}), ...(row.memberSubscriptionId ? { memberSubscriptionId: row.memberSubscriptionId } : {}),
      allowedActions: {
        invite: { allowed: inviteAllowed, reasonCode: inviteAllowed ? null : (!canManageInvitations(family) ? 'family_not_manageable' : (row.slotNumber === 1 ? 'primary_member' : 'slot_unavailable')) },
        remove: { allowed: removeAllowed, reasonCode: removeAllowed ? null : (!canManageInvitations(family) ? 'family_not_manageable' : (row.slotNumber === 1 ? 'primary_member' : 'not_invited')) },
      },
    };
  }));
}

async function listFamilies(req) {
  const userId = idOf(req.user);
  const families = await req.tenantDb.models.FamilySubscription.findAll({ where: { primaryUserId: userId }, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
  for (const family of families) if (family.status === 'PENDING') await expireFamilyInvitations(req.tenantDb, family);
  return Promise.all(families.filter((family) => family.status === 'PENDING' && !family.paymentId).map(async (family) => {
    const [familyPlan, branch, members] = await Promise.all([
      req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId }, order: [['id', 'ASC']] }),
      req.tenantDb.models.Branch.findOne({ where: { id: family.branchId }, order: [['id', 'ASC']] }),
      req.tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] }),
    ]);
    const option = familyPlan?.pricingOptionId
      ? await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: familyPlan.pricingOptionId }, order: [['id', 'ASC']] })
      : null;
    const included = members.filter((member) => !['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'].includes(member.state));
    return {
      familyId: family.id, state: family.status, isDraft: true, familyPlanId: family.familyPlanId,
      branchId: family.branchId, businessId: branch?.businessId || null,
      membershipPlanId: option?.membershipPlanId || null, pricingOptionId: familyPlan?.pricingOptionId || null,
      memberCount: included.length, createdAt: family.createdAt,
      allowedActions: { quote: { allowed: true, reasonCode: null }, cancel: { allowed: false, reasonCode: 'family_payment_not_created' }, renew: { allowed: false, reasonCode: 'family_not_active' } },
    };
  }));
}

async function getFamily(req, familyId) {
  const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId: idOf(req.user) }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  if (family.status === 'PENDING') await expireFamilyInvitations(req.tenantDb, family);
  const [plan, rows] = await Promise.all([
    req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId }, order: [['id', 'ASC']] }),
    familyMemberRows(req.tenantDb, family),
  ]);
  const included = rows.filter((member) => !['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'].includes(member.state));
  const primaryMember = rows.find((member) => member.slotNumber === 1);
  return {
    family: {
      id: family.id, state: family.status, familyPlanId: family.familyPlanId, planName: plan?.name || null,
      pricingOptionId: plan?.pricingOptionId || null, primarySubscriptionId: primaryMember?.memberSubscriptionId || null,
      paymentId: family.paymentId, invoiceId: family.invoiceId, memberCount: included.length, branchId: family.branchId,
      createdAt: family.createdAt,
      allowedActions: {
        quote: { allowed: family.status === 'PENDING' && !family.paymentId, reasonCode: family.status !== 'PENDING' ? 'family_not_pending' : (family.paymentId ? 'payment_exists' : null) },
        cancel: { allowed: family.status === 'PENDING' && !family.paymentId, reasonCode: family.status !== 'PENDING' ? 'family_not_pending' : (family.paymentId ? 'payment_exists' : null) },
        renew: { allowed: family.status === 'ACTIVE', reasonCode: family.status === 'ACTIVE' ? null : 'family_not_active' },
      },
    },
    members: rows,
  };
}

module.exports = { createDraft, invite, listInvitations, decide, remove, addDeskMember, expireAt, READY_STATES, listFamilies, getFamily };
