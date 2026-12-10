const crypto = require('crypto');
const { Op } = require('sequelize');
const { User, MemberContactClaim, Tenant } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const { createError } = require('../utils/response.utils');
const auditService = require('./audit.service');
const emailService = require('./email.service');

const CODE_TTL_MS = 15 * 60 * 1000;
const MAX_PER_HOUR = 10;

const hashCode = (memberUserId, code) => crypto.createHash('sha256').update(`${memberUserId}:${code}`).digest('hex');
const newCode = () => String(crypto.randomInt(100000, 1000000));
const internal = (user) => Boolean(user?.contactless || user?.loginDisabled);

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
  await claim.update({ usedAt: new Date() });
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
    for (const model of Object.values(resolvedTenantDb.models)) {
      if (!model?.rawAttributes?.userId || typeof model.update !== 'function') continue;
      await model.update({ userId: linkedUserId }, { where: { userId: member.id } }).catch(() => null);
    }
    await auditService.record({ tenantDb: resolvedTenantDb, userId: actorUserId || linkedUserId }, { action: 'members.contact_claim.account_confirmed', targetType: 'user', targetId: member.id, after: { linkedUserId } });
    return { linkedUserId, memberUserId: member.id, confirmed: true };
  }
  await member.update({ email: claim.email, contactless: false, loginDisabled: false, claimedAt: new Date(), isVerified: true, status: 'ACTIVE' });
  await auditService.record({ tenantDb: resolvedTenantDb, userId: member.id }, { action: 'members.contact_claim.confirmed', targetType: 'user', targetId: member.id, after: { contactAdded: true } });
  return { memberUserId: member.id, confirmed: true };
};

module.exports = { issue, confirm, hashCode };
