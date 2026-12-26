const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const planAvailability = require('./plan-availability.service');

const COUNTED = ['PENDING', 'RESERVED', 'CONFIRMED'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const fail = (code, status, message) => { throw createError(message, status, code); };
const requireUuid = (value) => {
  if (!UUID_RE.test(String(value || ''))) fail('validation_failed', 400, 'Referral fields are invalid.');
};
const cleanText = (value, max = 500) => (value == null ? null : String(value).trim().slice(0, max));
const normalizeContact = (contact) => {
  const email = String(contact?.email || '').trim().toLowerCase();
  const phone = String(contact?.phone || '').replace(/[\s().-]/g, '');
  if (Boolean(email) === Boolean(phone)) fail('validation_failed', 400, 'Provide exactly one email or phone contact.');
  if (phone) fail('validation_failed', 400, 'Phone referrals are unavailable until phone ownership can be verified.');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('validation_failed', 400, 'Referral fields are invalid.');
  if (phone && !/^\+[1-9]\d{7,14}$/.test(phone)) fail('validation_failed', 400, 'Referral fields are invalid.');
  return { type: email ? 'EMAIL' : 'PHONE', value: email || phone };
};
const contactHash = (value) => {
  const keyHex = process.env.TENANT_CONN_ENCRYPTION_KEY;
  const key = /^[0-9a-f]{64}$/i.test(keyHex || '') ? Buffer.from(keyHex, 'hex') : Buffer.from(keyHex || '', 'utf8');
  if (!key.length) fail('referral_unavailable', 503, 'Referral invitations are temporarily unavailable.');
  return crypto.createHmac('sha256', key).update(value).digest('hex');
};
const nowBusinessDate = (timezone) => require('./ledger.service').computeBusinessDate(new Date(), timezone || 'Asia/Karachi');
const currentYearRange = (businessDate) => [`${businessDate.slice(0, 4)}-01-01`, `${businessDate.slice(0, 4)}-12-31`];
const addDateDays = (date, days) => {
  const [year, month, day] = String(date).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
};
const localDateTimeToUtc = (date, time, timezone) => {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute, second] = time.split(':').map(Number);
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  let candidate = desired;
  for (let i = 0; i < 3; i += 1) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(candidate));
    const p = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const actual = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
    candidate -= actual - desired;
  }
  return new Date(candidate);
};
const effectiveDiscount = (partner, programme) => ({
  type: partner.discountOverrideType || programme.defaultDiscountType,
  value: partner.discountOverrideValue == null ? Number(programme.defaultDiscountValue) : Number(partner.discountOverrideValue),
  maxDiscountAmount: partner.discountOverrideMaxAmount == null
    ? (programme.maxDiscountAmount == null ? null : Number(programme.maxDiscountAmount))
    : Number(partner.discountOverrideMaxAmount),
});
const assertDiscount = (rule, { allowZero = false } = {}) => {
  if (!rule || !['PERCENT', 'FIXED_AMOUNT'].includes(rule.type) || !Number.isFinite(Number(rule.value)) || Number(rule.value) < (allowZero ? 0 : Number.EPSILON)
    || (rule.type === 'PERCENT' && Number(rule.value) > 100)
    || (rule.maxDiscountAmount != null && (!Number.isFinite(Number(rule.maxDiscountAmount)) || Number(rule.maxDiscountAmount) < 0))) {
    fail('validation_failed', 400, 'Referral discount fields are invalid.');
  }
};

const businessForBranch = async (models, branchId, transaction = null) => {
  if (!branchId) {
    const business = await models.Gym.findOne({ attributes: ['id'], order: [['id', 'ASC']], transaction });
    if (!business) fail('not_found', 404, 'Not found.');
    return { businessId: business.id, branch: null };
  }
  requireUuid(branchId);
  const branch = await models.Branch.findByPk(branchId, { attributes: ['id', 'businessId', 'timezone', 'currency', 'status'], transaction });
  if (!branch || branch.status !== 'ACTIVE') fail('not_found', 404, 'Not found.');
  return { businessId: branch.businessId, branch };
};

const getProgramme = async (models, { branchId = null, transaction = null } = {}) => {
  const { businessId } = await businessForBranch(models, branchId, transaction);
  const exact = branchId
    ? await models.ReferralProgramme.findOne({ where: { businessId, branchId }, transaction })
    : null;
  const broad = exact || await models.ReferralProgramme.findOne({ where: { businessId, branchId: null }, transaction });
  return { programme: broad, effectiveSource: !broad ? null : (exact ? 'BRANCH' : 'BUSINESS'), businessId };
};

const event = (models, values, transaction) => models.ReferralEvent.create({ id: crypto.randomUUID(), ...values }, { transaction });
const notify = async ({ userId, role, type, title, message, deepLink, metadataJson }) => {
  if (!userId) return;
  try {
    await require('./notifications.service').createNotification({ userId, role, type, title, message, deepLink, metadataJson });
  } catch (err) {
    console.warn(`[ReferralNotification] ${type} dispatch failed:`, err.message);
  }
};
const notifyPartnerJoined = async (models, partnerId, invitationId) => {
  const partner = await models.ReferralPartner.findByPk(partnerId, { attributes: ['id', 'userId'] });
  await notify({ userId: partner?.userId, role: 'host', type: 'referral_invitation_joined', title: 'Your referral joined', message: 'A friend has started the referral membership process.', deepLink: `/host/referrals/partners/${partnerId}`, metadataJson: { partnerId, invitationId } });
};
const notifyNearLimit = async (tenantDb, partnerId, timezone) => {
  const { models, sequelize } = tenantDb;
  const year = nowBusinessDate(timezone).slice(0, 4);
  const shouldNotify = [];
  await sequelize.transaction(async (transaction) => {
    const partner = await models.ReferralPartner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner) return;
    const counts = await countPartnerSlots(models, partner, { timezone, transaction });
    const candidates = [
      { type: 'TOTAL', limit: counts.totalLimit, used: counts.totalUsed, eventType: 'LIMIT_NEAR_TOTAL' },
      { type: 'YEARLY', limit: counts.yearlyLimit, used: counts.yearlyUsed, eventType: `LIMIT_NEAR_YEAR_${year}` },
    ];
    for (const candidate of candidates) {
      if (candidate.limit == null || candidate.used / candidate.limit < 0.8) continue;
      const prior = await models.ReferralEvent.findOne({ where: { partnerId, eventType: candidate.eventType }, attributes: ['id'], transaction });
      if (prior) continue;
      await event(models, { businessId: partner.businessId, branchId: partner.branchId, partnerId, eventType: candidate.eventType, metadata: { limit: candidate.limit, used: candidate.used, year } }, transaction);
      shouldNotify.push({ partnerId, userId: partner.userId, type: candidate.type });
    }
  });
  for (const item of shouldNotify) await notify({ userId: item.userId, role: 'host', type: 'referral_limit_nearly_reached', title: 'Referral limit nearly reached', message: `Your ${item.type.toLowerCase()} referral limit is at least 80% used.`, deepLink: `/host/referrals/partners/${partnerId}`, metadataJson: { partnerId, limitType: item.type, year } });
};

const countPartnerSlots = async (models, partner, { timezone = 'Asia/Karachi', transaction = null } = {}) => {
  const businessDate = nowBusinessDate(timezone);
  const [from, to] = currentYearRange(businessDate);
  const rows = await models.ReferralInvitation.findAll({
    where: { partnerId: partner.id, status: { [Op.in]: COUNTED } },
    attributes: ['id', 'status', 'slotDate'],
    transaction,
    ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
  });
  const yearlyUsed = rows.filter((row) => String(row.slotDate) >= from && String(row.slotDate) <= to).length;
  const { programme } = await getProgramme(models, { branchId: partner.branchId, transaction });
  const totalLimit = partner.totalLimit == null ? (programme?.totalLimit ?? null) : Number(partner.totalLimit);
  const yearlyLimit = partner.yearlyLimit == null ? (programme?.yearlyLimit ?? null) : Number(partner.yearlyLimit);
  return {
    totalLimit, yearlyLimit, totalUsed: rows.length, yearlyUsed,
    totalRemaining: totalLimit == null ? null : Math.max(0, totalLimit - rows.length),
    yearlyRemaining: yearlyLimit == null ? null : Math.max(0, yearlyLimit - yearlyUsed),
  };
};

const assertSlotAvailable = async (models, partner, options) => {
  const counts = await countPartnerSlots(models, partner, options);
  if ((counts.totalLimit != null && counts.totalUsed >= counts.totalLimit)
    || (counts.yearlyLimit != null && counts.yearlyUsed >= counts.yearlyLimit)) {
    fail('referral_limit_reached', 409, 'This referral partner has reached the referral limit.');
  }
  return counts;
};

const programmeDto = (programme) => programme && ({
  id: programme.id, businessId: programme.businessId, branchId: programme.branchId,
  enabled: Boolean(programme.enabled),
  defaultDiscount: { type: programme.defaultDiscountType, value: Number(programme.defaultDiscountValue), maxDiscountAmount: programme.maxDiscountAmount == null ? null : Number(programme.maxDiscountAmount) },
  totalLimit: programme.totalLimit == null ? null : Number(programme.totalLimit),
  yearlyLimit: programme.yearlyLimit == null ? null : Number(programme.yearlyLimit),
  invitationValidityDays: Number(programme.invitationValidityDays),
  eligiblePricingOptionIds: programme.eligiblePricingOptionIds || [],
});
const partnerDto = (partner) => ({
  id: partner.id, businessId: partner.businessId, branchId: partner.branchId, userId: partner.userId, memberId: partner.memberId,
  status: partner.status,
  discountOverride: partner.discountOverrideType ? { type: partner.discountOverrideType, value: Number(partner.discountOverrideValue), maxDiscountAmount: partner.discountOverrideMaxAmount == null ? null : Number(partner.discountOverrideMaxAmount) } : null,
  totalLimit: partner.totalLimit == null ? null : Number(partner.totalLimit), yearlyLimit: partner.yearlyLimit == null ? null : Number(partner.yearlyLimit),
  validUntil: partner.validUntil, notes: partner.notes, createdAt: partner.createdAt,
});

const readProgramme = async (models, opts) => {
  const result = await getProgramme(models, opts);
  return { programme: programmeDto(result.programme), effectiveSource: result.effectiveSource };
};

const saveProgramme = async (tenantDb, actorId, data) => {
  const { models, sequelize } = tenantDb;
  const { businessId, branch } = await businessForBranch(models, data.branchId || null);
  const discount = data.defaultDiscount;
  assertDiscount(discount);
  for (const key of ['totalLimit', 'yearlyLimit']) {
    const value = data[key];
    if (value != null && (!Number.isInteger(Number(value)) || Number(value) < 1)) fail('validation_failed', 400, 'Referral limit fields are invalid.');
  }
  const validity = data.invitationValidityDays == null ? 14 : Number(data.invitationValidityDays);
  if (!Number.isInteger(validity) || validity < 1 || validity > 90) fail('validation_failed', 400, 'Invitation validity must be from 1 to 90 days.');
  const optionIds = Array.isArray(data.eligiblePricingOptionIds) ? [...new Set(data.eligiblePricingOptionIds.map(String))] : [];
  optionIds.forEach(requireUuid);
  if (optionIds.length) {
    const options = await models.MembershipPricingOption.findAll({ where: { id: { [Op.in]: optionIds }, membershipType: 'INDIVIDUAL', status: 'ACTIVE' }, attributes: ['id'] });
    if (options.length !== optionIds.length) fail('referral_option_ineligible', 409, 'Only active individual pricing options can be selected.');
  }
  const scopeKey = `${businessId}|${branch?.id || 'BUSINESS'}`;
  return sequelize.transaction(async (transaction) => {
    const prior = await models.ReferralProgramme.findOne({ where: { scopeKey }, transaction, lock: transaction.LOCK.UPDATE });
    const values = { enabled: Boolean(data.enabled), defaultDiscountType: discount.type, defaultDiscountValue: discount.value,
      maxDiscountAmount: discount.maxDiscountAmount ?? null, totalLimit: data.totalLimit ?? null, yearlyLimit: data.yearlyLimit ?? null,
      invitationValidityDays: validity, eligiblePricingOptionIds: optionIds.length ? optionIds : null, updatedBy: actorId };
    const row = prior || models.ReferralProgramme.build({ id: crypto.randomUUID(), businessId, branchId: branch?.id || null, scopeKey, createdBy: actorId });
    if (prior) {
      const partners = await models.ReferralPartner.findAll({ where: { businessId, ...(branch ? { branchId: branch.id } : {}) }, transaction, lock: transaction.LOCK.UPDATE });
      for (const partner of partners) {
        const count = await countPartnerSlots(models, partner, { timezone: branch?.timezone, transaction });
        if ((data.totalLimit != null && count.totalUsed > Number(data.totalLimit)) || (data.yearlyLimit != null && count.yearlyUsed > Number(data.yearlyLimit))) {
          fail('referral_limit_below_usage', 409, 'A referral limit cannot be lower than existing usage.');
        }
      }
    }
    await row.update(values, { transaction });
    await event(models, { businessId, branchId: branch?.id || null, eventType: 'PROGRAMME_UPDATED', actorId, metadata: { enabled: Boolean(data.enabled) } }, transaction);
    return { programme: programmeDto(row), effectiveSource: branch ? 'BRANCH' : 'BUSINESS' };
  });
};

const validatePartnerLimits = (data) => {
  for (const key of ['totalLimit', 'yearlyLimit']) {
    if (data[key] != null && (!Number.isInteger(Number(data[key])) || Number(data[key]) < 1)) fail('validation_failed', 400, 'Referral limit fields are invalid.');
  }
  if (data.validUntil != null && !/^\d{4}-\d{2}-\d{2}$/.test(String(data.validUntil))) fail('validation_failed', 400, 'Referral partner dates are invalid.');
};

const createPartner = async (tenantDb, actorId, data) => {
  const { models, sequelize } = tenantDb;
  const hasMember = Boolean(data.memberId); const hasUser = Boolean(data.userId);
  if (hasMember === hasUser) fail('validation_failed', 400, 'Provide exactly one memberId or userId.');
  const { businessId, branch } = await businessForBranch(models, data.branchId || null);
  if (hasMember) {
    requireUuid(data.memberId);
    const membership = await models.MemberSubscription.findOne({ where: { userId: data.memberId, ...(branch ? { branchId: branch.id } : {}) }, attributes: ['userId'] });
    if (!membership) fail('not_found', 404, 'Not found.');
  } else {
    requireUuid(data.userId);
    const { User } = require('../models/platform');
    const user = await User.findOne({ where: { id: data.userId, isVerified: true, status: 'ACTIVE' }, attributes: ['id'] });
    if (!user) fail('not_found', 404, 'Not found.');
  }
  validatePartnerLimits(data);
  if (data.discountOverride) assertDiscount(data.discountOverride);
  const partner = await sequelize.transaction(async (transaction) => {
    const existing = await models.ReferralPartner.findOne({ where: { businessId, ...(hasUser ? { userId: data.userId } : { memberId: data.memberId }), status: { [Op.ne]: 'ENDED' } }, transaction, lock: transaction.LOCK.UPDATE });
    if (existing) fail('validation_failed', 409, 'This member is already a referral partner.');
    const row = await models.ReferralPartner.create({ id: crypto.randomUUID(), businessId, branchId: branch?.id || null,
      userId: data.userId || data.memberId, memberId: data.memberId || null, status: 'ACTIVE',
      discountOverrideType: data.discountOverride?.type || null, discountOverrideValue: data.discountOverride?.value ?? null,
      discountOverrideMaxAmount: data.discountOverride?.maxDiscountAmount ?? null, totalLimit: data.totalLimit ?? null,
      yearlyLimit: data.yearlyLimit ?? null, validUntil: data.validUntil || null, notes: cleanText(data.notes, 2000), createdBy: actorId }, { transaction });
    await event(models, { businessId, branchId: branch?.id || null, partnerId: row.id, eventType: 'PARTNER_ADDED', actorId }, transaction);
    return row;
  });
  await notify({ userId: partner.userId, role: 'traveler', type: 'referral_partner_added', title: 'You are a referral partner', message: 'You can now invite friends to your gym.', deepLink: `/host/referrals/partners/${partner.id}`, metadataJson: { partnerId: partner.id, businessId: partner.businessId, branchId: partner.branchId } });
  return { partner: partnerDto(partner), counts: await countPartnerSlots(models, partner, { timezone: branch?.timezone }) };
};

const listPartners = async (models, { businessId, branchId = null, branchIds = null, status = null, cursor = null, limit = 50 } = {}) => {
  const branchWhere = branchId ? { [Op.or]: [{ branchId }, { branchId: null }] } : branchIds === null ? {} : { [Op.or]: [{ branchId: null }, { branchId: { [Op.in]: branchIds } }] };
  const pageLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const where = { ...(businessId ? { businessId } : {}), ...branchWhere, ...(status ? { status } : {}), ...(cursor ? { id: { [Op.lt]: cursor } } : {}) };
  const partners = await models.ReferralPartner.findAll({ where, order: [['id', 'DESC']], limit: pageLimit });
  const rows = await Promise.all(partners.map(async (partner) => ({ partner: partnerDto(partner), counts: await countPartnerSlots(models, partner) })));
  return { rows, nextCursor: partners.length === pageLimit ? partners[partners.length - 1].id : null };
};

const getPartner = async (models, partnerId, { businessId = null, branchId = null, cursor = null, limit = 50 } = {}) => {
  requireUuid(partnerId);
  const where = { id: partnerId, ...(businessId ? { businessId } : {}), ...(branchId ? { [Op.or]: [{ branchId }, { branchId: null }] } : {}) };
  const partner = await models.ReferralPartner.findOne({ where });
  if (!partner) fail('not_found', 404, 'Not found.');
  const counts = await countPartnerSlots(models, partner);
  const invitations = await models.ReferralInvitation.findAll({ where: { partnerId, ...(cursor ? { id: { [Op.lt]: cursor } } : {}) },
    attributes: ['id', 'status', 'createdAt', 'expiresAt', 'reservedAt', 'confirmedAt', 'releasedAt'], order: [['id', 'DESC']], limit: Math.min(Math.max(Number(limit) || 50, 1), 100) });
  const pageLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
  return { partner: partnerDto(partner), counts, invitations, nextCursor: invitations.length === pageLimit ? invitations[invitations.length - 1].id : null };
};

const updatePartner = async (tenantDb, actorId, partnerId, data) => {
  requireUuid(partnerId); validatePartnerLimits(data);
  const { models, sequelize } = tenantDb;
  const result = await sequelize.transaction(async (transaction) => {
    const partner = await models.ReferralPartner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner) fail('not_found', 404, 'Not found.');
    const counts = await countPartnerSlots(models, partner, { transaction });
    if ((data.totalLimit != null && Number(data.totalLimit) < counts.totalUsed) || (data.yearlyLimit != null && Number(data.yearlyLimit) < counts.yearlyUsed)) fail('referral_limit_below_usage', 409, 'A referral limit cannot be lower than existing usage.');
    if (data.discountOverride !== undefined) {
      if (data.discountOverride === null) { partner.discountOverrideType = null; partner.discountOverrideValue = null; partner.discountOverrideMaxAmount = null; }
      else { assertDiscount(data.discountOverride); partner.discountOverrideType = data.discountOverride.type; partner.discountOverrideValue = data.discountOverride.value; partner.discountOverrideMaxAmount = data.discountOverride.maxDiscountAmount ?? null; }
    }
    for (const key of ['totalLimit', 'yearlyLimit', 'validUntil', 'notes']) if (data[key] !== undefined) partner[key] = key === 'notes' ? cleanText(data[key], 2000) : data[key];
    await partner.save({ transaction });
    await event(models, { businessId: partner.businessId, branchId: partner.branchId, partnerId: partner.id, eventType: 'PARTNER_UPDATED', actorId, metadata: { fields: Object.keys(data) } }, transaction);
    return partner;
  });
  return { partner: partnerDto(result), counts: await countPartnerSlots(models, result) };
};

const changePartnerStatus = async (tenantDb, actorId, partnerId, status, reason) => {
  requireUuid(partnerId);
  const normalizedReason = String(reason || '').trim();
  if (normalizedReason.length < 10 || normalizedReason.length > 500) fail('validation_failed', 400, 'A reason of 10 to 500 characters is required.');
  if (!['SUSPENDED', 'ENDED'].includes(status)) fail('validation_failed', 400, 'Referral partner status is invalid.');
  const { models, sequelize } = tenantDb;
  let didChange = false;
  const result = await sequelize.transaction(async (transaction) => {
    const partner = await models.ReferralPartner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner) fail('not_found', 404, 'Not found.');
    if (partner.status === status) return { partner: partnerDto(partner), counts: await countPartnerSlots(models, partner, { transaction }), cancelledPendingCount: 0, releasedReservedCount: 0 };
    const at = new Date();
    const pending = await models.ReferralInvitation.findAll({ where: { partnerId, status: 'PENDING' }, transaction, lock: transaction.LOCK.UPDATE });
    const reserved = await models.ReferralInvitation.findAll({ where: { partnerId, status: 'RESERVED' }, transaction, lock: transaction.LOCK.UPDATE });
    for (const invitation of pending) {
      invitation.status = 'CANCELLED'; invitation.releasedAt = at; await invitation.save({ transaction });
      await event(models, { businessId: partner.businessId, branchId: invitation.branchId, partnerId, invitationId: invitation.id, eventType: 'INVITATION_CANCELLED', actorId, reason: normalizedReason }, transaction);
    }
    for (const invitation of reserved) {
      invitation.status = 'RELEASED'; invitation.releasedAt = at; await invitation.save({ transaction });
      await event(models, { businessId: partner.businessId, branchId: invitation.branchId, partnerId, invitationId: invitation.id, eventType: 'INVITATION_RELEASED', actorId, reason: normalizedReason }, transaction);
    }
    const cancelledPendingCount = pending.length;
    const releasedReservedCount = reserved.length;
    partner.status = status; await partner.save({ transaction });
    didChange = true;
    await event(models, { businessId: partner.businessId, branchId: partner.branchId, partnerId, eventType: status === 'SUSPENDED' ? 'PARTNER_SUSPENDED' : 'PARTNER_ENDED', actorId, reason: normalizedReason }, transaction);
    return { partner: partnerDto(partner), counts: await countPartnerSlots(models, partner, { transaction }), cancelledPendingCount, releasedReservedCount };
  });
  if (didChange && result.partner.status === 'SUSPENDED') await notify({ userId: result.partner.userId, role: 'traveler', type: 'referral_partner_suspended', title: 'Referral partner status updated', message: 'Your referral partner access has been suspended.', deepLink: `/host/referrals/partners/${result.partner.id}`, metadataJson: { partnerId: result.partner.id, businessId: result.partner.businessId, branchId: result.partner.branchId } });
  return result;
};

const findUser = async (userId) => {
  const { User } = require('../models/platform');
  return User.findByPk(userId, { attributes: ['id', 'fullName', 'email', 'phone', 'isVerified', 'status'] });
};
const getPartnerForUser = async (tenantDb, userId) => {
  const partner = await tenantDb.models.ReferralPartner.findOne({ where: { userId, status: 'ACTIVE' } });
  if (!partner) return {
    partner: null,
    counts: { totalLimit: null, yearlyLimit: null, totalUsed: 0, yearlyUsed: 0, totalRemaining: null, yearlyRemaining: null },
    invitations: [],
  };
  const counts = await countPartnerSlots(tenantDb.models, partner);
  const rows = await tenantDb.models.ReferralInvitation.findAll({ where: { partnerId: partner.id }, attributes: ['id', 'status', 'createdAt', 'expiresAt'], order: [['createdAt', 'DESC']], limit: 100 });
  return { partner: { id: partner.id, status: partner.status }, counts, invitations: rows.map((row) => ({ id: row.id,
    status: row.status === 'PENDING' ? 'invited' : ['RESERVED', 'CONFIRMED'].includes(row.status) ? 'joined' : 'expired', createdAt: row.createdAt, expiresAt: row.expiresAt })) };
};

const assertProgrammeAllowsPartner = async (models, partner, branchId, transaction) => {
  if (partner.status !== 'ACTIVE') fail('referral_partner_inactive', 409, 'This referral partner is not active.');
  const { programme, businessId } = await getProgramme(models, { branchId: branchId || partner.branchId || null, transaction });
  if (!programme || !programme.enabled || programme.businessId !== partner.businessId || businessId !== partner.businessId) fail('referral_programme_disabled', 409, 'Referral offers are not enabled for this branch.');
  if (partner.branchId && partner.branchId !== branchId) fail('not_found', 404, 'Not found.');
  if (partner.validUntil && String(partner.validUntil) < nowBusinessDate((await businessForBranch(models, branchId || partner.branchId, transaction)).branch?.timezone)) fail('referral_partner_inactive', 409, 'This referral partner is not active.');
  return programme;
};

const createInvitation = async (tenantDb, actorId, data, { selfService = false } = {}) => {
  const { models, sequelize } = tenantDb;
  const contact = normalizeContact(data.contact);
  const hash = contactHash(contact.value);
  let result;
  try {
    result = await sequelize.transaction(async (transaction) => {
    const partner = selfService
      ? await models.ReferralPartner.findOne({ where: { userId: actorId }, transaction, lock: transaction.LOCK.UPDATE })
      : await models.ReferralPartner.findByPk(data.partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner) fail('not_found', 404, 'Not found.');
    const branchId = data.branchId || partner.branchId || null;
    const programme = await assertProgrammeAllowsPartner(models, partner, branchId, transaction);
    const { branch } = await businessForBranch(models, branchId, transaction);
    const businessDate = nowBusinessDate(branch?.timezone);
    if (partner.userId) {
      const owner = await findUser(partner.userId);
      const ownerContacts = [owner?.email && normalizeContact({ email: owner.email }).value].filter(Boolean);
      if (ownerContacts.includes(contact.value)) fail('referral_member_ineligible', 409, 'This referral is not available.');
    }
    const duplicate = await models.ReferralInvitation.findOne({ where: { businessId: partner.businessId, invitedContactHash: hash, status: { [Op.in]: ['PENDING', 'RESERVED', 'CONFIRMED'] } }, attributes: ['id'], transaction });
    if (duplicate) fail('referral_invitation_unavailable', 409, 'This referral invitation is unavailable.');
    const slots = await assertSlotAvailable(models, partner, { timezone: branch?.timezone, transaction });
    if (programme.eligiblePricingOptionIds?.length) {
      const active = await models.MembershipPricingOption.count({ where: { id: { [Op.in]: programme.eligiblePricingOptionIds }, membershipType: 'INDIVIDUAL', status: 'ACTIVE' }, transaction });
      if (!active) fail('referral_option_ineligible', 409, 'There are no eligible individual plans.');
    }
    const invitation = await models.ReferralInvitation.create({ id: crypto.randomUUID(), businessId: partner.businessId, branchId,
      partnerId: partner.id, invitedContactType: contact.type, invitedContactHash: hash, invitedUserId: null,
      source: 'INVITATION', status: 'PENDING', createdAt: new Date(), expiresAt: localDateTimeToUtc(addDateDays(businessDate, Number(programme.invitationValidityDays)), '23:59:59', branch?.timezone || 'Asia/Karachi'),
      slotDate: businessDate, createdBy: selfService ? actorId : actorId,
      pricingRuleSnapshot: { ...effectiveDiscount(partner, programme) } }, { transaction });
    await event(models, { businessId: partner.businessId, branchId, partnerId: partner.id, invitationId: invitation.id, eventType: 'INVITATION_CREATED', actorId }, transaction);
    return { invitation: { id: invitation.id, status: invitation.status, createdAt: invitation.createdAt, expiresAt: invitation.expiresAt }, counts: { ...slots, totalUsed: slots.totalUsed + 1, totalRemaining: slots.totalLimit == null ? null : Math.max(0, slots.totalRemaining - 1) } };
  });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError') fail('referral_invitation_unavailable', 409, 'This referral invitation is unavailable.');
    throw err;
  }
  const { User } = require('../models/platform');
  const recipient = contact.type === 'EMAIL' ? await User.findOne({ where: { email: contact.value, isVerified: true, status: 'ACTIVE' }, attributes: ['id'] }) : null;
  await require('./email.service').sendReferralInvitationEmail(contact.value, result.invitation.id);
  const storedInvitation = await models.ReferralInvitation.findByPk(result.invitation.id, { attributes: ['businessId', 'branchId'] });
  await notify({ userId: recipient?.id, role: 'traveler', type: 'referral_invitation_received', title: 'You have a gym referral invitation', message: 'A gym member invited you to join their gym.', deepLink: `/referrals/${result.invitation.id}`, metadataJson: { invitationId: result.invitation.id, businessId: storedInvitation?.businessId, branchId: storedInvitation?.branchId, expiresAt: result.invitation.expiresAt } });
  const partner = selfService
    ? await models.ReferralPartner.findOne({ where: { userId: actorId }, attributes: ['id', 'branchId'] })
    : await models.ReferralPartner.findByPk(data.partnerId, { attributes: ['id', 'branchId'] });
  const { branch: notificationBranch } = await businessForBranch(models, storedInvitation?.branchId || partner?.branchId || null);
  if (partner) await notifyNearLimit(tenantDb, partner.id, notificationBranch?.timezone || 'Asia/Karachi');
  return result;
};

const cancelInvitation = async (tenantDb, actorId, invitationId, reason = null) => {
  const { models, sequelize } = tenantDb;
  return sequelize.transaction(async (transaction) => {
    const invitation = await models.ReferralInvitation.findByPk(invitationId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!invitation) fail('not_found', 404, 'Not found.');
    if (invitation.status !== 'PENDING') fail('referral_invitation_unavailable', 409, 'This invitation cannot be cancelled.');
    invitation.status = 'CANCELLED'; invitation.releasedAt = new Date(); await invitation.save({ transaction });
    await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId, eventType: 'INVITATION_CANCELLED', actorId, reason: cleanText(reason) }, transaction);
    const partner = await models.ReferralPartner.findByPk(invitation.partnerId, { transaction });
    const { branch } = await businessForBranch(models, invitation.branchId, transaction);
    return { id: invitation.id, status: invitation.status, counts: await countPartnerSlots(models, partner, { timezone: branch?.timezone, transaction }) };
  });
};

const resolveInvitationForUser = async (models, user, invitationId, transaction = null) => {
  if (!user?.isVerified || user.status !== 'ACTIVE') return null;
  const invitations = await models.ReferralInvitation.findAll({ where: { status: 'PENDING', expiresAt: { [Op.gt]: new Date() }, ...(invitationId ? { id: invitationId } : {}) }, order: [['createdAt', 'DESC']], limit: invitationId ? 1 : 100, transaction });
  const email = user.email ? normalizeContact({ email: user.email }) : null;
  const emailHash = email ? contactHash(email.value) : null;
  // Phone invitations remain disabled until the platform has a verified-phone source.
  return invitations.find((invitation) => invitation.invitedContactType === 'EMAIL' && invitation.invitedContactHash === emailHash) || null;
};

const getOffer = async (tenantDb, userId, query) => {
  const { models } = tenantDb;
  const business = await models.Gym.findByPk(query.businessId, { attributes: ['id'] });
  const branch = await models.Branch.findOne({ where: { id: query.branchId, businessId: query.businessId, status: 'ACTIVE' } });
  const option = await models.MembershipPricingOption.findOne({ where: { id: query.pricingOptionId, status: 'ACTIVE', membershipType: 'INDIVIDUAL' } });
  const plan = option && await models.MembershipPlan.findByPk(option.membershipPlanId);
  if (plan) {
    try { planAvailability.assertPlanAvailable(plan); } catch { return { eligible: false, messageCode: 'referral_unavailable' }; }
  }
  if (option) {
    try { planAvailability.assertPricingOptionAvailable(option); } catch { return { eligible: false, messageCode: 'referral_unavailable' }; }
  }
  if (!business || !branch || !option || !plan) return { eligible: false, messageCode: 'referral_unavailable' };
  const user = await findUser(userId);
  const invitation = await resolveInvitationForUser(models, user, query.referralInvitationId);
  if (!invitation || invitation.businessId !== business.id || (invitation.branchId && invitation.branchId !== branch.id)) return { eligible: false, messageCode: 'referral_unavailable' };
  const partner = await models.ReferralPartner.findOne({ where: { id: invitation.partnerId, status: 'ACTIVE' } });
  if (!partner || partner.userId === userId) return { eligible: false, messageCode: 'referral_unavailable' };
  const programme = (await getProgramme(models, { branchId: branch.id })).programme;
  if (!programme?.enabled || (programme.eligiblePricingOptionIds?.length && !programme.eligiblePricingOptionIds.includes(option.id))) return { eligible: false, messageCode: 'referral_unavailable' };
  if (partner.validUntil && String(partner.validUntil) < nowBusinessDate(branch.timezone)) return { eligible: false, messageCode: 'referral_unavailable' };
  const businessBranches = await models.Branch.findAll({ where: { businessId: business.id }, attributes: ['id'] });
  const count = await models.MemberSubscription.count({ where: { userId, branchId: { [Op.in]: businessBranches.map((row) => row.id) } } });
  if (count || await models.ReferralInvitation.count({ where: { invitedUserId: userId, businessId: business.id, status: 'CONFIRMED' } })) return { eligible: false, messageCode: 'referral_unavailable' };
  const limits = await countPartnerSlots(models, partner, { timezone: branch.timezone });
  if ((limits.totalLimit != null && limits.totalUsed >= limits.totalLimit) || (limits.yearlyLimit != null && limits.yearlyUsed >= limits.yearlyLimit)) return { eligible: false, messageCode: 'referral_unavailable' };
  const partnerOwner = partner.userId ? await findUser(partner.userId) : null;
  const nameParts = String(partnerOwner?.fullName || 'Referral partner').trim().split(/\s+/);
  const display = nameParts.length > 1 ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0]}.` : nameParts[0];
  return { eligible: true, invitationId: invitation.id, partnerDisplayName: display, discountPreview: { ...effectiveDiscount(partner, programme) } };
};

const candidateForQuote = async (tenantDb, userId, invitationId, { businessId, branchId, pricingOptionId, membershipType, transaction = null } = {}) => {
  const unavailable = () => fail('referral_invitation_unavailable', 409, 'This referral invitation is unavailable.');
  const { models } = tenantDb;
  if (!invitationId) return null;
  if (membershipType !== 'INDIVIDUAL') fail('referral_option_ineligible', 409, 'This pricing option is not eligible for referral.');
  const { User } = require('../models/platform');
  const user = await User.findByPk(userId, { attributes: ['id', 'email', 'isVerified', 'status'] });
  if (!user?.isVerified || user.status !== 'ACTIVE' || !user.email) unavailable();
  const invitation = await models.ReferralInvitation.findByPk(invitationId, { transaction });
  const emailHash = contactHash(normalizeContact({ email: user.email }).value);
  if (!invitation || invitation.status !== 'PENDING' || new Date(invitation.expiresAt) <= new Date()
    || invitation.invitedContactType !== 'EMAIL' || invitation.invitedContactHash !== emailHash
    || invitation.businessId !== businessId || (invitation.branchId && invitation.branchId !== branchId)) unavailable();
  const branch = await models.Branch.findOne({ where: { id: branchId, businessId, status: 'ACTIVE' }, transaction });
  const option = await models.MembershipPricingOption.findOne({ where: { id: pricingOptionId, membershipType: 'INDIVIDUAL', status: 'ACTIVE' }, transaction });
  const plan = option && await planAvailability.getPlan(models, option.membershipPlanId, { transaction });
  if (!branch || !option || !plan) fail('referral_option_ineligible', 409, 'This pricing option is not eligible for referral.');
  const partner = await models.ReferralPartner.findByPk(invitation.partnerId, { transaction });
  if (!partner || partner.userId === userId || partner.status !== 'ACTIVE'
    || (partner.validUntil && String(partner.validUntil) < nowBusinessDate(branch.timezone))) fail('referral_partner_inactive', 409, 'This referral partner is not active.');
  const { programme } = await getProgramme(models, { branchId, transaction });
  if (!programme?.enabled) fail('referral_programme_disabled', 409, 'Referrals are not enabled for this branch.');
  if (programme.eligiblePricingOptionIds?.length && !programme.eligiblePricingOptionIds.includes(option.id)) fail('referral_option_ineligible', 409, 'This pricing option is not eligible for referral.');
  const branches = await models.Branch.findAll({ where: { businessId }, attributes: ['id'], transaction });
  const priorMembership = await models.MemberSubscription.findOne({ where: { userId, branchId: { [Op.in]: branches.map((row) => row.id) } }, attributes: ['id'], transaction });
  const confirmed = await models.ReferralInvitation.findOne({ where: { invitedUserId: userId, businessId, status: 'CONFIRMED' }, attributes: ['id'], transaction });
  if (priorMembership || confirmed) fail('referral_member_ineligible', 409, 'This referral is unavailable.');
  const partnerOwner = partner.userId ? await User.findByPk(partner.userId, { attributes: ['id', 'fullName'] }) : null;
  const nameParts = String(partnerOwner?.fullName || 'Referral partner').trim().split(/\s+/);
  const display = nameParts.length > 1 ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0]}.` : nameParts[0];
  const rule = invitation.pricingRuleSnapshot || effectiveDiscount(partner, programme);
  const candidate = {
    eligibilityKind: 'REFERRAL', kind: rule.type === 'PERCENT' ? 'PERCENT' : 'FIXED', value: rule.value,
    maxDiscountMinor: rule.maxDiscountAmount == null ? null : require('../utils/money.utils').toMinorUnits(rule.maxDiscountAmount),
    description: `Referral discount (referred by ${display})`,
    metadata: { eligibilityKind: 'REFERRAL', partnerId: partner.id, invitationId: invitation.id, ruleSnapshot: rule },
  };
  return { candidate, invitation, partner, programme, partnerDisplayName: display };
};

const createDeskQuoteUse = async (tenantDb, actorId, partnerId, reason, { businessId, branchId, pricingOptionId, membershipType, memberId = null } = {}) => {
  const { models, sequelize } = tenantDb;
  const normalizedReason = String(reason || '').trim();
  if (normalizedReason.length < 10 || normalizedReason.length > 500) fail('referral_reason_required', 422, 'A referral reason of 10 to 500 characters is required.');
  if (membershipType !== 'INDIVIDUAL') fail('referral_option_ineligible', 409, 'This pricing option is not eligible for referral.');
  return sequelize.transaction(async (transaction) => {
    const partner = await models.ReferralPartner.findByPk(partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!partner || partner.businessId !== businessId || (partner.branchId && partner.branchId !== branchId)) fail('not_found', 404, 'Not found.');
    const programme = await assertProgrammeAllowsPartner(models, partner, branchId, transaction);
    const option = await models.MembershipPricingOption.findOne({ where: { id: pricingOptionId, membershipType: 'INDIVIDUAL', status: 'ACTIVE' }, transaction });
    const plan = option && await planAvailability.getPlan(models, option.membershipPlanId, { transaction });
    if (!option || !plan || (programme.eligiblePricingOptionIds?.length && !programme.eligiblePricingOptionIds.includes(option.id))) fail('referral_option_ineligible', 409, 'This pricing option is not eligible for referral.');
    if (memberId) {
      const branches = await models.Branch.findAll({ where: { businessId }, attributes: ['id'], transaction });
      const history = await models.MemberSubscription.findOne({ where: { userId: memberId, branchId: { [Op.in]: branches.map((row) => row.id) } }, attributes: ['id'], transaction });
      if (history || await models.ReferralInvitation.findOne({ where: { invitedUserId: memberId, businessId, status: 'CONFIRMED' }, attributes: ['id'], transaction })) fail('referral_member_ineligible', 409, 'This member is not eligible for a referral.');
    }
    const { branch } = await businessForBranch(models, branchId, transaction);
    const slots = await assertSlotAvailable(models, partner, { timezone: branch?.timezone, transaction });
    const rule = effectiveDiscount(partner, programme);
    const invitationId = crypto.randomUUID();
    const invitation = await models.ReferralInvitation.create({ id: invitationId, businessId, branchId, partnerId: partner.id,
      invitedContactType: null, invitedContactHash: null, invitedUserId: memberId, source: 'DESK', status: 'PENDING',
      createdAt: new Date(), expiresAt: new Date(Date.now() + 10 * 60 * 1000), slotDate: nowBusinessDate(branch?.timezone),
      createdBy: actorId, pricingRuleSnapshot: rule, reason: normalizedReason }, { transaction });
    await event(models, { businessId, branchId, partnerId: partner.id, invitationId, eventType: 'DESK_REFERRAL_ATTACHED', actorId, reason: normalizedReason, metadata: { quoteId: null } }, transaction);
    const nameParts = String((await findUser(partner.userId))?.fullName || 'Referral partner').trim().split(/\s+/);
    const display = nameParts.length > 1 ? `${nameParts[0]} ${nameParts[nameParts.length - 1][0]}.` : nameParts[0];
    const candidate = { eligibilityKind: 'REFERRAL', kind: rule.type === 'PERCENT' ? 'PERCENT' : 'FIXED', value: rule.value,
      maxDiscountMinor: rule.maxDiscountAmount == null ? null : require('../utils/money.utils').toMinorUnits(rule.maxDiscountAmount),
      description: `Referral discount (referred by ${display})`, metadata: { eligibilityKind: 'REFERRAL', partnerId: partner.id, invitationId, ruleSnapshot: rule } };
    return { candidate, invitation, partner, programme, partnerDisplayName: display, source: 'DESK', reason: normalizedReason, slots };
  });
};

const report = async (tenantDb, query = {}, branchIds = null) => {
  const { models } = tenantDb;
  const partnerWhere = {
    ...(query.partnerId ? { id: query.partnerId } : {}),
    ...(query.branchId ? { [Op.or]: [{ branchId: query.branchId }, { branchId: null }] }
      : Array.isArray(branchIds) ? { [Op.or]: [{ branchId: null }, { branchId: { [Op.in]: branchIds } }] } : {}),
  };
  const partners = await models.ReferralPartner.findAll({ where: partnerWhere });
  const partnerIds = partners.map((partner) => partner.id);
  if (!partnerIds.length) return { rows: [], totals: { invitationCount: 0, discountTotal: 0, referredRevenue: 0, currency: null } };
  const invitationWhere = { partnerId: { [Op.in]: partnerIds }, ...(query.status ? { status: query.status } : {}),
    ...(query.from || query.to ? { slotDate: { ...(query.from ? { [Op.gte]: query.from } : {}), ...(query.to ? { [Op.lte]: query.to } : {}) } } : {}) };
  const invitations = await models.ReferralInvitation.findAll({ where: invitationWhere,
    attributes: ['id', 'partnerId', 'status', 'paymentId', 'pricingRuleSnapshot', 'createdAt'] });
  const paymentIds = invitations.filter((row) => row.status === 'CONFIRMED' && row.paymentId).map((row) => row.paymentId);
  const payments = paymentIds.length ? await models.Payment.findAll({ where: { id: { [Op.in]: paymentIds }, status: 'COMPLETED' }, attributes: ['id', 'amount', 'currency'] }) : [];
  const snapshots = paymentIds.length ? await models.MembershipPricingSnapshot.findAll({ where: { paymentId: { [Op.in]: paymentIds } }, attributes: ['paymentId', 'lines'] }) : [];
  const paymentById = new Map(payments.map((payment) => [payment.id, payment]));
  const snapshotByPayment = new Map(snapshots.map((snapshot) => [snapshot.paymentId, snapshot]));
  const ownerIds = partners.map((partner) => partner.userId).filter(Boolean);
  const names = new Map();
  if (ownerIds.length) {
    const { User } = require('../models/platform');
    const users = await User.findAll({ where: { id: { [Op.in]: ownerIds } }, attributes: ['id', 'fullName'] });
    for (const user of users) names.set(user.id, user.fullName);
  }
  const partnerById = new Map(partners.map((partner) => [partner.id, partner]));
  const grouped = new Map();
  for (const partner of partners) grouped.set(partner.id, { partnerId: partner.id, partnerName: names.get(partner.userId) || 'Referral partner', status: partner.status,
    invitedCount: 0, reservedCount: 0, confirmedCount: 0, expiredCount: 0, releasedCount: 0, discountMinor: 0, referredRevenueMinor: 0, currency: null });
  for (const invitation of invitations) {
    const partner = partnerById.get(invitation.partnerId);
    const row = grouped.get(partner.id);
    if (invitation.status === 'PENDING') row.invitedCount += 1;
    if (invitation.status === 'RESERVED') row.reservedCount += 1;
    if (invitation.status === 'CONFIRMED') row.confirmedCount += 1;
    if (invitation.status === 'EXPIRED') row.expiredCount += 1;
    if (['CANCELLED', 'RELEASED'].includes(invitation.status)) row.releasedCount += 1;
    const payment = paymentById.get(invitation.paymentId);
    const snapshot = snapshotByPayment.get(invitation.paymentId);
    if (payment && snapshot) {
      const lines = Array.isArray(snapshot.lines) ? snapshot.lines : JSON.parse(snapshot.lines || '[]');
      const referralLine = lines.find((line) => line.type === 'DISCOUNT' && (line.metadata?.eligibilityKind === 'REFERRAL' || /^Referral discount/.test(line.description || '')));
      if (referralLine) row.discountMinor += Math.abs(require('../utils/money.utils').toMinorUnits(referralLine.amount));
      row.referredRevenueMinor += require('../utils/money.utils').toMinorUnits(payment.amount);
      row.currency = payment.currency;
    }
  }
  const money = require('../utils/money.utils');
  const rows = [...grouped.values()].map((row) => ({ partnerId: row.partnerId, partnerName: row.partnerName, status: row.status,
    invitedCount: row.invitedCount, reservedCount: row.reservedCount, confirmedCount: row.confirmedCount, expiredCount: row.expiredCount, releasedCount: row.releasedCount,
    discountTotal: money.toMajorUnitsNumber(row.discountMinor), referredRevenue: money.toMajorUnitsNumber(row.referredRevenueMinor), currency: row.currency }));
  const totals = rows.reduce((sum, row) => ({ invitationCount: sum.invitationCount + row.invitedCount + row.reservedCount + row.confirmedCount + row.expiredCount + row.releasedCount,
    discountTotal: sum.discountTotal + row.discountTotal, referredRevenue: sum.referredRevenue + row.referredRevenue,
    currency: sum.currency || row.currency }), { invitationCount: 0, discountTotal: 0, referredRevenue: 0, currency: null });
  return { rows, totals };
};

const transitionForPayment = async (tenantDb, payment, { action, actorId = null, transaction: suppliedTransaction = null } = {}) => {
  const { models, sequelize } = tenantDb;
  if (!models?.ReferralInvitation || !models?.ReferralPartner) return null;
  const run = async (transaction) => {
    const invitation = await models.ReferralInvitation.findOne({ where: { subscriptionId: payment.referenceEntityId, status: action === 'REFUND' ? 'CONFIRMED' : 'RESERVED' }, transaction, lock: transaction.LOCK.UPDATE });
    if (!invitation) return null;
    const partner = await models.ReferralPartner.findByPk(invitation.partnerId, { transaction, lock: transaction.LOCK.UPDATE });
    const branch = await models.Branch.findByPk(invitation.branchId, { transaction, attributes: ['id', 'timezone'] });
    if (action === 'CHECK' || action === 'CONFIRM') {
      const { programme } = await getProgramme(models, { branchId: invitation.branchId, transaction });
      if (!partner || partner.status !== 'ACTIVE' || !programme?.enabled || new Date(invitation.expiresAt) <= new Date()
        || (partner.validUntil && String(partner.validUntil) < nowBusinessDate(branch?.timezone))) {
        if (action === 'CHECK') fail('stale_quote', 409, 'The referral is no longer eligible for payment verification.');
        invitation.status = 'RELEASED'; invitation.releasedAt = new Date(); await invitation.save({ transaction });
        await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: 'INVITATION_RELEASED', actorId, reason: 'Eligibility ended before payment verification.' }, transaction);
        return null;
      }
      if (action === 'CHECK') return invitation;
      invitation.status = 'CONFIRMED'; invitation.confirmedAt = new Date(); invitation.paymentId = payment.id;
      await invitation.save({ transaction });
      await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: 'INVITATION_CONFIRMED', actorId, metadata: { paymentId: payment.id } }, transaction);
    } else {
      invitation.status = 'RELEASED'; invitation.releasedAt = new Date(); await invitation.save({ transaction });
      await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: 'INVITATION_RELEASED', actorId, reason: action }, transaction);
    }
    return invitation;
  };
  const changed = suppliedTransaction ? await run(suppliedTransaction) : await sequelize.transaction(run);
  if (changed && action === 'CONFIRM') await notifyPartnerJoined(models, changed.partnerId, changed.id);
  return changed;
};

const expireInvitations = async (tenantDb, { now = new Date() } = {}) => {
  const { models, sequelize } = tenantDb;
  return sequelize.transaction(async (transaction) => {
    const expired = await models.ReferralInvitation.findAll({ where: { status: 'PENDING', expiresAt: { [Op.lte]: now } }, transaction, lock: transaction.LOCK.UPDATE, limit: 500 });
    for (const invitation of expired) {
      invitation.status = 'EXPIRED'; invitation.releasedAt = now; await invitation.save({ transaction });
      await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: 'INVITATION_EXPIRED' }, transaction);
    }
    const reserved = await models.ReferralInvitation.findAll({ where: { status: 'RESERVED' }, transaction, lock: transaction.LOCK.UPDATE, limit: 500 });
    let released = 0;
    for (const invitation of reserved) {
      const payment = invitation.paymentId ? await models.Payment.findByPk(invitation.paymentId, { transaction }) : null;
      const subscription = invitation.subscriptionId ? await models.MemberSubscription.findByPk(invitation.subscriptionId, { transaction }) : null;
      const expiredReservation = new Date(invitation.expiresAt) <= now || ['FAILED', 'CANCELLED', 'EXPIRED', 'REFUNDED'].includes(payment?.status) || ['CANCELLED', 'REJECTED', 'FAILED', 'EXPIRED'].includes(subscription?.status);
      if (!expiredReservation) continue;
      invitation.status = new Date(invitation.expiresAt) <= now && !payment ? 'EXPIRED' : 'RELEASED'; invitation.releasedAt = now; await invitation.save({ transaction }); released += 1;
      await event(models, { businessId: invitation.businessId, branchId: invitation.branchId, partnerId: invitation.partnerId, invitationId: invitation.id, eventType: invitation.status === 'EXPIRED' ? 'INVITATION_EXPIRED' : 'INVITATION_RELEASED', reason: 'Reservation/payment expired.' }, transaction);
    }
    return { expiredPending: expired.length, releasedReserved: released };
  });
};

module.exports = {
  COUNTED, UUID_RE, normalizeContact, contactHash, effectiveDiscount, nowBusinessDate,
  getProgramme, readProgramme, saveProgramme, countPartnerSlots, assertSlotAvailable,
  createPartner, listPartners, getPartner, updatePartner, changePartnerStatus,
  getPartnerForUser, createInvitation, cancelInvitation, getOffer, candidateForQuote, createDeskQuoteUse, report, resolveInvitationForUser,
  programmeDto, partnerDto, event, currentYearRange, assertDiscount, assertProgrammeAllowsPartner, notifyPartnerJoined,
  transitionForPayment, expireInvitations, notifyNearLimit,
};
