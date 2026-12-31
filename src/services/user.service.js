const bcrypt = require('bcrypt');
const { v4: uuidv4 } = require('uuid');
const { Op } = require('sequelize');
const { likeContains } = require('../utils/sql-like');

const { User, RefreshToken } = require('../models/platform');
const { createError, buildPagination } = require('../utils/response.utils');
const { generateOtpCode } = require('../utils/otp.utils');
const { UserRole } = require('../constants/roles');
const { activatedWhere } = require('./membership-eligibility.service');
const { isAccountGenderAuthoritative } = require('./effective-gender.service');

const BCRYPT_ROUNDS = 12;

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Return the MemberProfile for a user from a tenant DB.
 * Gracefully returns null if the tenant DB is not available (user not yet enrolled).
 */
const _getMemberProfile = async (tenantDb, userId) => {
  if (!tenantDb) return null;
  try {
    const { MemberProfile } = tenantDb.models;
    return MemberProfile.findOne({ where: { userId } });
  } catch {
    return null;
  }
};

/**
 * Upsert a MemberProfile in the tenant DB.
 */
const _upsertMemberProfile = async (tenantDb, userId, profileFields, transaction = null) => {
  if (!tenantDb) return null;
  const { MemberProfile } = tenantDb.models;
  const [profile] = await MemberProfile.findOrCreate({
    where: { userId },
    defaults: { userId, ...profileFields },
    ...(transaction ? { transaction } : {}),
  });
  if (profile.id) {
    await profile.update(profileFields, transaction ? { transaction } : {});
  }
  return profile;
};

// ── Public service methods ────────────────────────────────────────────────────

/**
 * Paginated member search — platform DB.
 * Returns platform-level user records (no tenant DB needed for listing).
 */
const searchUsers = async ({ q, role, status, page, limit, offset, scopedMemberIds = null }, tenantDb = null) => {
  const where = {};

  if (tenantDb) {
    const { MemberSubscription } = tenantDb.models;
    const subs = MemberSubscription ? await MemberSubscription.findAll({
      where: { [Op.or]: [activatedWhere(), { newMemberRequest: true }] },
      attributes: ['userId'],
    }) : [];
    const idSet = new Set();
    for (const r of subs) {
      if (r.userId) idSet.add(r.userId);
    }
    const tenantMemberIds = scopedMemberIds == null
      ? Array.from(idSet)
      : Array.from(idSet).filter((id) => scopedMemberIds.includes(id));
    where.id = { [Op.in]: tenantMemberIds };
  }

  if (q) {
    where[Op.or] = [
      { fullName: { [Op.like]: likeContains(q) } },
      { phone: { [Op.like]: likeContains(q) } },
      { [Op.and]: [{ contactless: false }, { email: { [Op.like]: likeContains(q) } }] },
    ];
  }

  if (role) where.role = role;
  if (status) where.status = status;

  const { count, rows } = await User.findAndCountAll({
    where,
    attributes: ['id', 'fullName', 'email', 'phone', 'role', 'status', 'isVerified', 'profileImageUrl', 'createdAt', 'lastLoginAt', 'contactless'],
    order: [['createdAt', 'DESC']],
    limit,
    offset,
  });

  const memberIds = tenantDb ? rows.filter((row) => row.role === UserRole.MEMBER).map((row) => row.id) : [];
  const identities = memberIds.length
    ? await require('./devices/device-identity.service').identitiesOf(tenantDb, memberIds)
    : new Map();

  return {
    users: rows.map((row) => {
      const identity = identities.get(row.id);
      return {
        ...row.toJSON(), email: row.contactless ? null : row.email, noContact: !!row.contactless,
        ...(row.role === UserRole.MEMBER ? { memberCode: identity?.pin == null ? null : `M-${String(identity.pin).padStart(6, '0')}` } : {}),
      };
    }),
    pagination: buildPagination(count, page, limit),
  };
};

/**
 * Get full user detail — platform + optional tenant profile.
 */
const getUserById = async (userId, tenantDb = null) => {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'fullName', 'email', 'phone', 'role', 'status', 'isVerified', 'profileImageUrl', 'googleId', 'appleId', 'passwordHash', 'createdAt', 'lastLoginAt', 'contactless', 'loginDisabled', 'claimedAt', 'deletedAt'],
  });
  if (!user) throw createError('User not found', 404);

  const memberProfile = await _getMemberProfile(tenantDb, userId);
  const identity = tenantDb && user.role === UserRole.MEMBER
    ? await require('./devices/device-identity.service').identityOf(tenantDb, userId).catch(() => null)
    : null;
  const isDirectAppUser = Boolean(user.passwordHash || user.googleId || user.appleId || user.lastLoginAt);
  const genderManagedByAccount = isAccountGenderAuthoritative(user);

  return {
    id: user.id,
    fullName: user.fullName,
    email: user.contactless ? null : user.email,
    noContact: !!user.contactless,
    ...(user.role === UserRole.MEMBER ? {
      memberCode: identity?.pin == null ? null : `M-${String(identity.pin).padStart(6, '0')}`,
      canAddContact: Boolean(user.contactless && user.loginDisabled && !user.claimedAt),
    } : {}),
    phone: user.phone || null,
    role: user.role,
    status: user.status,
    isVerified: user.isVerified,
    profileImageUrl: user.profileImageUrl || null,
    provider: user.googleId ? 'GOOGLE' : (user.appleId ? 'APPLE' : 'LOCAL'),
    lastLoginAt: user.lastLoginAt || null,
    memberSince: user.createdAt,
    isManualMember: !isDirectAppUser,
    isDirectAppUser,
    genderManagedByAccount,
    profile: memberProfile
      ? {
        dateOfBirth: memberProfile.dateOfBirth || null,
        gender: memberProfile.gender || null,
        heightCm: memberProfile.heightCm || null,
        weightKg: memberProfile.weightKg || null,
        fitnessGoal: memberProfile.fitnessGoal || null,
        medicalNotes: memberProfile.medicalNotes || null,
        emergencyContactName: memberProfile.emergencyContactName || null,
        emergencyContactPhone: memberProfile.emergencyContactPhone || null,
      }
      : null,
  };
};

/**
 * Staff creates a member account — pre-activated, no OTP required.
 * Optionally creates the tenant-side MemberProfile if tenantDb is provided.
 */
const createMember = async (
  { fullName, email, phone, password, gender, dateOfBirth, noContact = false, memberId: requestedMemberId = null, tenantTransaction = null },
  tenantDb = null,
) => {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = String(phone || '').trim();
  if (noContact && (normalizedEmail || normalizedPhone)) throw createError('A contactless member cannot have an email or phone.', 422, 'contactless_identity_incomplete');
  const contactMatches = [];
  if (normalizedEmail) contactMatches.push(await User.findOne({ where: { email: normalizedEmail } }));
  if (normalizedPhone) contactMatches.push(...await User.findAll({ where: { phone: normalizedPhone } }));
  const matchedUsers = [...new Map(contactMatches.filter(Boolean).map((row) => [row.id, row])).values()];
  if (matchedUsers.length > 1) throw createError('The supplied email and phone belong to different accounts.', 409, 'member_identity_conflict');
  const linked = matchedUsers[0] || null;
  if (linked && (linked.role !== UserRole.MEMBER || linked.status !== 'ACTIVE' || linked.deletedAt)) {
    throw createError('The matching account is not an active member account.', 409, 'member_account_unavailable');
  }
  if (!linked && !normalizedEmail && normalizedPhone) throw createError('No active member account matches this phone. Provide an email or use contactless desk entry.', 404, 'member_account_not_found');
  const contactless = linked ? linked.contactless === true : Boolean(noContact || (!normalizedEmail && !normalizedPhone));
  if (contactless && !fullName) throw createError('Full name is required for a no-contact member', 422, 'name_required');
  const memberId = requestedMemberId || uuidv4();
  const tenantShort = String(tenantDb?.organizationId || 'tenant').replace(/[^a-z0-9]/gi, '').slice(0, 12).toLowerCase() || 'tenant';
  const storedEmail = linked?.email || (contactless ? `m-${tenantShort}-${memberId}@no-contact.gymsera.invalid` : normalizedEmail);

  const rawPassword = password || generateOtpCode(10); // auto-generate if not provided
  const passwordHash = contactless ? null : await bcrypt.hash(rawPassword, BCRYPT_ROUNDS);

  let user = linked;
  if (!user && requestedMemberId) {
    const prior = await User.findByPk(memberId);
    if (prior) {
      if (!contactless || prior.role !== UserRole.MEMBER || prior.status !== 'ACTIVE' || !prior.contactless || !prior.loginDisabled
        || prior.fullName !== fullName || prior.deletedAt) {
        throw createError('The idempotent member identity is already in use.', 409, 'member_identity_conflict');
      }
      user = prior;
    }
  }
  if (!user) {
    user = await User.create({
      fullName,
      id: memberId,
      email: storedEmail,
      phone: normalizedPhone || null,
      passwordHash,
      role: UserRole.MEMBER,
      status: 'ACTIVE',
      isVerified: true, // staff-created accounts bypass OTP
      contactless,
      loginDisabled: contactless,
      claimedAt: null,
    });
  }

  // Create tenant profile if we have a tenant DB connection
  if (tenantDb && (gender || dateOfBirth)) {
    await _upsertMemberProfile(tenantDb, user.id, {
      gender: gender || null,
      dateOfBirth: dateOfBirth || null,
    }, tenantTransaction);
  }

  let devicePin = null;
  if (tenantDb && contactless) devicePin = await require('./devices/device-identity.service').ensurePin(tenantDb, user.id, tenantTransaction);

  return {
    id: user.id,
    fullName: user.fullName,
    email: contactless ? null : user.email,
    noContact: contactless,
    ...(contactless ? { memberCode: `M-${String(devicePin).padStart(6, '0')}`, devicePin } : {}),
    phone: user.phone || null,
    role: user.role,
    status: user.status,
    isVerified: user.isVerified,
    ...(linked ? { linkedExisting: true } : {}),
    // Return temp password in non-production so staff can share it — omit in prod
    ...(!contactless && process.env.NODE_ENV !== 'production' && { tempPassword: rawPassword }),
  };
};

/**
 * Update user info — both platform record and tenant profile.
 */
const updateUser = async (
  userId,
  {
    fullName, email, phone,
    gender, dateOfBirth, heightCm, weightKg,
    fitnessGoal, medicalNotes,
    emergencyContactName, emergencyContactPhone,
  },
  tenantDb = null,
  requestUser = null
) => {
  const user = await User.findByPk(userId);
  if (!user) throw createError('User not found', 404);

  const isDirectAppUser = Boolean(user.passwordHash || user.googleId || user.appleId);
  const isPlatformAdmin = requestUser?.role === 'PLATFORM_ADMIN' || requestUser?.role === UserRole.PLATFORM_ADMIN;

  if (isDirectAppUser && !isPlatformAdmin) {
    throw createError('Cannot edit profile of members who registered directly on GymsEra App. Only manually added members can be edited.', 403);
  }

  // Update platform-level fields
  const platformUpdates = {};
  if (fullName !== undefined) platformUpdates.fullName = fullName;
  if (phone !== undefined) platformUpdates.phone = phone;
  if (email !== undefined && email !== null) {
    const normalizedEmail = email.toLowerCase().trim();
    if (normalizedEmail !== user.email) {
      const existing = await User.findOne({ where: { email: normalizedEmail } });
      if (existing && existing.id !== userId) {
        throw createError('An account with this email already exists', 409);
      }
      platformUpdates.email = normalizedEmail;
    }
  }
  if (Object.keys(platformUpdates).length) await user.update(platformUpdates);

  // Update tenant profile fields if provided
  const profileFields = {};
  if (gender !== undefined) profileFields.gender = gender;
  if (dateOfBirth !== undefined) profileFields.dateOfBirth = dateOfBirth;
  if (heightCm !== undefined) profileFields.heightCm = heightCm;
  if (weightKg !== undefined) profileFields.weightKg = weightKg;
  if (fitnessGoal !== undefined) profileFields.fitnessGoal = fitnessGoal;
  if (medicalNotes !== undefined) profileFields.medicalNotes = medicalNotes;
  if (emergencyContactName !== undefined) profileFields.emergencyContactName = emergencyContactName;
  if (emergencyContactPhone !== undefined) profileFields.emergencyContactPhone = emergencyContactPhone;

  if (Object.keys(profileFields).length && tenantDb) {
    await _upsertMemberProfile(tenantDb, userId, profileFields);
  }

  return getUserById(userId, tenantDb);
};

/**
 * Activate / freeze / suspend a user account.
 */
const setStatus = async (userId, status) => {
  const user = await User.findByPk(userId, { attributes: ['id', 'status', 'role'] });
  if (!user) throw createError('User not found', 404);

  // Protect platform admins from accidental deactivation
  if (user.role === UserRole.PLATFORM_ADMIN) {
    throw createError('Platform admin accounts cannot be modified via this endpoint', 403);
  }

  await user.update({ status });

  // If suspending, revoke all active sessions for immediate effect
  if (status === 'SUSPENDED' || status === 'INACTIVE') {
    await RefreshToken.update({ isRevoked: true }, { where: { userId, isRevoked: false } });
  }

  return { id: userId, status };
};

/**
 * Admin force-reset a user's password (GYM_HOST only).
 * Revokes all existing sessions to force re-login.
 */
const adminResetPassword = async (userId, newPassword) => {
  const user = await User.findByPk(userId, { attributes: ['id', 'role'] });
  if (!user) throw createError('User not found', 404);

  if (user.role === UserRole.PLATFORM_ADMIN) {
    throw createError('Cannot reset platform admin password via this endpoint', 403);
  }

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await user.update({ passwordHash });

  // Revoke all sessions — user must log in fresh
  await RefreshToken.update({ isRevoked: true }, { where: { userId, isRevoked: false } });

  return { message: 'Password updated. All existing sessions have been revoked.' };
};

/**
 * Update profile image URL (after upload to storage).
 */
const updateProfileImage = async (userId, imageUrl) => {
  const user = await User.findByPk(userId);
  if (!user) throw createError('User not found', 404);
  await user.update({ profileImageUrl: imageUrl });
  return { profileImageUrl: imageUrl };
};

/**
 * Account statement — subscriptions + payments for a user in a tenant DB.
 */
const getAccountStatement = async (userId, tenantDb, { page, limit, offset, from, to, paymentBranchIds = null, subscriptionBranchIds = null }) => {
  if (!tenantDb) throw createError('Tenant context required for account statement', 400);

  const { MemberSubscription, Payment, MembershipPlan, Branch } = tenantDb.models;

  const dateFilter = {};
  if (from) dateFilter[Op.gte] = new Date(from);
  if (to) dateFilter[Op.lte] = new Date(to);

  const [subscriptions, payments] = await Promise.all([
    MemberSubscription.findAll({
      where: {
        userId,
        ...(subscriptionBranchIds !== null ? { branchId: { [Op.in]: subscriptionBranchIds } } : {}),
        ...(from || to ? { startDate: dateFilter } : {}),
      },
      include: [
        { model: MembershipPlan, as: 'plan', attributes: ['id', 'name', 'price', 'durationType', 'durationValue'] },
        { model: Branch, as: 'branch', attributes: ['id', 'branchName'] },
      ],
      order: [['subscribedAt', 'DESC']],
      limit,
      offset,
    }),
    Payment.findAll({
      where: {
        userId,
        ...(paymentBranchIds !== null ? { branchId: { [Op.in]: paymentBranchIds } } : {}),
        ...(from || to ? { paidAt: dateFilter } : {}),
      },
      order: [['createdAt', 'DESC']],
      limit,
      offset,
    }),
  ]);

  // Account statements are a financial surface, not a member-gender surface.
  // Remove the Sequelize data value (delete on the instance does not remove
  // dataValues and would serialize gymGender to callers without view access).
  subscriptions.forEach((subscription) => subscription.setDataValue('gymGender', undefined));
  return { subscriptions, payments };
};

module.exports = {
  searchUsers,
  getUserById,
  createMember,
  updateUser,
  setStatus,
  adminResetPassword,
  updateProfileImage,
  getAccountStatement,
};
