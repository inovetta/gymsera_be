const crypto = require('crypto');
const { Op } = require('sequelize');
const { User, MemberContactClaim, Tenant, UserGymMembership } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { createError } = require('../utils/response.utils');
const auditService = require('./audit.service');
const emailService = require('./email.service');

const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_PER_HOUR = 10;

const hashCode = (memberUserId, code) => crypto.createHash('sha256').update(`${memberUserId}:${code}`).digest('hex');
const newCode = () => String(crypto.randomInt(100000, 1000000));
const internal = (user) => Boolean(user?.contactless || user?.loginDisabled);

const MEMBER_ID_COLUMNS = Object.freeze([
  Object.freeze(['member_device_identity', 'member_id']),
  Object.freeze(['member_biometrics', 'member_id']),
  Object.freeze(['member_biometric_photos', 'member_id']),
  Object.freeze(['member_biometric_consents', 'member_id']),
  Object.freeze(['device_member_sync', 'member_id']),
  Object.freeze(['device_access_events', 'member_id']),
  Object.freeze(['device_commands', 'member_id']),
  Object.freeze(['device_push_requests', 'member_id']),
  Object.freeze(['device_capture_photos', 'member_id']),
  Object.freeze(['device_import_users', 'member_id']),
  Object.freeze(['device_unlinked_users', 'linked_member_id']),
]);
const MEMBER_USER_MODELS = Object.freeze([
  'MemberProfile', 'MemberSubscription', 'AttendanceLog', 'Payment', 'Invoice', 'RefundRequest',
]);

const moveTenantMemberRows = async (tenantDb, fromUserId, toUserId) => tenantDb.sequelize.transaction(async (transaction) => {
  for (const modelName of MEMBER_USER_MODELS) {
    const model = tenantDb.models[modelName];
    if (!model?.rawAttributes?.userId || typeof model.update !== 'function') continue;
    await model.update({ userId: toUserId }, { where: { userId: fromUserId }, transaction });
  }

  for (const [table, column] of MEMBER_ID_COLUMNS) {
    const [columns] = await tenantDb.sequelize.query(
      'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
      { replacements: [table, column], transaction },
    );
    if (!columns.length) continue;
    if (table === 'member_device_identity') {
      const [existing] = await tenantDb.sequelize.query(
        'SELECT 1 FROM `member_device_identity` WHERE `member_id` = ? LIMIT 1',
        { replacements: [toUserId], transaction },
      );
      if (existing.length) throw createError('The account already has a device identity at this gym.', 409, 'contact_claim_identity_conflict');
    }
    await tenantDb.sequelize.query(
      `UPDATE \`${table}\` SET \`${column}\` = ? WHERE \`${column}\` = ?`,
      { replacements: [toUserId, fromUserId], transaction },
    );
  }
});

const getStaffClaimState = async (memberUserId, organizationId) => {
  if (!memberUserId || !organizationId) return null;
  const claim = await MemberContactClaim.findOne({
    where: {
      organizationId,
      [Op.or]: [{ memberUserId }, { targetUserId: memberUserId }],
    },
    order: [['createdAt', 'DESC']],
  });
  if (!claim) return null;
  const state = claim.usedAt ? 'USED'
    : claim.attempts >= claim.maxAttempts ? 'LOCKED'
      : new Date(claim.expiresAt).getTime() <= Date.now() ? 'EXPIRED' : 'PENDING';
  return { state, expiresAt: claim.expiresAt };
};

const issue = async ({ tenantDb, organizationId, memberUserId, email, delivery = 'EMAIL', actorId }) => {
  const user = await User.findByPk(memberUserId);
  if (!user || !internal(user)) throw createError('Contactless member not found', 404, 'member_not_found');
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) throw createError('A real email address is required', 422, 'email_required');
  const recent = await MemberContactClaim.count({ where: { email: normalizedEmail, createdAt: { [Op.gt]: new Date(Date.now() - 60 * 60 * 1000) } } });
  if (recent >= MAX_PER_HOUR) throw createError('Too many claim codes requested. Please try again later.', 429, 'claim_rate_limited');
  const existing = await User.findOne({ where: { email: normalizedEmail } });
  let targetUserId = null;
  let claimDelivery = delivery === 'PRINTED' ? 'PRINTED' : 'EMAIL';
  if (existing && existing.id !== user.id) {
    const sameGym = await tenantDb.models.MemberSubscription.findOne({ where: { userId: existing.id }, attributes: ['id'] });
    if (sameGym) {
      await auditService.record({ tenantDb, userId: actorId }, { action: 'members.contact_claim.conflict_same_gym', targetType: 'user', targetId: memberUserId, after: { email: '[redacted]' } });
      throw createError('That account is already a member of this gym. Use the explicit merge flow.', 409, 'contact_claim_same_gym');
    }
    targetUserId = existing.id;
    claimDelivery = 'ACCOUNT_CONFIRMATION';
  }
  const code = newCode();
  const claim = await MemberContactClaim.create({
    memberUserId, organizationId, targetUserId, email: normalizedEmail,
    codeHash: hashCode(memberUserId, code), delivery: claimDelivery,
    expiresAt: new Date(Date.now() + CODE_TTL_MS), createdBy: actorId || null,
  });
  await auditService.record({ tenantDb, userId: actorId }, { action: 'members.contact_claim.issued', targetType: 'member_contact_claim', targetId: claim.id, after: { delivery: claimDelivery } });
  if (claimDelivery !== 'PRINTED') {
    await emailService.sendMail({ to: normalizedEmail, subject: 'Your GymsEra member access code', text: `Your one-time GymsEra code is ${code}. It expires in 15 minutes.` }).catch(() => null);
  }
  // The code is returned only for the desk's immediate print operation; it is
  // never persisted, logged, or available from a later read endpoint.
  return { claimId: claim.id, delivery: claimDelivery, expiresAt: claim.expiresAt, ...(claimDelivery === 'PRINTED' ? { claimCode: code } : {}) };
};

const confirm = async ({ tenantDb, code, email, actorUserId = null }) => {
  const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
  const claims = await MemberContactClaim.findAll({ where: { ...(normalizedEmail ? { email: normalizedEmail } : {}), usedAt: null, expiresAt: { [Op.gt]: new Date() } }, order: [['createdAt', 'DESC']], limit: 20 });
  let claim = null;
  for (const candidate of claims) {
    if (candidate.attempts >= candidate.maxAttempts) continue;
    if (hashCode(candidate.memberUserId, String(code || '')) === candidate.codeHash) { claim = candidate; break; }
  }
  if (!claim) {
    for (const candidate of claims) if (candidate.attempts < candidate.maxAttempts) await candidate.increment('attempts');
    throw createError('Invalid or expired claim code', 400, 'claim_code_invalid');
  }
  const member = await User.findByPk(claim.memberUserId);
  if (!member || !internal(member)) throw createError('Claim is no longer valid', 400, 'claim_code_invalid');
  const actor = actorUserId ? await User.findByPk(actorUserId) : null;
  if (actorUserId && (!actor || actor.contactless || actor.loginDisabled || actor.email !== claim.email)) {
    throw createError('Invalid or expired claim code', 400, 'claim_code_invalid');
  }
  if (actorUserId && claim.targetUserId && claim.targetUserId !== actorUserId) {
    throw createError('Invalid or expired claim code', 400, 'claim_code_invalid');
  }
  let resolvedTenantDb = tenantDb;
  if (!resolvedTenantDb) {
    const tenant = await Tenant.findOne({ where: { id: claim.organizationId, status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
    if (tenant?.connectionStringEncrypted) resolvedTenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  }
  if (claim.targetUserId || (actorUserId && actorUserId !== member.id)) {
    // The target account holder has confirmed ownership. Move only this
    // tenant's rows; the platform account and other tenants are untouched.
    if (!resolvedTenantDb) throw createError('Tenant context is required to link this member', 400, 'tenant_required');
    const linkedUserId = claim.targetUserId || actorUserId;
    const existingMembership = await resolvedTenantDb.models.MemberSubscription.findOne({
      where: { userId: linkedUserId }, attributes: ['id'],
    });
    if (existingMembership) {
      await auditService.record({ tenantDb: resolvedTenantDb, userId: actorUserId || linkedUserId }, {
        action: 'members.contact_claim.conflict_same_gym', targetType: 'user', targetId: member.id,
        after: { email: '[redacted]' },
      });
      throw createError('That account is already a member of this gym. Use the explicit merge flow.', 409, 'contact_claim_same_gym');
    }
    await moveTenantMemberRows(resolvedTenantDb, member.id, linkedUserId);
    await UserGymMembership.update({ userId: linkedUserId }, {
      where: { userId: member.id, organizationId: claim.organizationId },
    });
    await claim.update({ usedAt: new Date(), targetUserId: linkedUserId });
    await auditService.record({ tenantDb: resolvedTenantDb, userId: actorUserId || linkedUserId }, { action: 'members.contact_claim.account_confirmed', targetType: 'user', targetId: member.id, after: { linkedUserId } });
    return { linkedUserId, memberUserId: member.id, confirmed: true };
  }
  await claim.update({ usedAt: new Date() });
  await member.update({ email: claim.email, contactless: false, loginDisabled: false, claimedAt: new Date(), isVerified: true, status: 'ACTIVE' });
  await auditService.record({ tenantDb: resolvedTenantDb, userId: member.id }, { action: 'members.contact_claim.confirmed', targetType: 'user', targetId: member.id, after: { contactAdded: true } });
  return { memberUserId: member.id, confirmed: true };
};

module.exports = { issue, confirm, hashCode, getStaffClaimState };
