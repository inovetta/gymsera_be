const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const idOf = (user) => user.id || user.sub;
const expireAt = (now) => new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
const READY_STATES = new Set(['ACCEPTED', 'DESK_CONSENTED']);
const RELATIONSHIPS = new Set(['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER']);
const canManageInvitations = (family) => family.status === 'ACTIVE' || (family.status === 'PENDING' && !family.paymentId);

async function notify({ userId, event, title, message, deepLink, familyId, memberId, invitationId, payerName, planName, businessId, branchId, organizationId }) {
  const query = businessId && branchId ? `?businessId=${encodeURIComponent(businessId)}&branchId=${encodeURIComponent(branchId)}` : '';
  const scopedDeepLink = deepLink && deepLink !== '/traveler/inbox' && query && !deepLink.includes('?') ? `${deepLink}${query}` : deepLink;
  await require('./notifications.service').createNotification({
    userId,
    role: 'traveler',
    type: event,
    title,
    message,
    deepLink: scopedDeepLink,
    metadata: { event, familyId, familyMemberId: memberId, invitationId, organizationId, businessId, branchId, occurredAt: new Date().toISOString(), payerName, planName },
  });
}

async function emailNotice(userId, event, personName, planName, familyId = null, context = {}) {
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['email', 'isVerified', 'contactless'] });
  if (user?.email && user.isVerified && !user.contactless) {
    await require('./email.service').sendFamilyInvitationUpdateEmail(user.email, event, personName, planName, familyId, context);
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
  const organizationId = req.organizationId || req.tenantDb.organizationId;
  const plan = await FamilyMembershipPlan.findOne({ where: { id: familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = await req.tenantDb.models.MembershipPricingOption.findOne({ where: { id: plan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await req.tenantDb.models.MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!branch || !membershipPlan) throw createError('Family plan is unavailable at this branch.', 404, 'family_plan_not_found');
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, userId);
  const tenantLinks = require('./family-tenant-link.service');
  const familyId = require('crypto').randomUUID();
  await tenantLinks.remember({ userId, organizationId, familyId });
  const family = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const created = await FamilySubscription.create({
      id: familyId, branchId, familyPlanId: plan.id, primaryUserId: userId, payerUserId: userId,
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
  return { familyId: family.created.id, state: family.created.status, businessId: branch.businessId, branchId: branch.id, primaryMember: { familyMemberId: family.primary.id, slotNumber: 1, state: 'ACCEPTED' } };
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
  const invitationId = require('crypto').randomUUID();
  await require('./family-tenant-link.service').rememberMany([
    { userId: account.id, organizationId: req.organizationId || req.tenantDb.organizationId, familyId: family.id, invitationId },
    { userId, organizationId: req.organizationId || req.tenantDb.organizationId, familyId: family.id, invitationId },
  ]);

  const invitation = await req.tenantDb.sequelize.transaction(async (transaction) => {
    const slot = await FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    let member;
    if (slot) {
      if (!['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED'].includes(slot.state)) throw createError('This family slot is already occupied.', 409, 'family_slot_occupied');
      member = await slot.update({ userId: account.id, contactlessMemberId: null, memberSubscriptionId: null, relationship: String(relationship).slice(0, 40), state: 'INVITED', acceptedAt: null, addedAt: null, removedAt: null, updatedBy: userId }, { transaction });
    } else {
      member = await FamilyMember.create({
        familySubscriptionId: family.id, branchId: family.branchId, slotNumber, userId: account.id,
        relationship: String(relationship).slice(0, 40), state: 'INVITED', createdBy: userId, updatedBy: userId,
      }, { transaction });
    }
    const created = await FamilyInvitation.create({
      id: invitationId, familySubscriptionId: family.id, familyMemberId: member.id,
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
  const branch = await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['id', 'businessId'] });
  const organizationId = req.organizationId || req.tenantDb.organizationId;
  const deepLink = `/traveler/family-invitations/${invitation.created.id}?businessId=${encodeURIComponent(branch?.businessId || '')}&branchId=${encodeURIComponent(family.branchId)}`;
  await notify({
    userId: account.id, event: 'family_invitation_received', title: 'Family membership invitation',
    message: `${primaryUser?.fullName || 'A member'} invited you to ${familyPlan?.name || 'a family plan'}.`,
    deepLink, familyId: family.id, memberId: invitation.member.id, invitationId: invitation.created.id,
    payerName: primaryUser?.fullName || 'A member', planName: familyPlan?.name || 'Family plan',
    businessId: branch?.businessId || null, branchId: family.branchId, organizationId,
  });
  await require('./email.service').sendFamilyInvitationEmail(account.email, primaryUser?.fullName || 'A member', familyPlan?.name || 'Family plan', deepLink);
  return { invitationId: invitation.created.id, familyId: family.id, state: 'INVITED', expiresAt: invitation.created.expiresAt, businessId: branch?.businessId || null, branchId: family.branchId };
}

async function listInvitations(req, { page = Number(req.query?.page || 1), limit = Number(req.query?.limit || 20), offset = (page - 1) * limit } = {}) {
  const window = offset + limit;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || window > FAMILY_LIST_MAX_ROWS) {
    throw createError('Invitation list page is outside the supported range.', 422, 'family_invitation_list_window_exceeded');
  }
  if (Array.isArray(req.familyTenantDbs)) {
    const dbs = req.familyTenantDbs;
    if (dbs.length > FAMILY_LIST_MAX_GYMS) throw createError('Too many linked gyms to list families safely.', 503, 'family_tenant_limit_exceeded');
    const batches = await Promise.all(dbs.map((tenantDb) => listInvitations({ ...req, tenantDb, familyTenantDbs: null }, { page: 1, limit: window, offset: 0 })));
    const invitations = batches.flatMap((batch) => batch.invitations)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || String(a.organizationId).localeCompare(String(b.organizationId)) || String(a.id).localeCompare(String(b.id)));
    const total = batches.reduce((sum, batch) => sum + batch.total, 0);
    return { invitations: invitations.slice(offset, window), total, hasMore: total > window, partial: false };
  }
  const { FamilyInvitation, FamilyMember, FamilySubscription, FamilyMembershipPlan } = req.tenantDb.models;
  const userId = idOf(req.user);
  const now = new Date();
  const expiredRows = await FamilyInvitation.findAll({
    where: { recipientUserId: userId, status: 'INVITED', expiresAt: { [Op.lte]: now } },
    order: [['expiresAt', 'ASC'], ['id', 'ASC']], limit: FAMILY_LIST_MAX_ROWS,
  });
  for (const expiredRow of expiredRows) {
    const expiredMember = await FamilyMember.findOne({ where: { id: expiredRow.familyMemberId, userId }, order: [['id', 'ASC']] });
    if (!expiredMember) continue;
    const didExpire = await req.tenantDb.sequelize.transaction((transaction) => expireInvitation(req.tenantDb, expiredRow, expiredMember, now, transaction));
    if (!didExpire) continue;
    const expiredFamily = await FamilySubscription.findOne({ where: { id: expiredRow.familySubscriptionId }, order: [['id', 'ASC']] });
    const expiredBranch = expiredFamily && await req.tenantDb.models.Branch.findByPk(expiredFamily.branchId, { attributes: ['businessId'] });
    await notify({ userId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: '/traveler/inbox', familyId: expiredRow.familySubscriptionId, memberId: expiredMember.id, invitationId: expiredRow.id, organizationId: req.tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: expiredFamily?.branchId || null });
    if (expiredFamily) {
      const [payer, plan] = await Promise.all([
        require('../models/platform').User.findByPk(expiredFamily.primaryUserId, { attributes: ['fullName'] }),
        FamilyMembershipPlan.findByPk(expiredFamily.familyPlanId, { attributes: ['name'] }),
      ]);
      const context = { businessId: expiredBranch?.businessId || null, branchId: expiredFamily.branchId };
      await emailNotice(userId, 'expired', payer?.fullName || 'A member', plan?.name || 'Family plan', expiredFamily.id, context);
      await emailNotice(expiredFamily.primaryUserId, 'expired', 'A member', plan?.name || 'Family plan', expiredFamily.id, context);
      await notify({ userId: expiredFamily.primaryUserId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: `/traveler/families/${expiredFamily.id}`, familyId: expiredFamily.id, memberId: expiredMember.id, invitationId: expiredRow.id, payerName: payer?.fullName, planName: plan?.name, organizationId: req.tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: expiredFamily.branchId });
    }
  }
  const { rows, count } = await FamilyInvitation.findAndCountAll({
    where: { recipientUserId: userId, status: 'INVITED', expiresAt: { [Op.gt]: now } },
    order: [['createdAt', 'DESC'], ['id', 'ASC']], limit, offset,
  });
  const invitations = [];
  for (const row of rows) {
    const member = await FamilyMember.findOne({ where: { id: row.familyMemberId, userId }, order: [['id', 'ASC']] });
    if (!member) continue;
    const family = await FamilySubscription.findOne({ where: { id: row.familySubscriptionId }, order: [['id', 'ASC']] });
    if (!family || !canManageInvitations(family)) continue;
    const primary = await require('../models/platform').User.findByPk(family.primaryUserId, { attributes: ['fullName'] });
    const plan = await FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['name'] });
    const branch = await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['id', 'branchName', 'businessId'] });
    invitations.push({ id: row.id, familyId: family.id, state: 'INVITED', expiresAt: row.expiresAt, createdAt: row.createdAt, payerName: primary?.fullName || 'Member', planName: plan?.name || 'Family plan', branchName: branch?.branchName || null, organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: family.branchId });
  }
  return { invitations, total: count, hasMore: count > offset + limit, partial: false };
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
  await require('./family-tenant-link.service').remember({
    userId, organizationId: req.organizationId || req.tenantDb.organizationId,
    familyId: result.family.id, invitationId,
  });
  if (result.expired) {
    const family = await FamilySubscription.findOne({ where: { id: result.family.id }, order: [['id', 'ASC']] });
    const expiredBranch = family && await req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['businessId'] });
    await notify({ userId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: '/traveler/inbox', familyId: result.family.id, memberId: result.member.id, invitationId, organizationId: req.tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: family?.branchId || null });
    if (family) {
      const [payer, plan] = await Promise.all([
        require('../models/platform').User.findByPk(family.primaryUserId, { attributes: ['fullName'] }),
        FamilyMembershipPlan.findByPk(family.familyPlanId, { attributes: ['name'] }),
      ]);
      const context = { businessId: expiredBranch?.businessId || null, branchId: family.branchId };
      await emailNotice(userId, 'expired', payer?.fullName || 'A member', plan?.name || 'Family plan', family.id, context);
      await emailNotice(family.primaryUserId, 'expired', 'A member', plan?.name || 'Family plan', family.id, context);
      await notify({ userId: family.primaryUserId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: `/traveler/families/${family.id}`, familyId: family.id, memberId: result.member.id, invitationId, payerName: payer?.fullName, planName: plan?.name, organizationId: req.tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: family.branchId });
    }
    throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
  }
  const plan = await FamilyMembershipPlan.findByPk(result.family.familyPlanId, { attributes: ['name'] });
  const primary = await require('../models/platform').User.findByPk(result.family.primaryUserId, { attributes: ['fullName'] });
  const event = decision === 'accept' ? 'family_invitation_accepted' : 'family_invitation_declined';
  const branch = await req.tenantDb.models.Branch.findByPk(result.family.branchId, { attributes: ['businessId'] });
  await notify({ userId: result.family.primaryUserId, event, title: decision === 'accept' ? 'Family invitation accepted' : 'Family invitation declined', message: `${req.user.fullName || 'A member'} ${decision === 'accept' ? 'accepted' : 'declined'} your invitation.`, deepLink: `/traveler/families/${result.family.id}`, familyId: result.family.id, memberId: result.member.id, invitationId, payerName: primary?.fullName, planName: plan?.name, organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: result.family.branchId });
  await emailNotice(result.family.primaryUserId, decision === 'accept' ? 'accepted' : 'declined', req.user.fullName || 'A member', plan?.name || 'Family plan', result.family.id, { businessId: branch?.businessId || null, branchId: result.family.branchId });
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
  const branch = await req.tenantDb.models.Branch.findByPk(result.family.branchId, { attributes: ['businessId'] });
  await notify({ userId: result.invitation.recipientUserId, event: 'family_invitation_removed', title: 'Family invitation removed', message: 'A family membership invitation was removed.', deepLink: '/traveler/inbox', familyId: result.family.id, memberId: result.member.id, invitationId, organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: result.family.branchId });
  const [payer, plan] = await Promise.all([
    require('../models/platform').User.findByPk(userId, { attributes: ['fullName'] }),
    req.tenantDb.models.FamilyMembershipPlan.findByPk(result.family.familyPlanId, { attributes: ['name'] }),
  ]);
  await emailNotice(result.invitation.recipientUserId, 'removed', payer?.fullName || 'A member', plan?.name || 'Family plan', result.family.id, { businessId: branch?.businessId || null, branchId: result.family.branchId });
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

async function expireFamilyInvitationsForList(tenantDb, families, limit, now = new Date()) {
  const familyIds = families.filter((family) => family.status === 'PENDING').map((family) => family.id);
  if (!familyIds.length) return;
  const invitations = await tenantDb.models.FamilyInvitation.findAll({
    where: { familySubscriptionId: { [Op.in]: familyIds }, status: 'INVITED', expiresAt: { [Op.lte]: now } },
    order: [['expiresAt', 'ASC'], ['id', 'ASC']], limit,
  });
  for (const invitation of invitations) {
    const member = await tenantDb.models.FamilyMember.findOne({ where: { id: invitation.familyMemberId, familySubscriptionId: invitation.familySubscriptionId }, order: [['id', 'ASC']] });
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

const FAMILY_LIST_MAX_ROWS = 200;
const FAMILY_LIST_MAX_GYMS = 100;

const familyPayerName = (fullName) => {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1].slice(0, 1)}.` : parts[0];
};

async function listFamilies(req, { page = 1, limit = 20, offset = (page - 1) * limit, rowBudget = FAMILY_LIST_MAX_ROWS } = {}) {
  const window = offset + limit;
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || window > FAMILY_LIST_MAX_ROWS) throw createError('Family list page is outside the supported range.', 422, 'family_list_window_exceeded');
  if (Array.isArray(req.familyTenantDbs)) {
    const dbs = req.familyTenantDbs;
    if (dbs.length > FAMILY_LIST_MAX_GYMS) throw createError('Too many linked gyms to list families safely.', 503, 'family_tenant_limit_exceeded');
    const batches = await Promise.all(dbs.map((tenantDb) => listFamilies({ ...req, tenantDb, familyTenantDbs: null }, { page: 1, limit: window, offset: 0, rowBudget: window })));
    const families = batches.flatMap((batch) => batch.families)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || String(a.organizationId).localeCompare(String(b.organizationId)) || String(a.id).localeCompare(String(b.id)));
    const total = batches.reduce((totalCount, batch) => totalCount + batch.total, 0);
    return { families: families.slice(offset, window), total, hasMore: total > window, partial: false };
  }
  const userId = idOf(req.user);
  const { Op, fn, col } = require('sequelize');
  const { FamilyMember, FamilySubscription } = req.tenantDb.models;
  const [ownRosterRows, ownRosterCount] = await Promise.all([
    FamilyMember.findAll({
      where: { userId },
      attributes: ['id', 'familySubscriptionId', 'state', 'memberSubscriptionId'],
      order: [['familySubscriptionId', 'ASC'], ['slotNumber', 'ASC'], ['id', 'ASC']],
      limit: rowBudget,
    }),
    FamilyMember.count({ where: { userId } }),
  ]);
  if (ownRosterCount > rowBudget) throw createError('Family list membership window is too large to answer safely.', 422, 'family_list_membership_window_exceeded');
  const memberships = ownRosterRows.filter((row) => ['ACCEPTED', 'ACTIVE'].includes(row.state));
  const activeFamilyIds = [...new Set(memberships.filter((row) => row.state !== 'REMOVED').map((row) => row.familySubscriptionId))];
  const visibleMemberFamilyIds = activeFamilyIds;
  const visibleWhere = [{ primaryUserId: userId }];
  if (visibleMemberFamilyIds.length) visibleWhere.push({ id: { [Op.in]: visibleMemberFamilyIds } });
  const { count, rows: families } = await FamilySubscription.findAndCountAll({
    where: { [Op.or]: visibleWhere },
    order: [['createdAt', 'DESC'], ['id', 'ASC']], limit, offset, distinct: true,
  });
  await expireFamilyInvitationsForList(req.tenantDb, families, rowBudget);

  const familyPlanIds = [...new Set(families.map((family) => family.familyPlanId).filter(Boolean))];
  const branchIds = [...new Set(families.map((family) => family.branchId).filter(Boolean))];
  const payerIds = [...new Set(families.map((family) => family.primaryUserId).filter(Boolean))];
  const [plans, branches, payers] = await Promise.all([
    familyPlanIds.length ? req.tenantDb.models.FamilyMembershipPlan.findAll({ where: { id: { [Op.in]: familyPlanIds } }, attributes: ['id', 'name', 'pricingOptionId'], order: [['id', 'ASC']] }) : [],
    branchIds.length ? req.tenantDb.models.Branch.findAll({ where: { id: { [Op.in]: branchIds } }, attributes: ['id', 'branchName', 'businessId'], order: [['id', 'ASC']] }) : [],
    payerIds.length ? require('../models/platform').User.findAll({ where: { id: { [Op.in]: payerIds } }, attributes: ['id', 'fullName'], order: [['id', 'ASC']] }) : [],
  ]);
  const pricingOptionIds = [...new Set(plans.map((plan) => plan.pricingOptionId).filter(Boolean))];
  const ownSubscriptionIds = [...new Set(ownRosterRows.map((row) => row.memberSubscriptionId).filter(Boolean))];
  const [pricingOptions, roster, ownSubscriptions] = await Promise.all([
    pricingOptionIds.length ? req.tenantDb.models.MembershipPricingOption.findAll({ where: { id: { [Op.in]: pricingOptionIds } }, attributes: ['id', 'membershipPlanId'], order: [['id', 'ASC']] }) : [],
    families.length ? FamilyMember.findAll({
      where: { familySubscriptionId: { [Op.in]: families.map((family) => family.id) }, state: { [Op.notIn]: ['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'] } },
      attributes: ['familySubscriptionId', [fn('COUNT', col('id')), 'memberCount']], group: ['familySubscriptionId'], order: [['familySubscriptionId', 'ASC']], raw: true,
    }) : [],
    ownSubscriptionIds.length ? req.tenantDb.models.MemberSubscription.findAll({ where: { id: { [Op.in]: ownSubscriptionIds }, userId }, attributes: ['id', 'status'], order: [['id', 'ASC']] }) : [],
  ]);
  const plansById = new Map(plans.map((plan) => [String(plan.id), plan]));
  const branchesById = new Map(branches.map((branch) => [String(branch.id), branch]));
  const payersById = new Map(payers.map((payer) => [String(payer.id), payer]));
  const optionsById = new Map(pricingOptions.map((option) => [String(option.id), option]));
  const ownRowsByFamilyId = new Map();
  for (const row of ownRosterRows) {
    if (!['ACCEPTED', 'ACTIVE'].includes(row.state)) continue;
    const key = String(row.familySubscriptionId);
    if (!ownRowsByFamilyId.has(key)) ownRowsByFamilyId.set(key, row);
  }
  const ownSubscriptionsById = new Map(ownSubscriptions.map((subscription) => [String(subscription.id), subscription]));
  const memberCountByFamilyId = new Map();
  for (const group of roster) memberCountByFamilyId.set(String(group.familySubscriptionId), Number(group.memberCount) || 0);
  return {
    families: families.map((family) => {
      const familyPlan = plansById.get(String(family.familyPlanId));
      const branch = branchesById.get(String(family.branchId));
      const pricingOption = familyPlan?.pricingOptionId ? optionsById.get(String(familyPlan.pricingOptionId)) : null;
      const role = String(family.primaryUserId) === String(userId) ? 'PAYER' : 'MEMBER';
      const isDraft = role === 'PAYER' && family.status === 'PENDING' && !family.paymentId;
      const payerName = familyPayerName(payersById.get(String(family.primaryUserId))?.fullName);
      const ownRosterRow = ownRowsByFamilyId.get(String(family.id)) || null;
      const ownSubscription = ownRosterRow?.memberSubscriptionId
        ? ownSubscriptionsById.get(String(ownRosterRow.memberSubscriptionId))
        : null;
      const qrAllowed = ownRosterRow?.state === 'ACTIVE' && family.status === 'ACTIVE' && ownSubscription?.status === 'ACTIVE';
      const qrReason = qrAllowed ? null
        : (!ownRosterRow ? 'family_member_not_found' : (ownSubscription?.status === 'FROZEN' ? 'member_frozen' : 'member_not_active'));
      const canQuote = isDraft;
      const canCancel = isDraft;
      const canRenew = role === 'PAYER' && family.status === 'ACTIVE';
      return {
        familyId: family.id, state: family.status, isDraft, familyPlanId: family.familyPlanId,
        organizationId: req.tenantDb.organizationId, branchId: family.branchId, businessId: branch?.businessId || null,
        membershipPlanId: pricingOption?.membershipPlanId || null, pricingOptionId: familyPlan?.pricingOptionId || null,
        memberCount: memberCountByFamilyId.get(String(family.id)) || 0, createdAt: family.createdAt,
        planName: familyPlan?.name || null, branchName: branch?.branchName || null, primaryName: payerName, role,
        myFamilyMemberId: ownRosterRow?.id || null,
        allowedActions: {
          quote: { allowed: canQuote, reasonCode: canQuote ? null : (role !== 'PAYER' ? 'member_not_owned' : 'family_not_pending') },
          cancel: { allowed: canCancel, reasonCode: canCancel ? null : (role !== 'PAYER' ? 'member_not_owned' : (family.paymentId ? 'payment_exists' : 'family_not_pending')) },
          renew: { allowed: canRenew, reasonCode: canRenew ? null : (role !== 'PAYER' ? 'member_not_owned' : 'family_not_active') },
          qr: { allowed: qrAllowed, reasonCode: qrReason },
        },
      };
    }),
    total: count,
    partial: false,
    hasMore: count > offset + limit,
    page,
    limit,
  };
}

async function getFamily(req, familyId) {
  const userId = idOf(req.user);
  const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
  if (!family) throw createError('Family not found.', 404, 'family_not_found');
  const ownMember = family.primaryUserId === userId ? null : await req.tenantDb.models.FamilyMember.findOne({
    where: { familySubscriptionId: family.id, userId }, order: [['id', 'ASC']],
  });
  const access = require('./family-member-access.service');
  if (family.primaryUserId !== userId && !access.memberCanViewFamily(family, ownMember)) throw createError('Family not found.', 404, 'family_not_found');
  const isPayer = family.primaryUserId === userId;
  if (family.status === 'PENDING') await expireFamilyInvitations(req.tenantDb, family);
  const [plan, rows, branch, payer, memberCount] = await Promise.all([
    req.tenantDb.models.FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId }, order: [['id', 'ASC']] }),
    isPayer ? familyMemberRows(req.tenantDb, family) : Promise.resolve([ownMember]),
    req.tenantDb.models.Branch.findByPk(family.branchId, { attributes: ['id', 'branchName', 'businessId'] }),
    require('../models/platform').User.findByPk(family.primaryUserId, { attributes: ['fullName'] }),
    req.tenantDb.models.FamilyMember.count({ where: { familySubscriptionId: family.id, state: { [require('sequelize').Op.notIn]: ['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'] } } }),
  ]);
  const primaryMember = rows.find((member) => member.slotNumber === 1);
  const payerDisplayName = familyPayerName(payer?.fullName);
  const scopedRows = rows.map((member) => isPayer
    ? ({ ...member, organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: family.branchId })
    : ({ familyMemberId: member.id, slotNumber: member.slotNumber, state: member.state,
      relationship: member.relationship,
      branchName: branch?.branchName || null,
      allowedActions: { invite: { allowed: false, reasonCode: 'member_not_owned' }, remove: { allowed: false, reasonCode: 'member_not_owned' } },
      organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: family.branchId }));
  return {
    family: {
      id: family.id, state: family.status, familyPlanId: family.familyPlanId, planName: plan?.name || null,
      pricingOptionId: plan?.pricingOptionId || null,
      ...(isPayer ? { primarySubscriptionId: primaryMember?.memberSubscriptionId || null, paymentId: family.paymentId, invoiceId: family.invoiceId } : {}),
      memberCount, primaryName: payerDisplayName,
      organizationId: req.tenantDb.organizationId, businessId: branch?.businessId || null, branchId: family.branchId,
      createdAt: family.createdAt, role: isPayer ? 'PAYER' : 'MEMBER',
      allowedActions: {
        quote: { allowed: isPayer && family.status === 'PENDING' && !family.paymentId, reasonCode: !isPayer ? 'member_not_owned' : (family.status !== 'PENDING' ? 'family_not_pending' : (family.paymentId ? 'payment_exists' : null)) },
        cancel: { allowed: isPayer && family.status === 'PENDING' && !family.paymentId, reasonCode: !isPayer ? 'member_not_owned' : (family.status !== 'PENDING' ? 'family_not_pending' : (family.paymentId ? 'payment_exists' : null)) },
        renew: { allowed: isPayer && family.status === 'ACTIVE', reasonCode: !isPayer ? 'member_not_owned' : (family.status === 'ACTIVE' ? null : 'family_not_active') },
      },
    },
    members: scopedRows,
  };
}

module.exports = { createDraft, invite, listInvitations, decide, remove, addDeskMember, expireAt, READY_STATES, listFamilies, getFamily };
