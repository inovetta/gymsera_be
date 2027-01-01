const gymService = require('../services/gym.service');
const areaRequests = require('../services/area-requests.service');
const { sendSuccess, createError, parsePagination } = require('../utils/response.utils');
const storageService = require('../services/storage.service');
const { hasBranchAccess, branchIdsWithAnyGrant, branchIdsWithPermission, hasAllBranches, canViewMemberPii } = require('../utils/branchAccess.utils');
const { stripPrivateContactFields } = require('../utils/pii.utils');
const { redactContactless } = require('../utils/pii.utils');
const { redactGymGender } = require('../utils/gym-gender-response.utils');

// NEW-45 / NEW-231: bank details are shown to, and changed by, only someone who may manage them
// (payouts.bank.manage: the owner). One rule for the GET answer, the PATCH answer and the PATCH write.
const mayManageBankDetails = async (req) => {
  const accessService = require('../services/access.service');
  const organizationId = req.user.organizationId || req.organizationId;
  const userId = req.user.id || req.user.sub;
  const grants = req.grants || (await accessService.resolve(req.tenantDb, organizationId, userId, null));
  return Boolean(grants.isOwner || (await hasAllBranches(req)) || grants.has('payouts.bank.manage'));
};
const hideBankDetails = (result) => {
  if (!result || !result.gym) return;
  delete result.gym.paymentDetailsJson;
  delete result.gym.paymentDetailsUpdatedAt;
};


// R-120 NEW-309 (API contract v2 §4 rows 146-151): the business profile is `/organizations/me/businesses/:businessId/profile`.
// The business must be one of the caller's organization (404 otherwise); nothing is created for an unknown id.
const requireOwnBusiness = async (req) => {
  const { GymListing } = require('../models/platform');
  const businessId = req.params.businessId;
  const listing = businessId
    ? await GymListing.findOne({ where: { id: businessId, organizationId: req.user.organizationId }, attributes: ['id'] })
    : null;
  if (!listing) throw createError('Business not found', 404);
  return listing.id;
};

// ── GET /organizations/me/businesses/:businessId/profile ─────────────────────────────────────────────────────────
const getProfile = async (req, res, next) => {
  try {
    const businessId = await requireOwnBusiness(req);
    const result = await gymService.getProfile(req.tenantDb, req.user.organizationId, businessId);
    if (!(await mayManageBankDetails(req))) hideBankDetails(result);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── PATCH /gyms/profile ───────────────────────────────────────────────────────
const updateProfile = async (req, res, next) => {
  try {
    const organizationId = req.user.organizationId || req.organizationId;
    const userId = req.user.id || req.user.sub;
    const businessId = await requireOwnBusiness(req);

    // SEC-13: If updating payment/bank details, require permission & re-auth
    const mayManageBank = await mayManageBankDetails(req);
    if (req.body && req.body.paymentDetailsJson !== undefined) {
      if (!mayManageBank) {
        throw createError('You do not have permission to manage bank payout details', 403);
      }

      const authService = require('../services/auth.service');
      const { password, provider, reauthProvider, idToken, reauthIdToken } = req.body;
      await authService.assertReauth(userId, {
        password,
        provider: provider || reauthProvider,
        idToken: idToken || reauthIdToken,
      });
    }

    const result = await gymService.updateProfile(req.tenantDb, organizationId, req.body, businessId);
    // NEW-231: the answer carries the bank details only for someone who may manage them, as GET.
    if (!mayManageBank) hideBankDetails(result);
    return sendSuccess(res, result, 'Gym profile updated successfully');
  } catch (err) {
    next(err);
  }
};

// NEW-265 (A4): who writes a branch's area request, and the branch read with its `pendingArea`.
const areaCaller = (req) => ({ organizationId: req.user.organizationId || null, userId: req.user.sub || req.user.id });
const withBranchPendingArea = async (req, result) => {
  if (!result || !result.branch) return result;
  const [branch] = await areaRequests.withPendingAreas('branch', req.user.organizationId, [result.branch]);
  return { ...result, branch };
};

// ── GET /gyms/branches ────────────────────────────────────────────────────────
const listBranches = async (req, res, next) => {
  try {
    const businessId = req.params.businessId || req.query.businessId;
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    // NEW-44: a team member sees only the branches they hold a grant at (null = every branch).
    const branchIds = await branchIdsWithAnyGrant(req);
    const result = await gymService.listBranches(req.tenantDb, req.user.organizationId, businessId, { includeInactive, branchIds });
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/branches ───────────────────────────────────────────────────────
const createBranch = async (req, res, next) => {
  try {
    const result = await gymService.createBranch(req.tenantDb, req.user.organizationId, req.body, req.user.sub || req.user.id);
    return sendSuccess(res, result, 'Branch created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /gyms/branches/:branchId ──────────────────────────────────────────────
const getBranch = async (req, res, next) => {
  try {
    const result = await gymService.getBranch(req.tenantDb, req.params.branchId);
    if (!(await hasBranchAccess(req, result.branch.id, 'branch.settings'))) {
      throw createError('Branch not found or has been deleted', 404);
    }
    return sendSuccess(res, await withBranchPendingArea(req, result));
  } catch (err) {
    next(err);
  }
};

// ── PATCH /gyms/branches/:branchId ───────────────────────────────────────────
const updateBranch = async (req, res, next) => {
  try {
    if (!(await hasBranchAccess(req, req.params.branchId, 'branch.settings'))) {
      throw createError('Branch not found', 404);
    }
    const result = await gymService.updateBranch(req.tenantDb, req.params.branchId, req.body, areaCaller(req));
    return sendSuccess(res, await withBranchPendingArea(req, result), 'Branch updated successfully');
  } catch (err) {
    next(err);
  }
};

// ── DELETE /gyms/branches/:branchId ──────────────────────────────────────────
const deleteBranch = async (req, res, next) => {
  try {
    const authService = require('../services/auth.service');
    const { password, provider, reauthProvider, idToken, reauthIdToken } = req.body || {};
    await authService.assertReauth(req.user.sub, {
      password,
      provider: provider || reauthProvider,
      idToken: idToken || reauthIdToken,
    });

    // confirmBusinessDeletion is the client acknowledging the 409
    // `last_branch_in_organization` warning — deleting this branch will take
    // its (now empty) organization with it. See gym.service.js.
    const confirmBusinessDeletion =
      req.body?.confirmBusinessDeletion === true || req.query?.confirmBusinessDeletion === 'true';

    const result = await gymService.deleteBranch(req.tenantDb, req.params.branchId, req.user.sub, {
      confirmBusinessDeletion,
    });
    // P5b item 7: whether the organization went too, and the store-plan notice if so.
    return sendSuccess(
      res,
      { businessDeleted: result.businessDeleted, storePlanNotice: result.storePlanNotice },
      result.message
    );
  } catch (err) {
    next(err);
  }
};

// ── GET /gyms/branches/:branchId/staff ────────────────────────────────────────
const listStaff = async (req, res, next) => {
  try {
    if (!(await hasBranchAccess(req, req.params.branchId, 'team.view'))) {
      throw createError('Branch not found', 404);
    }
    const result = await gymService.listStaff(req.tenantDb, req.params.branchId);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/branches/:branchId/staff ──────────────────────────────────────
const assignStaff = async (req, res, next) => {
  try {
    const result = await gymService.assignStaff(
      req.tenantDb,
      req.params.branchId,
      req.body.userId,
      req.body.designation,
      req.user
    );

    // Notify the host
    try {
      const { Tenant } = require('../models/platform');
      const notificationsService = require('../services/notifications.service');
      const tenant = await Tenant.findByPk(req.tenantDb.organizationId);
      if (tenant && tenant.ownerUserId) {
        await notificationsService.createNotification({
          userId: tenant.ownerUserId,
          type: 'staff_update',
          title: 'New Staff Assigned',
          body: 'A new staff member has been successfully assigned to your branch.',
          metadata: {
            route: '/host/staff',
            branchId: req.params.branchId,
          }
        });
      }
    } catch (notifErr) {
      console.warn('[Notification Error] Failed to create staff assignment notification:', notifErr.message);
    }

    return sendSuccess(res, result, 'Staff member assigned to branch', 201);
  } catch (err) {
    next(err);
  }
};

// ── DELETE /gyms/branches/:branchId/staff/:staffId ───────────────────────────
const removeStaff = async (req, res, next) => {
  try {
    const result = await gymService.removeStaff(req.tenantDb, req.params.branchId, req.params.staffId);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/profile/logo ───────────────────────────────────────────────────
const uploadLogo = async (req, res, next) => {
  try {
    if (!req.file) throw createError('Image file is required', 422);
    const businessId = await requireOwnBusiness(req);
    const { gym } = await gymService.getProfile(req.tenantDb, req.user.organizationId, businessId);
    if (gym.logoUrl) await storageService.deleteImage(gym.logoUrl).catch(() => { });
    const logoUrl = await storageService.uploadImage(req.file.buffer, req.file.mimetype, 'gyms/logos', `gym-${req.user.organizationId}`);
    await gymService.updateProfile(req.tenantDb, req.user.organizationId, { logoUrl }, businessId);
    return sendSuccess(res, { logoUrl }, 'Logo uploaded');
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/profile/cover ──────────────────────────────────────────────────
const uploadCover = async (req, res, next) => {
  try {
    if (!req.file) throw createError('Image file is required', 422);
    const businessId = await requireOwnBusiness(req);
    const { gym } = await gymService.getProfile(req.tenantDb, req.user.organizationId, businessId);
    if (gym.coverImageUrl) await storageService.deleteImage(gym.coverImageUrl).catch(() => { });
    const coverImageUrl = await storageService.uploadImage(req.file.buffer, req.file.mimetype, 'gyms/covers', `gym-${req.user.organizationId}`);
    await gymService.updateProfile(req.tenantDb, req.user.organizationId, { coverImageUrl }, businessId);
    return sendSuccess(res, { coverImageUrl }, 'Cover image uploaded');
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/profile/images ─────────────────────────────────────────────────
const uploadGymImages = async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) throw createError('At least one image is required', 422);
    const businessId = await requireOwnBusiness(req);
    const urls = await storageService.uploadImages(req.files, `gyms/${req.user.organizationId}/images`);
    const result = await gymService.addGymImages(req.tenantDb, req.user.organizationId, urls, businessId);
    return sendSuccess(res, { gym: result.gym, uploadedUrls: urls }, 'Images uploaded');
  } catch (err) {
    next(err);
  }
};

// ── DELETE /gyms/profile/images ───────────────────────────────────────────────
const deleteGymImage = async (req, res, next) => {
  try {
    const { imageUrl } = req.body;
    if (!imageUrl) throw createError('imageUrl is required', 422);
    const businessId = await requireOwnBusiness(req);
    await storageService.deleteImage(imageUrl).catch(() => { });
    const result = await gymService.removeGymImage(req.tenantDb, req.user.organizationId, imageUrl, businessId);
    return sendSuccess(res, { gym: result.gym }, 'Image removed');
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/branches/:branchId/images ─────────────────────────────────────
const uploadBranchImages = async (req, res, next) => {
  try {
    if (!req.files || req.files.length === 0) throw createError('At least one image is required', 422);
    const storageService = require('../services/storage.service');
    const urls = await storageService.uploadImages(req.files, `branches/${req.params.branchId}/images`);
    const result = await gymService.addBranchImages(req.tenantDb, req.params.branchId, urls);
    return sendSuccess(res, { branch: result.branch, uploadedUrls: urls }, 'Images uploaded');
  } catch (err) {
    next(err);
  }
};

// ── DELETE /gyms/branches/:branchId/images ───────────────────────────────────
const deleteBranchImage = async (req, res, next) => {
  try {
    const { imageUrl } = req.body;
    if (!imageUrl) throw createError('imageUrl is required', 422);
    const storageService = require('../services/storage.service');
    await storageService.deleteImage(imageUrl).catch(() => { });
    const result = await gymService.removeBranchImage(req.tenantDb, req.params.branchId, imageUrl);
    return sendSuccess(res, { branch: result.branch }, 'Image removed');
  } catch (err) {
    next(err);
  }
};

const listMembers = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { q, status, membershipStatus, gymGender } = req.query;
    const noContact = String(req.query.noContact || '').toLowerCase() === 'true';
    const branchId = req.query.branchId || null;
    let branchIds = null;

    if (branchId) {
      if (!(await hasBranchAccess(req, branchId, 'members.view'))) {
        throw createError('You do not have permission to view members at this branch', 403);
      }
    } else {
      branchIds = req.permittedBranchIds !== undefined
        ? req.permittedBranchIds
        : await branchIdsWithPermission(req, 'members.view');
    }

    const genderBranches = branchId ? null : await branchIdsWithPermission(req, 'members.gender.view');
    const genderManageBranches = branchId ? null : await branchIdsWithPermission(req, 'members.gender.manage');
    const canViewGender = branchId ? await hasBranchAccess(req, branchId, 'members.gender.view') : (genderBranches === null || genderBranches.length !== 0);
    const canEditGender = branchId ? await hasBranchAccess(req, branchId, 'members.gender.manage') : (genderManageBranches === null || genderManageBranches.length !== 0);
    if (gymGender !== undefined && !canViewGender) throw createError('You do not have permission to view member gender at this branch', 403, 'permission_denied');
    const accessService = require('../services/access.service');
    const genderScopes = {};
    if (branchId) {
      // `can.atAnyBranch()` authorizes this route but intentionally does not
      // attach a single branch grant. Always resolve the requested branch here;
      // reusing an incidental req.grants value can turn a restricted assignment
      // into BOTH and leak rows after gender redaction.
      genderScopes[branchId] = (await accessService.resolve(
        req.tenantDb,
        req.user.organizationId,
        req.user.id || req.user.sub,
        branchId
      )).genderScope;
    } else if (Array.isArray(branchIds)) {
      for (const id of branchIds) genderScopes[id] = (await accessService.resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, id)).genderScope;
    }
    const result = await gymService.listMembers(req.tenantDb, req.user.organizationId, {
      q,
      status,
      membershipStatus,
      gymGender: gymGender === 'unset' ? null : gymGender,
      noContact,
      genderBranchIds: branchId ? (canViewGender ? null : []) : genderBranches,
      genderManageBranchIds: branchId ? (canEditGender ? null : []) : genderManageBranches,
      genderScope: req.grants?.genderScope || 'BOTH',
      genderScopes: Object.keys(genderScopes).length ? genderScopes : null,
      branchId,
      branchIds,
      page,
      limit,
      offset,
    });
    const pii = await canViewMemberPii(req, branchId);
    const members = pii ? result.members : stripPrivateContactFields(result.members);
    if (!canViewGender) members.forEach((m) => delete m.gymGender);
    return sendSuccess(res, { members, callerCapabilities: { canViewGender, canEditGender, genderScope: branchId ? genderScopes[branchId] : (req.grants?.genderScope || 'BOTH') } }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

const getMemberGenderSummary = async (req, res, next) => {
  try {
    const branchId = req.query.branchId || null;
    let branchIds = null;
    if (branchId) {
      if (!(await hasBranchAccess(req, branchId, 'members.view'))) throw createError('You do not have permission to view members at this branch', 403, 'permission_denied');
      if (!(await hasBranchAccess(req, branchId, 'members.gender.view'))) return sendSuccess(res, {}, 'OK');
    } else {
      branchIds = await branchIdsWithPermission(req, 'members.view');
      const genderBranches = await branchIdsWithPermission(req, 'members.gender.view');
      if (genderBranches !== null && genderBranches.length === 0) return sendSuccess(res, {}, 'OK');
      if (branchIds !== null) branchIds = branchIds.filter((id) => genderBranches === null || genderBranches.includes(id));
    }
    const accessService = require('../services/access.service');
    const genderScopes = {};
    if (branchId) {
      genderScopes[branchId] = (await accessService.resolve(
        req.tenantDb,
        req.user.organizationId,
        req.user.id || req.user.sub,
        branchId
      )).genderScope;
    } else if (Array.isArray(branchIds)) {
      for (const id of branchIds) genderScopes[id] = (await accessService.resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, id)).genderScope;
    }
    const byGender = await gymService.memberGenderSummary(req.tenantDb, { branchId, branchIds, genderScopes: Object.keys(genderScopes).length ? genderScopes : null });
    return sendSuccess(res, { byGender, callerCapabilities: { genderScope: branchId ? genderScopes[branchId] : 'BOTH' } });
  } catch (err) { next(err); }
};

// ── GET /gyms/members/search?email=... ────────────────────────────────────────
const searchMember = async (req, res, next) => {
  try {
    const { email } = req.query;
    if (!email) throw createError('email query param is required', 422);
    const result = await gymService.searchMember(email);
    const piiBranches = req.query.branchId
      ? [req.query.branchId]
      : await branchIdsWithPermission(req, 'members.pii.view');
    const pii = piiBranches === null || piiBranches.length > 0;
    return sendSuccess(res, pii ? result : stripPrivateContactFields(result));
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/members/enroll ─────────────────────────────────────────────────
const enrollMember = async (req, res, next) => {
  try {
    // NEW-45: enrolment is the approvable action `members.create`, the same engine as
    // POST /actions/members.create. DIRECT tier enrols at once (201, same body as
    // before); REQUEST tier files an approval request (202); no tier is a 403.
    const { branchId } = req.body;
    if (!branchId) throw createError('A branch is required to enrol a member', 400);
    if (Object.prototype.hasOwnProperty.call(req.body, 'gymGender') && !(await hasBranchAccess(req, branchId, 'members.gender.manage'))) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }
    if (req.body.waiveJoiningFee === true && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }

    const accessService = require('../services/access.service');
    const approvalService = require('../services/approval.service');
    const userId = req.user.id || req.user.sub;
    const organizationId = req.tenantDb.organizationId || req.user.organizationId;

    // A host account was never limited by permissions here; keep that. Everyone else
    // is resolved at the branch they are enrolling into.
    const grants = (await hasAllBranches(req))
      ? accessService.ownerGrants()
      : await accessService.resolve(req.tenantDb, organizationId, userId, branchId);

    const ctx = {
      tenantDb: req.tenantDb,
      organizationId,
      userId,
      branchId,
      grants,
      roleKey: (grants.roleKeys || [])[0] || null,
      req,
    };
    const idempotencyKey =
      req.idempotencyKey || req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body.idempotencyKey || null;

    const outcome = await approvalService.perform(ctx, 'members.create', req.body, { idempotencyKey });

    if (outcome.status === 'EXECUTED') {
      const pii = await hasBranchAccess(req, branchId, 'members.pii.view');
      const responseResult = redactGymGender(pii ? outcome.result : stripPrivateContactFields(outcome.result), await hasBranchAccess(req, branchId, 'members.gender.view'));
      return sendSuccess(res, redactContactless({ ...responseResult, callerCapabilities: {
        canViewGender: await hasBranchAccess(req, branchId, 'members.gender.view'),
        canEditGender: await hasBranchAccess(req, branchId, 'members.gender.manage'),
      } }), 'Member enrolled successfully', 201);
    }
    return sendSuccess(
      res,
      { approvalRequestId: outcome.request.id, status: 'PENDING', summary: outcome.request.summary, callerCapabilities: {
        canViewGender: await hasBranchAccess(req, branchId, 'members.gender.view'),
        canEditGender: await hasBranchAccess(req, branchId, 'members.gender.manage'),
      } },
      'Enrolment request submitted for approval',
      202
    );
  } catch (err) {
    next(err);
  }
};

// ── GET /gyms/staff ───────────────────────────────────────────────────────────
const listAllStaff = async (req, res, next) => {
  try {
    const result = await gymService.listAllStaff(req.tenantDb);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /gyms/staff ──────────────────────────────────────────────────────────
const createStaffUser = async (req, res, next) => {
  try {
    const result = await gymService.createStaffUser(req.tenantDb, req.body, req.user);
    return sendSuccess(res, result, 'Staff user created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// ── DELETE /gyms/staff/:userId ────────────────────────────────────────────────
const removeStaffUser = async (req, res, next) => {
  try {
    const result = await gymService.removeStaffUser(req.tenantDb, req.params.userId, req.user);
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── GET /host/branches/:branchId/listing-content ─────────────────────────────
const getBranchListingContent = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const result = await gymService.getBranch(req.tenantDb, branchId);
    return sendSuccess(res, await withBranchPendingArea(req, result));
  } catch (err) {
    next(err);
  }
};

// ── PATCH /host/branches/:branchId/listing-content ───────────────────────────
const updateBranchListingContent = async (req, res, next) => {
  try {
    const { branchId } = req.params;
    const {
      branchName,
      tagline,
      category,
      tagsJson,
      facilitiesJson,
      imagesJson,
      openingTime,
      closingTime,
      address,
      phone,
      latitude,
      longitude,
      description,
      establishedYear,
      floorArea,
      addressLine1,
      addressLine2,
      postalCode,
      country,
      cityId,
      areaId,
      areaRequestId,
      googlePlaceId,
    } = req.body;

    const patch = {};
    if (branchName !== undefined) patch.branchName = branchName;
    if (googlePlaceId !== undefined) patch.googlePlaceId = googlePlaceId || null;
    if (tagline !== undefined) patch.tagline = tagline;
    if (category !== undefined) patch.category = category;
    if (tagsJson !== undefined) patch.tagsJson = tagsJson;
    if (facilitiesJson !== undefined) patch.facilitiesJson = facilitiesJson;
    if (imagesJson !== undefined) patch.imagesJson = imagesJson;
    if (openingTime !== undefined) patch.openingTime = openingTime;
    if (closingTime !== undefined) patch.closingTime = closingTime;
    if (Object.prototype.hasOwnProperty.call(req.body, 'hours')) patch.hours = req.body.hours; // R-113 H4
    if (address !== undefined) patch.address = address;
    if (phone !== undefined) patch.phone = phone;
    if (latitude !== undefined) patch.latitude = latitude;
    if (longitude !== undefined) patch.longitude = longitude;
    // No `status` here on purpose — a branch's ACTIVE/INACTIVE state is
    // settled only by delete/restore, which also settle capacity. See
    // gym.service.js#updateBranch.
    if (description !== undefined) patch.description = description;
    if (establishedYear !== undefined) patch.establishedYear = establishedYear;
    if (floorArea !== undefined) patch.floorArea = floorArea;
    if (addressLine1 !== undefined) patch.addressLine1 = addressLine1;
    if (addressLine2 !== undefined) patch.addressLine2 = addressLine2;
    if (postalCode !== undefined) patch.postalCode = postalCode;
    if (country !== undefined) patch.country = country;
    if (cityId !== undefined) patch.cityId = cityId;
    if (areaId !== undefined) patch.areaId = areaId;
    if (areaRequestId !== undefined) patch.areaRequestId = areaRequestId; // NEW-265 (A4)

    const result = await gymService.updateBranch(req.tenantDb, branchId, patch, areaCaller(req));
    return sendSuccess(res, await withBranchPendingArea(req, result));
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getProfile,
  updateProfile,
  uploadLogo,
  uploadCover,
  uploadGymImages,
  deleteGymImage,
  listBranches,
  createBranch,
  getBranch,
  updateBranch,
  deleteBranch,
  listStaff,
  assignStaff,
  removeStaff,
  uploadBranchImages,
  deleteBranchImage,
  listMembers,
  searchMember,
  enrollMember,
  getMemberGenderSummary,
  listAllStaff,
  createStaffUser,
  removeStaffUser,
  getBranchListingContent,
  updateBranchListingContent,
};

