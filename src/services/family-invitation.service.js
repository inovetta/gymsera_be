const crypto = require('crypto');
const { Op, QueryTypes } = require('sequelize');
const { createError } = require('../utils/response.utils');
const planAvailability = require('./plan-availability.service');

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
const deterministicUuid = (value) => {
  const bytes = crypto.createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const idOf = (user) => user.id || user.sub;
const expireAt = (now) => new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
const READY_STATES = new Set(['ACCEPTED', 'DESK_CONSENTED']);
const RELATIONSHIPS = new Set(['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER']);
const canManageInvitations = (family) => family.status === 'ACTIVE' || (family.status === 'PENDING' && !family.paymentId);

const FAMILY_LIST_MAX_GYMS = 20;
const FAMILY_LIST_MAX_PAGE_SIZE = 100;
const FAMILY_LIST_MAX_LEGACY_WINDOW = 200;
const FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM = 200;
const FAMILY_LIST_MAX_EXPIRY_SIDE_EFFECTS = 20;
const CURSOR_VERSION = 1;
const CURSOR_TTL_MS = 15 * 60 * 1000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const invalidCursor = () => createError('The family list cursor is invalid.', 422, 'family_cursor_invalid');
const cursorSigningKey = () => {
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET is not set');
  return crypto.createHmac('sha256', jwtSecret).update('family-list-cursor:v1').digest();
};
const encodeFamilyListCursor = (row, { userId, listType, now = Date.now() }) => {
  const payload = Buffer.from(JSON.stringify({
    v: CURSOR_VERSION,
    createdAt: new Date(row.createdAt).toISOString(),
    organizationId: String(row.organizationId).toLowerCase(),
    id: String(row.id || row.familyId).toLowerCase(),
    userId: String(userId),
    listType,
    issuedAt: now,
  }), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', cursorSigningKey()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
};
const decodeFamilyListCursor = (value, { userId, listType, now = Date.now() }) => {
  if (typeof value !== 'string' || value.length < 1 || value.length > 768 || !/^[A-Za-z0-9_.-]+$/.test(value)) throw invalidCursor();
  const [payload, signature, extra] = value.split('.');
  if (!payload || !signature || extra !== undefined) throw invalidCursor();
  let suppliedSignature;
  let expectedSignature;
  try {
    suppliedSignature = Buffer.from(signature, 'base64url');
    expectedSignature = crypto.createHmac('sha256', cursorSigningKey()).update(payload).digest();
    if (suppliedSignature.length !== expectedSignature.length || !crypto.timingSafeEqual(suppliedSignature, expectedSignature)) throw invalidCursor();
  } catch (_) { throw invalidCursor(); }
  let parsed;
  try {
    const decoded = Buffer.from(payload, 'base64url');
    if (decoded.toString('base64url') !== payload) throw invalidCursor();
    parsed = JSON.parse(decoded.toString('utf8'));
  } catch (_) { throw invalidCursor(); }
  if (!parsed || Object.keys(parsed).sort().join(',') !== 'createdAt,id,issuedAt,listType,organizationId,userId,v'
    || parsed.v !== CURSOR_VERSION || !UUID_PATTERN.test(parsed.organizationId || '') || !UUID_PATTERN.test(parsed.id || '')
    || typeof parsed.createdAt !== 'string' || parsed.userId !== String(userId) || parsed.listType !== listType
    || !Number.isSafeInteger(parsed.issuedAt) || parsed.issuedAt > now || now - parsed.issuedAt > CURSOR_TTL_MS) throw invalidCursor();
  const createdAt = new Date(parsed.createdAt);
  if (!Number.isFinite(createdAt.getTime()) || createdAt.toISOString() !== parsed.createdAt) throw invalidCursor();
  return { createdAt, organizationId: parsed.organizationId.toLowerCase(), id: parsed.id.toLowerCase() };
};

const parseFamilyListOptions = (req, { page, limit, offset, cursor, windowCode, listType }) => {
  const query = req.query || {};
  const requestedPage = page === undefined ? Number(query.page || 1) : page;
  const requestedLimit = limit === undefined ? Number(query.limit || 20) : limit;
  const requestedOffset = offset === undefined ? (requestedPage - 1) * requestedLimit : offset;
  const rawCursor = cursor === undefined ? query.cursor : cursor;
  const cursorSupplied = cursor !== undefined || Object.prototype.hasOwnProperty.call(query, 'cursor');
  if (!Number.isInteger(requestedPage) || requestedPage < 1 || !Number.isInteger(requestedLimit)
    || requestedLimit < 1 || requestedLimit > FAMILY_LIST_MAX_PAGE_SIZE || !Number.isInteger(requestedOffset) || requestedOffset < 0) {
    throw createError('Family list pagination is outside the supported range.', 422, windowCode);
  }
  if (cursorSupplied) {
    if (requestedPage > 1 || requestedOffset > 0 || Object.prototype.hasOwnProperty.call(query, 'offset')) throw invalidCursor();
    return { page: 1, limit: requestedLimit, offset: 0,
      cursor: decodeFamilyListCursor(rawCursor, { userId: idOf(req.user), listType }), cursorMode: true,
      userId: idOf(req.user), listType };
  }
  if (requestedOffset + requestedLimit > FAMILY_LIST_MAX_LEGACY_WINDOW) {
    throw createError('Family list page is outside the supported range.', 422, windowCode);
  }
  return { page: requestedPage, limit: requestedLimit, offset: requestedOffset, cursor: null, cursorMode: false,
    userId: idOf(req.user), listType };
};

const compareFamilyListRows = (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  || String(a.organizationId).localeCompare(String(b.organizationId))
  || String(a.id || a.familyId).localeCompare(String(b.id || b.familyId));

const afterCursorWhere = (cursor, organizationId) => {
  if (!cursor) return null;
  const org = String(organizationId).toLowerCase();
  if (org > cursor.organizationId) return { [Op.or]: [{ createdAt: { [Op.lt]: cursor.createdAt } }, { createdAt: cursor.createdAt }] };
  if (org < cursor.organizationId) return { createdAt: { [Op.lt]: cursor.createdAt } };
  return { [Op.or]: [{ createdAt: { [Op.lt]: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { [Op.gt]: cursor.id } }] };
};

const finalizeListPage = (rows, total, options) => {
  const eligibleAfterCursor = options.cursorMode;
  const start = eligibleAfterCursor ? 0 : options.offset;
  const pageRows = rows.slice(start, start + options.limit);
  const hasMore = rows.length > start + options.limit;
  return { rows: pageRows, total, hasMore, nextCursor: hasMore && pageRows.length
    ? encodeFamilyListCursor(pageRows[pageRows.length - 1], { userId: options.userId, listType: options.listType }) : null };
};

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
  const [affectedRows] = await tenantDb.models.FamilyInvitation.update({ status: 'EXPIRED' }, {
    where: { id: invitation.id, status: 'INVITED', expiresAt: { [Op.lte]: now } }, transaction,
  });
  if (Number(affectedRows) !== 1) return false;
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

async function expireInvitationInLockOrder(tenantDb, { familyId, memberId, invitationId, recipientUserId, now }, transaction) {
  const { FamilySubscription, FamilyMember, FamilyInvitation } = tenantDb.models;
  const family = await FamilySubscription.findOne({
    where: { id: familyId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
  });
  if (!family) return null;
  const member = await FamilyMember.findOne({
    where: { id: memberId, familySubscriptionId: family.id, ...(recipientUserId ? { userId: recipientUserId } : {}) },
    order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
  });
  if (!member) return null;
  const invitation = await FamilyInvitation.findOne({
    where: { id: invitationId, familySubscriptionId: family.id, familyMemberId: member.id,
      status: 'INVITED', ...(recipientUserId ? { recipientUserId } : {}) },
    order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
  });
  if (!invitation) return null;
  return { family, member, invitation, changed: await expireInvitation(tenantDb, invitation, member, now, transaction) };
}

async function createDraft(req, { familyPlanId, branchId } = {}) {
  const { FamilyMembershipPlan, FamilySubscription, FamilyMember, Branch } = req.tenantDb.models;
  const userId = idOf(req.user);
  const organizationId = req.organizationId || req.tenantDb.organizationId;
  const plan = await FamilyMembershipPlan.findOne({ where: { id: familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan) throw createError('Family plan not found', 404, 'family_plan_not_found');
  const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const option = await planAvailability.getPricingOption(req.tenantDb.models, plan.pricingOptionId);
  const membershipPlan = await planAvailability.getPlan(req.tenantDb.models, option.membershipPlanId);
  if (!branch) throw createError('Family plan is unavailable at this branch.', 404, 'family_plan_not_found');
  await require('./membership-audience.service').assertAudience(req.tenantDb.models, membershipPlan, userId);
  const tenantLinks = require('./family-tenant-link.service');
  const familyId = require('crypto').randomUUID();
  let family;
  try {
    family = await req.tenantDb.sequelize.transaction(async (transaction) => {
      const lockedBranch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
      if (!lockedBranch) throw createError('Family plan is unavailable at this branch.', 404, 'family_plan_not_found');
      const existingDraft = await FamilySubscription.findOne({
        where: { primaryUserId: userId, branchId, status: 'PENDING', paymentId: null },
        order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
      });
      if (existingDraft) throw createError('You already have an unpaid family draft at this branch.', 409, 'family_draft_already_exists');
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
  } catch (error) {
    if (error.code !== 'family_draft_already_exists') throw error;
    const existingDraft = await FamilySubscription.findOne({
      where: { primaryUserId: userId, branchId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']],
    });
    if (existingDraft) await tenantLinks.remember({ userId, organizationId, familyId: existingDraft.id });
    throw error;
  }
  await tenantLinks.remember({ userId, organizationId, familyId });
  return { familyId: family.created.id, state: family.created.status, businessId: branch.businessId, branchId: branch.id, primaryMember: { familyMemberId: family.primary.id, slotNumber: 1, state: 'ACCEPTED' } };
}

async function invite(req, familyId, { slotNumber, email, phone, relationship } = {}) {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, FamilyInvitation, MemberSubscription } = req.tenantDb.models;
  const userId = idOf(req.user);
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = String(phone || '').trim();
  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail);
  const phoneValid = /^\+[1-9]\d{7,14}$/.test(normalizedPhone);
  if (!Number.isInteger(Number(slotNumber)) || Number(slotNumber) < 2 || emailValid === phoneValid || (!emailValid && !phoneValid) || !RELATIONSHIPS.has(relationship)) {
    throw createError('Invitation fields are invalid.', 422, 'validation_failed');
  }
  const family = await FamilySubscription.findOne({ where: { id: familyId, primaryUserId: userId }, order: [['id', 'ASC']] });
  if (!family || !canManageInvitations(family)) throw createError('Family not found.', 404, 'family_not_found');
  const plan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!plan || Number(slotNumber) > Number(plan.maxMembers || plan.capacity)) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const { User } = require('../models/platform');
  const accountMatches = emailValid ? await User.findAll({
    where: {
      [Op.and]: [User.sequelize.where(User.sequelize.fn('LOWER', User.sequelize.col('email')), normalizedEmail), {
        isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE',
      }],
    },
    attributes: ['id', 'email', 'fullName'],
    order: [['id', 'ASC']],
  }) : await User.findAll({
    where: { phone: normalizedPhone, isVerified: true, contactless: false, loginDisabled: false, status: 'ACTIVE' },
    attributes: ['id', 'email', 'fullName'], order: [['id', 'ASC']],
  });
  if (accountMatches.length > 1) throw createError('The contact matches more than one active account.', 409, 'member_identity_conflict');
  const account = accountMatches[0] || null;
  if (!account) throw createError('No active verified account matches that contact.', 404, 'verified_account_not_found');
  const existing = await MemberSubscription.findOne({
    where: { userId: account.id, branchId: family.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN'] } },
    order: [['createdAt', 'DESC'], ['id', 'ASC']],
  });
  if (existing) throw createError('This member already has an overlapping membership at this branch.', 409, 'member_subscription_exists');
  const pricingOption = await planAvailability.getPricingOption(req.tenantDb.models, plan.pricingOptionId);
  const membershipPlan = await planAvailability.getPlan(req.tenantDb.models, pricingOption.membershipPlanId);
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
      contactHash: digest(emailValid ? normalizedEmail : normalizedPhone), contactType: emailValid ? 'EMAIL' : 'MOBILE',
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
  if (emailValid) await require('./email.service').sendFamilyInvitationEmail(account.email, primaryUser?.fullName || 'A member', familyPlan?.name || 'Family plan', deepLink);
  return { invitationId: invitation.created.id, familyId: family.id, state: 'INVITED', expiresAt: invitation.created.expiresAt, businessId: branch?.businessId || null, branchId: family.branchId };
}

async function expireRecipientInvitationsForList(tenantDbs, userId, now) {
  let remaining = FAMILY_LIST_MAX_EXPIRY_SIDE_EFFECTS;
  const { User } = require('../models/platform');
  for (const tenantDb of tenantDbs) {
    if (remaining <= 0) break;
    const { FamilyInvitation, FamilySubscription, FamilyMembershipPlan } = tenantDb.models;
    const expiredRows = await FamilyInvitation.findAll({
      where: { recipientUserId: userId, status: 'INVITED', expiresAt: { [Op.lte]: now } },
      order: [['expiresAt', 'ASC'], ['id', 'ASC']], limit: remaining,
    });
    remaining -= expiredRows.length;
    for (const expiredRow of expiredRows) {
      const result = await tenantDb.sequelize.transaction((transaction) => expireInvitationInLockOrder(tenantDb, {
        familyId: expiredRow.familySubscriptionId, memberId: expiredRow.familyMemberId, invitationId: expiredRow.id, recipientUserId: userId, now,
      }, transaction));
      if (!result?.changed) continue;
      const { family: expiredFamily, member: expiredMember } = result;
      const expiredBranch = expiredFamily && await tenantDb.models.Branch.findByPk(expiredFamily.branchId, { attributes: ['businessId'] });
      await notify({ userId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: '/traveler/inbox', familyId: expiredRow.familySubscriptionId, memberId: expiredMember.id, invitationId: expiredRow.id, organizationId: tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: expiredFamily?.branchId || null });
      if (expiredFamily) {
        const [payer, plan] = await Promise.all([
          User.findByPk(expiredFamily.primaryUserId, { attributes: ['fullName'] }),
          FamilyMembershipPlan.findByPk(expiredFamily.familyPlanId, { attributes: ['name'] }),
        ]);
        const context = { businessId: expiredBranch?.businessId || null, branchId: expiredFamily.branchId };
        await emailNotice(userId, 'expired', payer?.fullName || 'A member', plan?.name || 'Family plan', expiredFamily.id, context);
        await emailNotice(expiredFamily.primaryUserId, 'expired', 'A member', plan?.name || 'Family plan', expiredFamily.id, context);
        await notify({ userId: expiredFamily.primaryUserId, event: 'family_invitation_expired', title: 'Family invitation expired', message: 'A family membership invitation expired.', deepLink: `/traveler/families/${expiredFamily.id}`, familyId: expiredFamily.id, memberId: expiredMember.id, invitationId: expiredRow.id, payerName: payer?.fullName, planName: plan?.name, organizationId: tenantDb.organizationId, businessId: expiredBranch?.businessId || null, branchId: expiredFamily.branchId });
      }
    }
  }
}

const invitationListSql = `
  FROM family_invitations fi
  INNER JOIN family_members fm ON fm.id = fi.family_member_id AND fm.family_subscription_id = fi.family_subscription_id
  INNER JOIN family_subscriptions fs ON fs.id = fi.family_subscription_id
  INNER JOIN family_membership_plans fmp ON fmp.id = fs.family_plan_id AND fmp.branch_id = fs.branch_id
  INNER JOIN branches b ON b.id = fs.branch_id
  WHERE fi.recipient_user_id = :userId AND fi.status = 'INVITED' AND fi.expires_at > :now
    AND fm.user_id = :userId AND fm.state = 'INVITED'
    AND (fs.status = 'ACTIVE' OR (fs.status = 'PENDING' AND fs.payment_id IS NULL))
`;

const invitationCursorSql = (organizationId, cursor) => {
  if (!cursor) return '';
  const org = String(organizationId).toLowerCase();
  if (org > cursor.organizationId) return ' AND (fi.created_at < :cursorCreatedAt OR fi.created_at = :cursorCreatedAt)';
  if (org < cursor.organizationId) return ' AND fi.created_at < :cursorCreatedAt';
  return ' AND (fi.created_at < :cursorCreatedAt OR (fi.created_at = :cursorCreatedAt AND fi.id > :cursorId))';
};

async function readInvitationListForTenant(tenantDb, userId, now, cursor, candidateLimit) {
  const replacements = { userId, now };
  const cursorSql = invitationCursorSql(tenantDb.organizationId, cursor);
  if (cursor) {
    replacements.cursorCreatedAt = cursor.createdAt.toISOString().slice(0, 23).replace('T', ' ');
    replacements.cursorId = cursor.id;
  }
  const [{ total = 0 } = {}] = await tenantDb.sequelize.query(
    `SELECT COUNT(*) AS total FROM (
       SELECT fi.id ${invitationListSql}
       ORDER BY fi.created_at DESC, fi.id ASC LIMIT :totalLimit
     ) AS eligible_invitations`,
    { replacements: { ...replacements, totalLimit: FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM + 1 }, type: QueryTypes.SELECT }
  );
  const rows = await tenantDb.sequelize.query(
    `SELECT fi.id, fi.family_subscription_id AS familyId, fi.created_at AS createdAt, fi.expires_at AS expiresAt,
      fs.primary_user_id AS primaryUserId, fs.family_plan_id AS familyPlanId, fs.branch_id AS branchId,
      b.branch_name AS branchName, b.business_id AS businessId, fmp.name AS planName
     ${invitationListSql}${cursorSql}
     ORDER BY fi.created_at DESC, fi.id ASC LIMIT :candidateLimit`,
    { replacements: { ...replacements, candidateLimit }, type: QueryTypes.SELECT }
  );
  return { total: Number(total) || 0, totalCapped: Number(total) > FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM, rows: rows.map((row) => ({ ...row, organizationId: tenantDb.organizationId })) };
}

async function listInvitations(req, args = {}) {
  const options = parseFamilyListOptions(req, { ...args, listType: 'invitations', windowCode: 'family_invitation_list_window_exceeded' });
  const tenantDbs = Array.isArray(req.familyTenantDbs) ? req.familyTenantDbs : [req.tenantDb];
  if (tenantDbs.length > FAMILY_LIST_MAX_GYMS) throw createError('Too many linked gyms to list family invitations safely.', 503, 'family_tenant_limit_exceeded');
  const userId = idOf(req.user);
  const now = new Date();
  await expireRecipientInvitationsForList(tenantDbs, userId, now);
  const candidateLimit = options.cursorMode ? options.limit + 1 : options.offset + options.limit + 1;
  const batches = await Promise.all(tenantDbs.map((tenantDb) => readInvitationListForTenant(tenantDb, userId, now, options.cursor, candidateLimit)));
  const candidates = batches.flatMap((batch) => batch.rows).sort(compareFamilyListRows);
  const total = batches.reduce((sum, batch) => sum + batch.total, 0);
  const totalCapped = batches.some((batch) => batch.totalCapped);
  const page = finalizeListPage(candidates, total, options);
  const payerIds = [...new Set(page.rows.map((row) => row.primaryUserId).filter(Boolean))];
  const { User } = require('../models/platform');
  const payers = payerIds.length ? await User.findAll({ where: { id: { [Op.in]: payerIds } }, attributes: ['id', 'fullName'], order: [['id', 'ASC']] }) : [];
  const payersById = new Map(payers.map((payer) => [String(payer.id), payer]));
  const invitations = page.rows.map((row) => ({
    id: row.id, familyId: row.familyId, state: 'INVITED', expiresAt: row.expiresAt, createdAt: row.createdAt,
    payerName: payersById.get(String(row.primaryUserId))?.fullName || 'Member', planName: row.planName || 'Family plan',
    branchName: row.branchName || null, organizationId: row.organizationId, businessId: row.businessId || null, branchId: row.branchId,
  }));
  return { invitations, total, totalCapped, hasMore: page.hasMore, nextCursor: page.nextCursor, partial: false, page: options.page, limit: options.limit, cursorMode: options.cursorMode };
}

async function decide(req, invitationId, decision) {
  const { FamilyInvitation, FamilyMember, FamilySubscription, FamilyMembershipPlan } = req.tenantDb.models;
  const userId = idOf(req.user);
  const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
    // Lock order is family → member → invitation in lifecycle and recipient flows.
    const invitationHint = await FamilyInvitation.findOne({
      where: { id: invitationId, recipientUserId: userId }, order: [['id', 'ASC']], transaction,
    });
    if (!invitationHint) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const family = await FamilySubscription.findOne({
      where: { id: invitationHint.familySubscriptionId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!family) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const member = await FamilyMember.findOne({
      where: { id: invitationHint.familyMemberId, familySubscriptionId: family.id, userId },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!member) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const invitation = await FamilyInvitation.findOne({
      where: { id: invitationId, recipientUserId: userId, familySubscriptionId: family.id, familyMemberId: member.id },
      order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
    });
    if (!invitation) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    if (await expireInvitation(req.tenantDb, invitation, member, new Date(), transaction)) return { expired: true, family: { id: invitation.familySubscriptionId }, member, invitation };
    if (invitation.status !== 'INVITED' || member.state !== 'INVITED') throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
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
    const invitationHint = await req.tenantDb.models.FamilyInvitation.findOne({
      where: { id: invitationId, familySubscriptionId: familyId }, order: [['id', 'ASC']], transaction,
    });
    if (!invitationHint) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, primaryUserId: userId }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    if (!family || !canManageInvitations(family)) throw createError('Family invitation not found.', 404, 'family_invitation_not_found');
    const member = await req.tenantDb.models.FamilyMember.findOne({ where: { id: invitationHint.familyMemberId, familySubscriptionId: family.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
    const invitation = member && await req.tenantDb.models.FamilyInvitation.findOne({ where: { id: invitationId, familySubscriptionId: family.id, familyMemberId: member.id }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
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
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember } = req.tenantDb.models;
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
  const option = await planAvailability.getPricingOption(req.tenantDb.models, plan.pricingOptionId);
  const membershipPlan = await planAvailability.getPlan(req.tenantDb.models, option.membershipPlanId);
  if (option.membershipType !== 'FAMILY') throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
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

async function addContactlessSibling(req, familyId, payload = {}) {
  const { FamilySubscription, FamilyMembershipPlan, FamilyMember, MembershipPricingOption, MembershipPlan } = req.tenantDb.models;
  const payerId = idOf(req.user);
  const idempotencyKey = String(req.idempotencyKey || '').trim();
  if (idempotencyKey.length < 1 || idempotencyKey.length > 128) {
    throw createError('A valid Idempotency-Key header is required.', 400, 'idempotency_key_required');
  }
  if (payload.allowedToAdd !== true) throw createError('The payer must confirm they are allowed to add this person.', 422, 'family_member_consent_required');
  const fullName = String(payload.fullName || '').trim();
  const slotNumber = Number(payload.slotNumber);
  if (!fullName || fullName.length > 100 || payload.relationship !== 'SIBLING'
    || !Number.isInteger(slotNumber) || slotNumber < 2
    || payload.email || payload.phone || payload.noContact === false) {
    throw createError('Contactless sibling fields are invalid.', 422, 'validation_failed');
  }
  const family = await FamilySubscription.findOne({ where: { id: familyId, primaryUserId: payerId }, order: [['id', 'ASC']] });
  if (!family || family.status !== 'PENDING' || family.paymentId || !canManageInvitations(family)) {
    throw createError('Unpaid family request was not found.', 404, 'family_not_found');
  }
  const familyPlan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!familyPlan || slotNumber > Number(familyPlan.maxMembers || familyPlan.capacity)) throw createError('Family capacity is reached.', 409, 'family_capacity_reached');
  const option = await MembershipPricingOption.findOne({ where: { id: familyPlan.pricingOptionId, membershipType: 'FAMILY', status: 'ACTIVE' }, order: [['id', 'ASC']] });
  const membershipPlan = option && await MembershipPlan.findOne({ where: { id: option.membershipPlanId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
  if (!membershipPlan) throw createError('Family plan is unavailable.', 404, 'family_plan_not_found');
  const genderRequired = membershipPlan.audience !== 'EVERYONE';
  const suppliedGender = String(payload.gender || '').trim().toUpperCase();
  const normalizedGender = require('./membership-audience.service').normalizeGender(suppliedGender);
  if (genderRequired && !['MALE', 'MEN', 'FEMALE', 'WOMEN'].includes(suppliedGender)) {
    throw createError('Gender is required for this family plan.', 422, 'profile_gender_required');
  }
  if (genderRequired && normalizedGender !== membershipPlan.audience) {
    throw createError('This sibling does not match the family plan audience.', 409, 'plan_audience_mismatch');
  }
  if (!genderRequired && payload.gender !== undefined) throw createError('Gender is not required for this family plan.', 422, 'validation_failed');
  // Current family plans have no age rule, so date of birth is not collected here.
  if (payload.dateOfBirth !== undefined) throw createError('Date of birth is not required for this family plan.', 422, 'validation_failed');
  const memberId = deterministicUuid(`family-contactless-sibling:v1:${req.organizationId || req.tenantDb.organizationId}:${family.id}:${slotNumber}:${payerId}:${idempotencyKey}`);
  const releasedStates = ['DECLINED', 'EXPIRED', 'REMOVED', 'REPLACED'];
  const buildResponse = (member) => ({ familyMemberId: member.id, slotNumber, relationship: 'SIBLING', state: 'NEEDS_DESK_COMPLETION' });
  try {
    const result = await req.tenantDb.sequelize.transaction(async (transaction) => {
      const lockedFamily = await FamilySubscription.findOne({
        where: { id: family.id, primaryUserId: payerId, status: 'PENDING', paymentId: null },
        order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
      });
      if (!lockedFamily) throw createError('Unpaid family request was not found.', 404, 'family_not_found');
      const lockedSlot = await FamilyMember.findOne({
        where: { familySubscriptionId: family.id, slotNumber }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE,
      });
      if (lockedSlot?.state === 'NEEDS_DESK_COMPLETION' && lockedSlot.contactlessMemberId === memberId && !lockedSlot.userId) {
        return { member: lockedSlot, alreadyApplied: true };
      }
      if (lockedSlot && !releasedStates.includes(lockedSlot.state)) throw createError('This family slot is already occupied.', 409, 'family_slot_occupied');

      // The family row and slot are locked before the cross-database account is created.
      // Tenant profile/PIN/roster writes share this transaction; a failure compensates the global account.
      await require('./user.service').createMember({
        memberId, fullName, noContact: true, gender: genderRequired ? (normalizedGender === 'WOMEN' ? 'FEMALE' : 'MALE') : undefined,
        tenantTransaction: transaction,
      }, req.tenantDb);
      const now = new Date();
      const target = lockedSlot || await FamilyMember.create({
        familySubscriptionId: family.id, branchId: family.branchId, slotNumber, relationship: 'SIBLING',
        state: 'NEEDS_DESK_COMPLETION', createdBy: payerId, updatedBy: payerId,
      }, { transaction });
      const consent = await req.tenantDb.models.FamilyMemberConsent.create({
        familySubscriptionId: family.id, familyMemberId: target.id, contactlessMemberId: memberId,
        confirmedByUserId: payerId, method: 'TRAVELLER_PAYER', scope: 'FAMILY_MEMBERSHIP',
        consentTextVersionHash: digest('TRAVELLER_FAMILY_SIBLING_CONSENT:V1'),
        confirmationNote: 'Payer confirms they are allowed to add this sibling.', confirmedAt: now, createdByUserId: payerId,
      }, { transaction });
      await target.update({ userId: null, contactlessMemberId: memberId, relationship: 'SIBLING', state: 'NEEDS_DESK_COMPLETION', updatedBy: payerId }, { transaction });
      await req.tenantDb.models.FamilyRosterEvent.create({
        familySubscriptionId: family.id, familyMemberId: target.id, actorUserId: payerId,
        action: 'PAYER_CONTACTLESS_SIBLING_REQUESTED', consentId: consent.id, occurredAt: now,
      }, { transaction });
      return { member: target, alreadyApplied: false };
    });
    return buildResponse(result.member);
  } catch (error) {
    const committedSlot = await FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber, contactlessMemberId: memberId, state: 'NEEDS_DESK_COMPLETION' }, order: [['id', 'ASC']] }).catch(() => null);
    if (committedSlot) return buildResponse(committedSlot);
    await cleanupContactlessSibling(req.tenantDb, memberId);
    throw error;
  }
}

const cleanupContactlessSibling = async (tenantDb, memberId) => {
  const { User } = require('../models/platform');
  const account = await User.findByPk(memberId, { attributes: ['id', 'role', 'status', 'contactless', 'loginDisabled'] });
  if (!account || account.role !== 'MEMBER' || account.status !== 'ACTIVE' || !account.contactless || !account.loginDisabled) return;
  await tenantDb.models.MemberProfile.destroy({ where: { userId: memberId } });
  await require('./devices/device-identity.service').retire(tenantDb, memberId);
  await User.destroy({ where: { id: memberId, role: 'MEMBER', contactless: true, loginDisabled: true } });
};

async function expireFamilyInvitations(tenantDb, family, now = new Date()) {
  const invitations = await tenantDb.models.FamilyInvitation.findAll({ where: { familySubscriptionId: family.id, status: 'INVITED', expiresAt: { [Op.lte]: now } }, order: [['id', 'ASC']] });
  for (const invitation of invitations) {
    await tenantDb.sequelize.transaction((transaction) => expireInvitationInLockOrder(tenantDb, {
      familyId: family.id, memberId: invitation.familyMemberId, invitationId: invitation.id, now,
    }, transaction));
  }
}

async function expireFamilyInvitationsForList(tenantDb, families, limit, now = new Date()) {
  if (limit <= 0) return 0;
  const familyIds = families.filter((family) => family.status === 'PENDING').map((family) => family.id || family.familyId);
  if (!familyIds.length) return 0;
  const invitations = await tenantDb.models.FamilyInvitation.findAll({
    where: { familySubscriptionId: { [Op.in]: familyIds }, status: 'INVITED', expiresAt: { [Op.lte]: now } },
    order: [['expiresAt', 'ASC'], ['id', 'ASC']], limit,
  });
  for (const invitation of invitations) {
    await tenantDb.sequelize.transaction((transaction) => expireInvitationInLockOrder(tenantDb, {
      familyId: invitation.familySubscriptionId, memberId: invitation.familyMemberId, invitationId: invitation.id, now,
    }, transaction));
  }
  return invitations.length;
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

const familyPayerName = (fullName) => {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1].slice(0, 1)}.` : parts[0];
};

async function listFamiliesForTenant(req, { candidateLimit, cursor }) {
  const userId = idOf(req.user);
  const { Op: SequelizeOp, fn, col } = require('sequelize');
  const { FamilyMember, FamilySubscription } = req.tenantDb.models;
  const ownRosterRows = await FamilyMember.findAll({
    where: { userId, state: { [SequelizeOp.in]: ['ACCEPTED', 'ACTIVE'] } },
    attributes: ['id', 'familySubscriptionId', 'state', 'memberSubscriptionId'],
    order: [['familySubscriptionId', 'ASC'], ['slotNumber', 'ASC'], ['id', 'ASC']],
    limit: FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM + 1,
  });
  if (ownRosterRows.length > FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM) {
    throw createError('Family list membership window is too large to answer safely.', 422, 'family_list_membership_window_exceeded');
  }
  const visibleMemberFamilyIds = [...new Set(ownRosterRows.map((row) => row.familySubscriptionId))];
  const visibleWhere = [{ primaryUserId: userId }];
  if (visibleMemberFamilyIds.length) visibleWhere.push({ id: { [SequelizeOp.in]: visibleMemberFamilyIds } });
  const familyWhere = { [SequelizeOp.or]: visibleWhere };
  const after = afterCursorWhere(cursor, req.tenantDb.organizationId);
  if (after) familyWhere[SequelizeOp.and] = after;
  const families = await FamilySubscription.findAll({
    where: familyWhere,
    order: [['createdAt', 'DESC'], ['id', 'ASC']], limit: candidateLimit, offset: 0, distinct: true,
  });
  const countProbe = await FamilySubscription.findAll({
    where: { [SequelizeOp.or]: visibleWhere }, attributes: ['id'],
    order: [['createdAt', 'DESC'], ['id', 'ASC']], limit: FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM + 1,
  });

  const familyPlanIds = [...new Set(families.map((family) => family.familyPlanId).filter(Boolean))];
  const branchIds = [...new Set(families.map((family) => family.branchId).filter(Boolean))];
  const payerIds = [...new Set(families.map((family) => family.primaryUserId).filter(Boolean))];
  const [plans, branches, payers] = await Promise.all([
    familyPlanIds.length ? req.tenantDb.models.FamilyMembershipPlan.findAll({ where: { id: { [SequelizeOp.in]: familyPlanIds } }, attributes: ['id', 'name', 'pricingOptionId'], order: [['id', 'ASC']] }) : [],
    branchIds.length ? req.tenantDb.models.Branch.findAll({ where: { id: { [SequelizeOp.in]: branchIds } }, attributes: ['id', 'branchName', 'businessId'], order: [['id', 'ASC']] }) : [],
    payerIds.length ? require('../models/platform').User.findAll({ where: { id: { [SequelizeOp.in]: payerIds } }, attributes: ['id', 'fullName'], order: [['id', 'ASC']] }) : [],
  ]);
  const pricingOptionIds = [...new Set(plans.map((plan) => plan.pricingOptionId).filter(Boolean))];
  const ownSubscriptionIds = [...new Set(ownRosterRows.map((row) => row.memberSubscriptionId).filter(Boolean))];
  const [pricingOptions, roster, ownSubscriptions] = await Promise.all([
    pricingOptionIds.length ? req.tenantDb.models.MembershipPricingOption.findAll({ where: { id: { [SequelizeOp.in]: pricingOptionIds } }, attributes: ['id', 'membershipPlanId'], order: [['id', 'ASC']] }) : [],
    families.length ? FamilyMember.findAll({
      where: { familySubscriptionId: { [SequelizeOp.in]: families.map((family) => family.id) }, state: { [SequelizeOp.notIn]: ['REMOVED', 'REPLACED', 'DECLINED', 'EXPIRED'] } },
      attributes: ['familySubscriptionId', [fn('COUNT', col('id')), 'memberCount']], group: ['familySubscriptionId'], order: [['familySubscriptionId', 'ASC']], raw: true,
    }) : [],
    ownSubscriptionIds.length ? req.tenantDb.models.MemberSubscription.findAll({ where: { id: { [SequelizeOp.in]: ownSubscriptionIds }, userId }, attributes: ['id', 'status'], order: [['id', 'ASC']] }) : [],
  ]);
  const plansById = new Map(plans.map((plan) => [String(plan.id), plan]));
  const branchesById = new Map(branches.map((branch) => [String(branch.id), branch]));
  const payersById = new Map(payers.map((payer) => [String(payer.id), payer]));
  const optionsById = new Map(pricingOptions.map((option) => [String(option.id), option]));
  const ownRowsByFamilyId = new Map();
  for (const row of ownRosterRows) {
    const key = String(row.familySubscriptionId);
    if (!ownRowsByFamilyId.has(key)) ownRowsByFamilyId.set(key, row);
  }
  const ownSubscriptionsById = new Map(ownSubscriptions.map((subscription) => [String(subscription.id), subscription]));
  const memberCountByFamilyId = new Map(roster.map((group) => [String(group.familySubscriptionId), Number(group.memberCount) || 0]));
  const result = families.map((family) => {
    const familyPlan = plansById.get(String(family.familyPlanId));
    const branch = branchesById.get(String(family.branchId));
    const pricingOption = familyPlan?.pricingOptionId ? optionsById.get(String(familyPlan.pricingOptionId)) : null;
    const role = String(family.primaryUserId) === String(userId) ? 'PAYER' : 'MEMBER';
    const isDraft = role === 'PAYER' && family.status === 'PENDING' && !family.paymentId;
    const payerName = familyPayerName(payersById.get(String(family.primaryUserId))?.fullName);
    const ownRosterRow = ownRowsByFamilyId.get(String(family.id)) || null;
    const ownSubscription = ownRosterRow?.memberSubscriptionId ? ownSubscriptionsById.get(String(ownRosterRow.memberSubscriptionId)) : null;
    const qrAllowed = ownRosterRow?.state === 'ACTIVE' && family.status === 'ACTIVE' && ownSubscription?.status === 'ACTIVE';
    const qrReason = qrAllowed ? null : (!ownRosterRow ? 'family_member_not_found' : (ownSubscription?.status === 'FROZEN' ? 'member_frozen' : 'member_not_active'));
    const canQuote = isDraft;
    const canCancel = isDraft;
    const canRenew = role === 'PAYER' && family.status === 'ACTIVE';
    return {
      familyId: family.id, id: family.id, state: family.status, isDraft, familyPlanId: family.familyPlanId,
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
  });
  return { families: result, total: countProbe.length, totalCapped: countProbe.length > FAMILY_LIST_MAX_ROSTER_ROWS_PER_GYM };
}

async function listFamilies(req, args = {}) {
  const options = parseFamilyListOptions(req, { ...args, listType: 'families', windowCode: 'family_list_window_exceeded' });
  const userId = idOf(req.user);
  const tenantDbs = Array.isArray(req.familyTenantDbs) ? req.familyTenantDbs : [req.tenantDb];
  if (tenantDbs.length > FAMILY_LIST_MAX_GYMS) throw createError('Too many linked gyms to list families safely.', 503, 'family_tenant_limit_exceeded');
  const candidateLimit = options.cursorMode ? options.limit + 1 : options.offset + options.limit + 1;
  const batches = await Promise.all(tenantDbs.map((tenantDb) => listFamiliesForTenant({ ...req, tenantDb }, { candidateLimit, cursor: options.cursor })));
  const candidates = batches.flatMap((batch) => batch.families).sort(compareFamilyListRows);
  const total = batches.reduce((count, batch) => count + batch.total, 0);
  const totalCapped = batches.some((batch) => batch.totalCapped);
  const page = finalizeListPage(candidates, total, options);
  await require('./family-tenant-link.service').rememberMany(page.rows.map((family) => ({
    userId, organizationId: family.organizationId, familyId: family.id,
  })));
  let remainingExpirySideEffects = FAMILY_LIST_MAX_EXPIRY_SIDE_EFFECTS;
  const now = new Date();
  for (const tenantDb of tenantDbs) {
    if (remainingExpirySideEffects <= 0) break;
    const families = page.rows.filter((family) => family.organizationId === tenantDb.organizationId);
    if (!families.length) continue;
    remainingExpirySideEffects -= await expireFamilyInvitationsForList(tenantDb, families, remainingExpirySideEffects, now);
  }
  return { families: page.rows, total, totalCapped, partial: false, hasMore: page.hasMore, nextCursor: page.nextCursor, page: options.page, limit: options.limit, cursorMode: options.cursorMode };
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

module.exports = {
  createDraft, invite, listInvitations, decide, remove, addDeskMember, addContactlessSibling, expireAt, READY_STATES, listFamilies, getFamily,
  __test: { encodeFamilyListCursor, decodeFamilyListCursor, expireInvitation },
};
