const crypto = require('crypto');
const { Op, fn, col, literal } = require('sequelize');
const {
  Tenant,
  User,
  City,
  Area,
  PlatformPackage,
  GymListing,
  TenantSubscription,
  PlatformInvoice,
  UserGymMembership,
  TenantInvitation,
  PlatformAuditLog,
} = require('../models/platform');
const { createError, parsePagination, buildPagination } = require('../utils/response.utils');
const { TenantStatus, KycStatus } = require('../constants/subscription-status');
const { UserRole } = require('../constants/roles');
const { processTenantProvisioning, provisioningSummary, PROVISIONING_REQUESTED, resolveTenantCityId } = require('./tenant-provisioning.service');
const { maskEmail, maskPhone } = require('../utils/pii-mask');
const emailService = require('./email.service');
const { assertAreaInCity } = require('./places.service');
const areaRequests = require('./area-requests.service');
const TenantDbManager = require('../database/TenantDbManager');
const { safeRedisDel } = require('../config/redis.config');
const notificationsService = require('./notifications.service');
const reviewQueueEvents = () => require('./review-queue-events.service'); // NEW-320

// ── createTenant (admin invitation flow - AUTH-09) ───────────────────────────
const createTenant = async ({ ownerEmail, ownerFullName, ownerPhone, organizationName, email, phone, cityId, packageId }, adminActorId = null) => {
  const emailClean = ownerEmail.trim().toLowerCase();

  // If user already exists, verify they don't already own a gym business
  const existingUser = await User.findOne({ where: { email: emailClean } });
  if (existingUser) {
    const existingTenant = await Tenant.findOne({ where: { ownerUserId: existingUser.id } });
    if (existingTenant) {
      throw createError('This user already owns a gym business', 409);
    }
  }

  // Revoke any previous pending invitation for this owner email
  await TenantInvitation.update(
    { status: 'REVOKED' },
    { where: { ownerEmail: emailClean, status: 'PENDING' } }
  );

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7-day expiry

  const invitation = await TenantInvitation.create({
    tokenHash,
    ownerEmail: emailClean,
    ownerFullName: ownerFullName.trim(),
    ownerPhone: ownerPhone ? ownerPhone.trim() : null,
    organizationName: organizationName.trim(),
    email: email.trim().toLowerCase(),
    phone: phone ? phone.trim() : null,
    cityId: cityId || null,
    packageId: packageId || null,
    invitedBy: adminActorId || '00000000-0000-0000-0000-000000000000',
    status: 'PENDING',
    expiresAt,
  });

  // Audit the invitation
  try {
    await PlatformAuditLog.create({
      actorUserId: adminActorId || null,
      action: 'admin.tenant_invited',
      targetType: 'tenant_invitation',
      targetId: invitation.id,
      details: {
        ownerEmail: emailClean,
        ownerFullName: ownerFullName.trim(),
        organizationName: organizationName.trim(),
      },
      createdAt: new Date(),
    });
  } catch (auditErr) {
    console.warn('[Admin:Audit] Failed to record tenant invitation audit:', auditErr.message);
  }

  // Send invitation email with link
  const appUrl = process.env.APP_URL || process.env.FRONTEND_URL || 'https://gymsera.com';
  const inviteUrl = `${appUrl}/accept-tenant-invite?token=${rawToken}`;
  try {
    await emailService.sendTenantInvitationEmail(
      emailClean,
      ownerFullName.trim(),
      organizationName.trim(),
      inviteUrl
    );
  } catch (emailErr) {
    console.warn('[Admin] Failed to send tenant invitation email:', emailErr.message);
  }

  const result = {
    invitation: {
      id: invitation.id,
      ownerEmail: invitation.ownerEmail,
      ownerFullName: invitation.ownerFullName,
      organizationName: invitation.organizationName,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
    },
    message: 'Tenant invitation sent successfully',
  };

  if (process.env.NODE_ENV !== 'production') {
    result.debugToken = rawToken;
  }

  return result;
};

// ── listTenants ───────────────────────────────────────────────────────────────
/**
 * GET /admin/organizations: one row per organization (a `tenants` row). Businesses waiting for approval are not
 * rows here any more (no compound `organizationId:businessId` id, audit F7); they are in `GET /admin/review-queue`
 * and are decided at `/admin/businesses/:id/approve|reject`.
 */
const listTenants = async ({ status, page, limit, offset }) => {
  const tenantWhere = {};
  if (status) {
    if (!Object.values(TenantStatus).includes(status)) {
      throw createError(`Invalid status. Valid values: ${Object.values(TenantStatus).join(', ')}`, 400);
    }
    tenantWhere.status = status;
  }

  // The page is cut in SQL (PERF-08): the newest `offset + limit` rows, the total from COUNT.
  const [tenantCount, tenants] = await Promise.all([
    Tenant.count({ where: tenantWhere }),
    Tenant.findAll({
      where: tenantWhere,
      include: [
        { model: User, as: 'owner', attributes: ['id', 'fullName', 'email', 'phone'] },
        { model: City, as: 'city', attributes: ['id', 'name'] },
      ],
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: offset + limit,
    }),
  ]);

  // Newest first (id breaks ties so pages never repeat or skip a row)
  const combined = tenants.map((t) => t.toJSON());
  combined.sort((a, b) => (new Date(b.createdAt) - new Date(a.createdAt)) || String(b.id).localeCompare(String(a.id)));

  const paginated = combined.slice(offset, offset + limit);

  return { tenants: paginated, pagination: buildPagination(tenantCount, page, limit) };
};

// ── getTenant ─────────────────────────────────────────────────────────────────
const getTenant = async (organizationId) => {
  const actualTenantId = organizationId;

  const tenant = await Tenant.findByPk(actualTenantId, {
    include: [
      { model: User, as: 'owner', attributes: ['id', 'fullName', 'email', 'phone', 'status', 'isVerified', 'createdAt'] },
      { model: City, as: 'city', attributes: ['id', 'name'] },
      { model: PlatformPackage, as: 'selectedPackage', attributes: ['id', 'name', 'price', 'billingCycle', 'maxBranches', 'maxTrainers', 'maxMembers'] },
    ],
  });
  if (!tenant) throw createError('Tenant not found', 404);

  const tenantJson = tenant.toJSON();
  // "Provisioning… (step n/6)" / Resume in the admin console (FLOW-02).
  tenantJson.provisioning = provisioningSummary(tenant);

  const gymListing = await GymListing.findOne({
    where: { organizationId: actualTenantId },
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
    include: _getListingIncludes(),
  });

  tenantJson.gymListing = gymListing ? gymListing.toJSON() : null;

  {
    // The real tenant view: every organization it owns, not just the
    // oldest. This is what replaces the old "one row per organization"
    // list — one tenant, its real subscription (see the subscription tab's
    // own fetch), and here, its actual set of organizations with real
    // branch counts, so "how many organizations does this host have and
    // how built-out is each one" has an actual answer instead of requiring
    // N separate page visits that each pretended to be a different tenant.
    const allListings = await GymListing.findAll({
      where: { organizationId: actualTenantId, status: { [Op.ne]: 'INACTIVE' } },
      attributes: ['id', 'name', 'status', 'kycStatus', 'verifiedAt', 'reservedSlots', 'createdAt'],
      order: [['createdAt', 'ASC']],
    });

    let tenantDb = null;
    let branchCountsByListing = {};
    if (tenant.connectionStringEncrypted) {
      try {
        tenantDb = await TenantDbManager.getConnection(actualTenantId, tenant.connectionStringEncrypted);
        const counts = await tenantDb.models.Branch.findAll({
          where: { status: 'ACTIVE' },
          attributes: ['businessId', [fn('COUNT', col('id')), 'count']],
          group: ['businessId'],
          raw: true,
        });
        branchCountsByListing = Object.fromEntries(counts.map((c) => [c.businessId, parseInt(c.count, 10)]));
      } catch (err) {
        // Tenant DB unreachable — businesses still render, just without
        // branch counts, rather than failing the whole organization page.
      }
    }

    const quotaService = require('./subscription-quota.service');
    const bizSummary = allListings.map((l) => ({
      id: l.id,
      name: l.name,
      status: l.status,
      kycStatus: l.kycStatus,
      businessVerified: !!l.verifiedAt,
      activeBranches: branchCountsByListing[l.id] || 0,
      reservedSlots: l.reservedSlots,
      createdAt: l.createdAt,
    }));
    tenantJson.businesses = await quotaService.attachCanReceiveBranches(bizSummary, { organizationId: actualTenantId, tenant, tenantDb });
    if (tenantJson.gymListing) {
      tenantJson.gymListing = await quotaService.attachCanReceiveBranches(tenantJson.gymListing, { organizationId: actualTenantId, tenant, tenantDb });
    }
  }

  // R-84 (NEW-158): what the approval would publish, for the photo check on the approve screen.
  tenantJson.approvalPhotos = await require('./approval-photos.service').listApprovalPhotos(organizationId).catch(() => []);

  return { tenant: tenantJson };
};

// ── approveTenant ─────────────────────────────────────────────────────────────
/**
 * Admin approves a tenant — updates status to APPROVED, then provisions the
 * tenant database inline (synchronously). Running provisioning as part of the
 * request — rather than a queued job for a background worker — means this
 * works the same whether the API runs on Vercel serverless or a traditional
 * always-on server, with no dependency on a separate worker process.
 *
 * Provisioning is a resumable step machine (FLOW-02,
 * tenant-provisioning.service.js): if it fails partway, the tenant stays
 * APPROVED at the last finished step and re-calling approve (the admin's
 * Resume) continues from there. While another run holds the tenant's
 * provisioning lease, approve changes nothing and returns
 * `provisioning.inProgress` (the controller answers 202). The route also takes
 * an optional Idempotency-Key (REL-01 middleware).
 */
const buildHeldFirstBranch = async (listing, adminUserId, approval) => {
  const tenant = await Tenant.findByPk(listing.organizationId);
  if (!tenant || !tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
    throw createError('The organization database is not ready', 409, 'organization_not_ready');
  }
  const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const gymService = require('./gym.service');
  const { submittedBy, submittedAt, ...held } = listing.firstBranchDraft;
  // API contract H2: a submitted FirstBranch without hours opens 06:00–22:00 daily.
  // Pass the pair through the existing branch-hours resolver when the held branch is built.
  if (!held.hours && !held.openingTime && !held.closingTime) {
    held.openingTime = '06:00';
    held.closingTime = '22:00';
  }
  const t = await GymListing.sequelize.transaction();
  try {
    await listing.update(approval, { transaction: t });
    const { branch } = await gymService.createBranch(tenantDb, tenant.id, {
      ...held,
      businessId: listing.id,
      images: held.imagesJson,
      facilitiesJson: held.facilitiesJson || held.facilities || null,
    }, submittedBy || null, {
      transaction: t,
      isProvisioning: true,
      actorType: 'ADMIN',
      reason: `First branch built on business approval by ${adminUserId || 'admin'} (held since ${submittedAt || 'submit'})`,
    });
    if (held.areaRequestId) {
      await areaRequests.applyChoiceToLink({ kind: 'request', requestId: Number(held.areaRequestId) }, { organizationId: tenant.id, target: 'branch', targetId: branch.id }, { transaction: t });
    }
    await listing.update({ firstBranchDraft: null, primaryBranchId: listing.primaryBranchId || branch.id }, { transaction: t });
    // The organization's first business: its onboarding area request moves to the branch (A9 rule 3).
    await areaRequests.carryLinkToFirstBranch(tenant, branch, null);
    await t.commit();
    return branch;
  } catch (err) {
    await t.rollback();
    throw err;
  }
};

/**
 * NEW-303 M2 (D10): approve one business. Needs a proof-of-premises
 * document and 3 or more photos, else 422 `business_requirements_missing` with `missing`. Builds the held first
 * branch (M1b) and marks the documents reviewed. Re-approving an approved business changes nothing.
 */
const approveBusiness = async (businessId, adminUserId, { beforeChange = null } = {}) => {
  const kyc = require('./business-kyc.service');
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Business not found', 404);
  if (kyc.isApproved(listing)) return listing;
  const tenant = await Tenant.findByPk(listing.organizationId, { attributes: ['id', 'ownerUserId'] });
  const missing = kyc.missingForApproval(listing);
  if (missing.length) {
    const err = createError('This business is missing what approval needs', 422, 'business_requirements_missing');
    err.details = { missing };
    throw err;
  }
  if (beforeChange) await beforeChange();

  const now = new Date();
  const reviewed = kyc.documentsOf(listing).map((d) => (d.status === 'REJECTED' ? d : { ...d, status: 'APPROVED', reviewedAt: d.reviewedAt || now.toISOString(), reviewedBy: d.reviewedBy || adminUserId }));
  const hasRegistration = reviewed.some((d) => d.documentType === 'BUSINESS_REGISTRATION' && d.status === 'APPROVED');
  const approval = {
    status: 'ACTIVE',
    kycStatus: 'APPROVED',
    kycDocumentsJson: reviewed,
    approvedAt: now,
    approvedBy: adminUserId,
    rejectionReason: null,
    rejectedAt: null,
    rejectedBy: null,
    ...(hasRegistration && !listing.verifiedAt && { verifiedAt: now, verifiedBy: adminUserId }),
  };
  const heldFirstBranch = !!listing.firstBranchDraft;
  if (heldFirstBranch) await buildHeldFirstBranch(listing, adminUserId, approval);
  else await listing.update(approval);
  await kyc.audit(adminUserId, 'business.approve', listing, { held: heldFirstBranch });
  reviewQueueEvents().publish({ kind: 'BUSINESS', change: 'approved', organizationId: listing.organizationId, businessId: listing.id, status: 'ACTIVE' });

  const hostUserId = listing.hostId || tenant?.ownerUserId;
  if (hostUserId) {
    notificationsService.createNotification({
      userId: hostUserId,
      role: 'host',
      type: 'business_approved',
      title: 'Business Approved! 🎉',
      message: `Your business "${listing.name}" has been approved.`,
      priority: 'high',
      deepLink: `/host/businesses/${listing.id}`,
      metadataJson: { event: 'business_updated', organizationId: listing.organizationId, businessId: listing.id, status: 'ACTIVE' },
    }).catch((err) => console.error('[approveBusiness] Notification error:', err.message));
  }
  return listing.reload();
};

/**
 * GET /admin/review-queue (A1 G1): one item per organization waiting for identity review and one per business
 * waiting for approval, with optional `kind` filter and pagination (`page`, `total`).
 */
const getReviewQueue = async ({ kind = null, page = 1, limit = 20, offset = 0 } = {}) => {
  if (kind && !['ORGANIZATION', 'BUSINESS'].includes(kind)) {
    throw createError('Invalid kind. Valid values: ORGANIZATION, BUSINESS', 400);
  }
  const [organizations, businesses] = await Promise.all([
    !kind || kind === 'ORGANIZATION'
      ? Tenant.findAll({
        where: { status: { [Op.in]: [TenantStatus.PENDING_REVIEW, TenantStatus.UNDER_REVIEW] } },
        attributes: ['id', 'organizationName', 'status', 'kycStatus', 'createdAt', 'updatedAt'],
        order: [['createdAt', 'ASC']],
      })
      : [],
    !kind || kind === 'BUSINESS'
      ? GymListing.findAll({
        where: { status: 'PENDING' },
        attributes: ['id', 'organizationId', 'name', 'status', 'kycStatus', 'kycSubmittedAt', 'createdAt'],
        order: [['createdAt', 'ASC']],
      })
      : [],
  ]);
  const items = [
    ...organizations.map((o) => ({
      kind: 'ORGANIZATION', organizationId: o.id, name: o.organizationName, status: o.status, kycStatus: o.kycStatus, submittedAt: o.updatedAt || o.createdAt,
    })),
    ...businesses.map((b) => ({
      kind: 'BUSINESS', organizationId: b.organizationId, businessId: b.id, name: b.name, status: b.status, kycStatus: b.kycStatus, submittedAt: b.kycSubmittedAt || b.createdAt,
    })),
  ].sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt));
  return { items: items.slice(offset, offset + limit), page, total: items.length };
};

const businessForAdmin = async (businessId) => {
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Business not found', 404);
  return listing;
};

const approveTenant = async (organizationId, adminUserId, { photosChecked = false } = {}) => {
  const actualTenantId = organizationId;
  // R-84 (NEW-158): the route requires the admin's photo check; the record is written once the
  // approval's own checks have passed, before anything changes.
  const recordPhotoCheck = () =>
    photosChecked ? require('./approval-photos.service').recordPhotosChecked(organizationId, adminUserId) : null;

  const tenant = await Tenant.findByPk(actualTenantId, {
    include: [{ model: User, as: 'owner', attributes: ['id', 'fullName', 'email'] }],
  });
  if (!tenant) throw createError('Tenant not found', 404);

  const approvableStatuses = [TenantStatus.PENDING_REVIEW, TenantStatus.UNDER_REVIEW, TenantStatus.REJECTED, TenantStatus.APPROVED];
  if (!approvableStatuses.includes(tenant.status)) {
    throw createError('Tenant is not in a reviewable state', 400);
  }

  // NEW-113: the first listing needs a real city (it used to default to city id 1).
  // Checked before anything changes, so a refused approval leaves the tenant as it was.
  if (!(await GymListing.count({ where: { organizationId: tenant.id } })) && !(await resolveTenantCityId(tenant))) {
    const err = createError('This gym has no known city. Set its city before approving.', 422);
    err.code = 'city_required';
    throw err;
  }

  // NEW-146: provisioning creates only the host's own plans, so the first approval needs one
  // that travellers can see (the same rule as submit, tenant.service.js). Checked before
  // anything changes.
  if (!(await GymListing.count({ where: { organizationId: tenant.id } }))) {
    const plans = require('./tenant.service').mainBranchPlans(tenant) || [];
    if (!plans.some((p) => p && p.name && p.price != null && p.isPublic !== false)) {
      const err = createError('This gym has no plan travellers can see. The host must add one before approval.', 422);
      err.code = 'visible_plan_required';
      throw err;
    }
  }

  await recordPhotoCheck();

  // Re-approving an APPROVED tenant is Resume (FLOW-02): the first approval's
  // record is kept.
  if (tenant.status !== TenantStatus.APPROVED) {
    await tenant.update({
      status: TenantStatus.APPROVED,
      approvedAt: new Date(),
      approvedBy: adminUserId,
      rejectedAt: null,
      rejectedBy: null,
      rejectionReason: null,
      kycStatus: KycStatus.APPROVED,
    });
  }
  // Record the intent to provision (only if nothing is recorded yet, so a
  // concurrent approve never rewinds a running provisioning's step).
  await Tenant.update(
    { provisioningState: PROVISIONING_REQUESTED },
    { where: { id: tenant.id, provisioningState: null } }
  );

  let run;
  try {
    run = await processTenantProvisioning(tenant.id);
  } catch (err) {
    console.error(`[approveTenant] Provisioning failed for tenant ${tenant.id}:`, err.message);
    throw createError(`Tenant approved, but database provisioning failed: ${err.message}. Re-approve to retry.`, 502);
  }

  await tenant.reload();
  const provisioning = provisioningSummary(tenant);

  // Another run is provisioning this tenant: report where it is, change nothing.
  if (run.inProgress || run.alreadyActive) return { tenant, provisioning };
  reviewQueueEvents().publish({ kind: 'ORGANIZATION', change: 'approved', organizationId: tenant.id, status: tenant.status });

  // Real-time notification to Gym Host that their organization is active (and first business awaits proof of premises)
  if (tenant.ownerUserId) {
    const firstBusiness = await GymListing.findOne({
      where: { organizationId: tenant.id },
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
      attributes: ['id', 'name', 'status', 'firstBranchDraft'],
    });
    const waitingForProof = Boolean(firstBusiness && firstBusiness.status === 'PENDING' && firstBusiness.firstBranchDraft);
    // NEW-320 / M2d: the first business enters the business review queue now.
    if (firstBusiness && firstBusiness.status === 'PENDING') {
      reviewQueueEvents().publish({ kind: 'BUSINESS', change: 'submitted', organizationId: tenant.id, businessId: firstBusiness.id, status: 'PENDING' });
    }
    notificationsService.createNotification({
      userId: tenant.ownerUserId,
      role: 'host',
      type: 'organization_approved',
      title: waitingForProof ? 'Organization Approved — Upload Proof of Premises' : 'Your Organization has been Approved! 🎉',
      message: waitingForProof
        ? `Congratulations! ${tenant.organizationName} has been approved. Your first business "${firstBusiness.name}" is waiting for proof of premises before it can go live.`
        : `Congratulations! ${tenant.organizationName} has been approved and is now active.`,
      priority: 'high',
      deepLink: waitingForProof ? `/host/businesses/${firstBusiness.id}/documents` : '/host/today',
      metadataJson: {
        event: 'organization_status_updated',
        organizationId: tenant.id,
        ...(waitingForProof && { businessId: firstBusiness.id }),
        status: tenant.status,
      },
    }).catch(err => console.error('[approveTenant] Notification error:', err.message));
  }

  return { tenant, provisioning };
};

// ── rejectTenant ──────────────────────────────────────────────────────────────
const rejectBusiness = async (businessId, adminUserId, reason) => {
  if (!reason || !reason.trim()) {
    throw createError('A rejection reason is required', 400);
  }
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Business not found', 404);

  const tenant = await Tenant.findByPk(listing.organizationId);
  if (tenant && tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING') {
    const TenantDbManager = require('../database/TenantDbManager');
    const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
    const { Branch } = tenantDb.models;
    const branches = await Branch.findAll({
      where: { businessId: listing.id, status: 'ACTIVE' },
    });
    const gymService = require('./gym.service');
    for (const branch of branches) {
      await gymService.deleteBranch(tenantDb, branch.id, adminUserId, {
        confirmBusinessDeletion: true,
      });
    }
  }

  await listing.update({
    status: 'REJECTED',
    kycStatus: 'REJECTED',
    rejectionReason: reason.trim(),
    rejectedAt: new Date(),
    rejectedBy: adminUserId,
  });

  const hostUserId = listing.hostId || tenant?.ownerUserId;
  if (hostUserId) {
    // NEW-319: the contract type (A2 H1 `business_rejected`, was `listing_rejected`), the business keys (§2) and
    // the reason, through the same in-app + realtime + push path as `organization_approved`.
    notificationsService.createNotification({
      userId: hostUserId,
      role: 'host',
      type: 'business_rejected',
      title: 'Business Not Approved',
      message: `Your business "${listing.name}" was not approved: ${reason.trim()}. Your branch capacity has been returned to your account.`,
      priority: 'high',
      deepLink: `/host/businesses/${listing.id}`,
      metadataJson: {
        event: 'business_updated', organizationId: listing.organizationId, businessId: listing.id, status: 'REJECTED', reason: reason.trim(), capacityReturned: true,
      },
    }).catch(err => console.error('[rejectBusiness] Notification error:', err.message));
  }
  reviewQueueEvents().publish({ kind: 'BUSINESS', change: 'rejected', organizationId: listing.organizationId, businessId: listing.id, status: 'REJECTED' });

  return { business: listing, capacityReturned: true };
};

const rejectTenant = async (organizationId, adminUserId, reason) => {
  const actualTenantId = organizationId;

  if (!reason || !reason.trim()) {
    throw createError('A rejection reason is required', 400);
  }


  const tenant = await Tenant.findByPk(actualTenantId, {
    include: [{ model: User, as: 'owner', attributes: ['id', 'fullName', 'email'] }],
  });
  if (!tenant) throw createError('Tenant not found', 404);

  const rejectableStatuses = [TenantStatus.PENDING_REVIEW, TenantStatus.UNDER_REVIEW, TenantStatus.APPROVED, TenantStatus.ACTIVE];
  if (!rejectableStatuses.includes(tenant.status)) {
    throw createError('Tenant cannot be rejected from its current status', 400);
  }

  // NEW-34: a provisioning run that holds a live lease keeps creating the database, listing and
  // branch; rejecting now would orphan them. The run stops by itself or its lease expires — reject then.
  if (provisioningSummary(tenant).inProgress) {
    const err = createError('Provisioning is still running for this tenant. Wait for it to stop, then reject.', 409);
    err.code = 'provisioning_in_progress';
    throw err;
  }

  await tenant.update({
    status: TenantStatus.REJECTED,
    rejectedAt: new Date(),
    rejectedBy: adminUserId,
    rejectionReason: reason.trim(),
    kycStatus: KycStatus.REJECTED,
  });
  // NEW-34: a rejected tenant's live listing must not stay ACTIVE (PENDING / REJECTED ones are left as they are).
  await GymListing.update({ status: 'INACTIVE' }, { where: { organizationId: tenant.id, status: 'ACTIVE' } });

  await safeRedisDel(`tenant:${actualTenantId}:connStr`);
  await TenantDbManager.release(actualTenantId).catch(() => {});

  // Notify the gym host — the rejection itself is already persisted above, so
  // a broken SMTP config must not surface as a failed request.
  if (tenant.owner) {
    try {
      await emailService.sendTenantRejectedEmail(
        tenant.owner.email,
        tenant.owner.fullName,
        tenant.organizationName,
        reason.trim()
      );
    } catch (err) {
      console.error(`[rejectTenant] Failed to send rejection email for tenant ${tenant.id}:`, err.message);
    }
  }

  if (tenant.ownerUserId) {
    notificationsService.createNotification({
      userId: tenant.ownerUserId,
      role: 'host',
      type: 'organization_rejected', // contract A2 H1 (NEW-323)
      title: 'Host Application Rejected',
      message: `Your organization ${tenant.firstBusinessName || tenant.organizationName} requires changes: ${reason.trim()}.`,
      priority: 'high',
      deepLink: '/host/profile',
      metadataJson: { event: 'organization_status_updated', organizationId: tenant.id, status: 'REJECTED', reason: reason.trim() },
    }).catch(err => console.error('[rejectTenant] Notification error:', err.message));
  }
  reviewQueueEvents().publish({ kind: 'ORGANIZATION', change: 'rejected', organizationId: tenant.id, status: 'REJECTED' });

  return { tenant };
};

// ── suspendTenant ─────────────────────────────────────────────────────────────
const suspendTenant = async (organizationId, adminUserId, reason) => {
  const tenant = await Tenant.findByPk(organizationId, {
    include: [{ model: User, as: 'owner', attributes: ['id', 'fullName', 'email'] }],
  });
  if (!tenant) throw createError('Tenant not found', 404);

  if (tenant.status !== TenantStatus.ACTIVE) {
    throw createError('Only active tenants can be suspended', 400);
  }

  if (!reason || !reason.trim()) {
    throw createError('A suspension reason is required', 400);
  }

  await tenant.update({ status: TenantStatus.SUSPENDED });
  await safeRedisDel(`tenant:${organizationId}:connStr`);
  await TenantDbManager.release(organizationId).catch(() => {});

  if (tenant.ownerUserId) {
    notificationsService.createNotification({
      userId: tenant.ownerUserId,
      role: 'host',
      type: 'organization_suspended', // contract A2 H1 (NEW-323)
      title: 'Gym Account Suspended',
      message: `Your gym organization has been suspended: ${reason.trim()}`,
      priority: 'high',
      deepLink: '/host/profile',
      metadataJson: { event: 'organization_status_updated', organizationId: tenant.id, status: 'SUSPENDED' },
    }).catch(err => console.error('[suspendTenant] Notification error:', err.message));
  }

  return { tenant };
};

// ── reactivateTenant ──────────────────────────────────────────────────────────
const reactivateTenant = async (organizationId, adminUserId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);

  if (tenant.status !== TenantStatus.SUSPENDED) {
    throw createError('Only suspended tenants can be reactivated', 400);
  }

  // Ensure tenant database schema is at latest version before reactivating (spec §6.5, Step 2.10)
  if (tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING') {
    const { decrypt } = require('../utils/crypto.utils');
    const { Sequelize } = require('sequelize');
    const connUrl = decrypt(tenant.connectionStringEncrypted);
    const tenantSeq = new Sequelize(connUrl, {
      dialect: 'mysql',
      logging: false,
      pool: { max: 2, min: 0, acquire: 20000, idle: 10000 },
      dialectOptions: { connectTimeout: 15000 },
    });
    try {
      await tenantSeq.authenticate();
      const { runTenantMigrations } = require('../database/tenant-migration-runner');
      await runTenantMigrations(tenantSeq, {
        organizationId: tenant.id,
        organizationCode: tenant.organizationCode,
        gymName: tenant.firstBusinessName,
      });
      console.log(`[reactivateTenant] Tenant migrations applied to latest version for '${tenant.firstBusinessName}' (${tenant.id})`);
    } finally {
      await tenantSeq.close().catch(() => {});
    }
  }

  await tenant.update({ status: TenantStatus.ACTIVE });
  await safeRedisDel(`tenant:${organizationId}:connStr`);

  if (tenant.ownerUserId) {
    notificationsService.createNotification({
      userId: tenant.ownerUserId,
      role: 'host',
      type: 'organization_reactivated', // contract A3 J1 (NEW-323)
      title: 'Gym Account Reactivated! 🎉',
      message: 'Your gym organization has been reactivated.',
      priority: 'high',
      deepLink: '/host/today',
      metadataJson: { event: 'organization_status_updated', organizationId: tenant.id, status: 'ACTIVE' },
    }).catch(err => console.error('[reactivateTenant] Notification error:', err.message));
  }

  return { tenant };
};

// ── helpers ───────────────────────────────────────────────────────────────────
const _getTenantDb = async (organizationId) => {
  const actualTenantId = organizationId;
  const tenant = await Tenant.findByPk(actualTenantId, {
    attributes: ['id', 'connectionStringEncrypted', 'status'],
  });
  if (!tenant) throw createError('Tenant not found', 404);
  if (!tenant.connectionStringEncrypted) throw createError('Tenant database is not provisioned yet', 422);
  return TenantDbManager.getConnection(actualTenantId, tenant.connectionStringEncrypted);
};

// ── getTenantCapacityAudit (admin) ───────────────────────────────────────────
/**
 * Read-only capacity integrity report for one tenant — "are this host's
 * branch numbers actually correct, and does the audit trail agree?"
 *
 * Capacity is a property of the
 * subscription, which is tenant-wide — there is no such thing as one
 * organization's own plan, and reporting per-listing here would invent one.
 */
const getTenantCapacityAudit = async (organizationId) => {
  const actualTenantId = organizationId;
  const subscriptionQuotaService = require('./subscription-quota.service');

  let tenantDb = null;
  try {
    tenantDb = await _getTenantDb(actualTenantId);
  } catch (err) {
    // An unprovisioned tenant has no branches to count — the ledger half of
    // the audit is still meaningful, so report what we can rather than 500.
    tenantDb = null;
  }

  const audit = await subscriptionQuotaService.auditCapacity(actualTenantId, tenantDb);
  return { audit };
};

// ── getTenantBranches (admin) ─────────────────────────────────────────────────
const getTenantBranches = async (organizationId) => {
  const actualTenantId = organizationId;
  const { models } = await _getTenantDb(organizationId);

  const where = {};

  const branches = await models.Branch.findAll({
    where,
    include: [{ model: models.Gym, as: 'gym', attributes: ['id', 'name'] }],
    order: [['createdAt', 'DESC']],
  });
  // NEW-265 (R-109 F7): the admin sees a branch's pending or rejected request instead of an empty area.
  return { branches: await areaRequests.withPendingAreas('branch', actualTenantId, branches) };
};

// ── updateTenantBranchStatus (admin) ─────────────────────────────────────────
// Was a raw `branch.update({ status })` — found during a final capacity-path
// audit to be a live, callable bypass of every rule the rest of the branch
// lifecycle now enforces: no capacity check on reactivation (could push a
// tenant over maxBranches), no reservedSlots credit on deactivation (the
// capacity silently vanishes instead of coming back as a buildable slot),
// none of deleteBranch's cascade (member subscriptions, staff, plans left
// untouched), and no capacity_events row. Delegates to the same
// gymService.deleteBranch/restoreBranch every other deactivate/reactivate
// path already goes through, so this admin action gets the exact same
// guarantees instead of a second, ungoverned copy of the logic.
// ── suspendTenantBranch (admin disable for policy reasons) ───────────────────
// CAP-04: Admin disabling for policy reasons is a distinct concept from
// host/admin deletion. It flags adminSuspended: true, hides the branch from
// public discovery, and logs an audit trail, while leaving the tenant's capacity
// completely unchanged (does NOT decrement usage or credit reservedSlots).
const suspendTenantBranch = async (organizationId, branchId, reason, adminUserId) => {
  const tenantDb = await _getTenantDb(organizationId);
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const beforeState = {
    adminSuspended: !!branch.adminSuspended,
    adminSuspendedReason: branch.adminSuspendedReason || null,
    travelerVisibilityStatus: branch.travelerVisibilityStatus,
    status: branch.status,
  };

  const trimReason = reason ? String(reason).trim() : 'Suspended by administrator for policy reasons';

  await branch.update({
    adminSuspended: true,
    adminSuspendedReason: trimReason,
    adminSuspendedAt: new Date(),
    adminSuspendedBy: adminUserId || null,
    travelerVisibilityStatus: 'deactivated',
  });

  // 1. Audit trail in tenant DB AuditLog
  const { AuditLog, BranchVisibilityHistory } = tenantDb.models;
  if (AuditLog) {
    await AuditLog.create({
      branchId: branch.id,
      actorUserId: adminUserId,
      actorRoleKey: 'PLATFORM_ADMIN',
      action: 'branch.admin_suspend',
      targetType: 'branch',
      targetId: branch.id,
      beforeState,
      afterState: {
        adminSuspended: true,
        adminSuspendedReason: trimReason,
        travelerVisibilityStatus: 'deactivated',
        status: branch.status,
      },
    }).catch(() => {});
  }

  // 2. Audit trail in BranchVisibilityHistory
  if (BranchVisibilityHistory) {
    await BranchVisibilityHistory.create({
      branchId: branch.id,
      status: 'deactivated',
      reason: trimReason,
      changedBy: adminUserId,
      changedAt: new Date(),
    }).catch(() => {});
  }

  // 3. Notify the host
  try {
    const actualTenantId = organizationId;
    const tenant = await Tenant.findByPk(actualTenantId);
    if (tenant && tenant.ownerUserId) {
      const notificationsService = require('./notifications.service');
      notificationsService.createNotification({
        userId: tenant.ownerUserId,
        role: 'host',
        type: 'branch_suspended',
        title: 'Branch Suspended by Administrator',
        message: `Your branch "${branch.branchName}" has been suspended for policy reasons: ${trimReason}`,
        priority: 'high',
        deepLink: '/host/branches',
        metadataJson: { event: 'branch_suspended', branchId: branch.id, reason: trimReason },
      }).catch(() => {});
    }
  } catch (_) { /* ignored on purpose */ }

  return { branch };
};

// ── unsuspendTenantBranch (admin enable) ───────────────────────────────────────
const unsuspendTenantBranch = async (organizationId, branchId, adminUserId) => {
  const tenantDb = await _getTenantDb(organizationId);
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const beforeState = {
    adminSuspended: !!branch.adminSuspended,
    adminSuspendedReason: branch.adminSuspendedReason || null,
    travelerVisibilityStatus: branch.travelerVisibilityStatus,
    status: branch.status,
  };

  await branch.update({
    adminSuspended: false,
    adminSuspendedReason: null,
    adminSuspendedAt: null,
    adminSuspendedBy: null,
  });

  const { AuditLog } = tenantDb.models;
  if (AuditLog) {
    await AuditLog.create({
      branchId: branch.id,
      actorUserId: adminUserId,
      actorRoleKey: 'PLATFORM_ADMIN',
      action: 'branch.admin_unsuspend',
      targetType: 'branch',
      targetId: branch.id,
      beforeState,
      afterState: {
        adminSuspended: false,
        status: branch.status,
      },
    }).catch(() => {});
  }

  return { branch };
};

// ── deleteTenantBranch (admin delete calling deleteBranch) ───────────────────
const deleteTenantBranch = async (organizationId, branchId, adminUserId, { confirmBusinessDeletion = false } = {}) => {
  const tenantDb = await _getTenantDb(organizationId);
  const gymService = require('./gym.service');
  await gymService.deleteBranch(tenantDb, branchId, adminUserId, { confirmBusinessDeletion });
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  return { branch };
};

// ── updateTenantBranchStatus (admin) ─────────────────────────────────────────
// Delegates to deleteTenantBranch (for INACTIVE), restoreBranch / unsuspend (for ACTIVE),
// or suspendTenantBranch (for SUSPENDED). Never writes status directly.
const updateTenantBranchStatus = async (organizationId, branchId, status, adminUserId, reason = null) => {
  const actualTenantId = organizationId;
  const tenantDb = await _getTenantDb(organizationId);
  const gymService = require('./gym.service');

  if (status === 'SUSPENDED') {
    return await suspendTenantBranch(organizationId, branchId, reason, adminUserId);
  } else if (status === 'INACTIVE') {
    return await deleteTenantBranch(organizationId, branchId, adminUserId, { confirmBusinessDeletion: true });
  } else if (status === 'ACTIVE') {
    const branch = await tenantDb.models.Branch.findByPk(branchId);
    if (!branch) throw createError('Branch not found', 404);

    if (branch.adminSuspended) {
      await unsuspendTenantBranch(organizationId, branchId, adminUserId);
    }
    if (branch.status === 'INACTIVE') {
      await gymService.restoreBranch(tenantDb, actualTenantId, branchId, adminUserId);
    }
    await branch.reload();
    return { branch };
  } else {
    throw createError('status must be ACTIVE, INACTIVE, or SUSPENDED', 400);
  }
};

// ── getTenantMembers (admin) ──────────────────────────────────────────────────
const getTenantMembers = async (organizationId, { page = 1, limit = 20 } = {}) => {
  const offset = (page - 1) * limit;
  const { models } = await _getTenantDb(organizationId);

  const { count, rows: subscriptions } = await models.MemberSubscription.findAndCountAll({
    include: [
      { model: models.MembershipPlan, as: 'plan', attributes: ['id', 'name', 'durationType', 'durationValue'] },
      { model: models.Branch, as: 'branch', attributes: ['id', 'branchName'] },
    ],
    order: [['subscribedAt', 'DESC']],
    limit,
    offset,
    distinct: true,
  });

  // Resolve platform user details for all unique userIds
  const userIds = [...new Set(subscriptions.map((s) => s.userId))];
  const users = userIds.length
    ? await User.findAll({ where: { id: userIds }, attributes: ['id', 'fullName', 'email', 'phone', 'status', 'profileImageUrl'] })
    : [];
  const userMap = Object.fromEntries(users.map((u) => [u.id, u]));

  // SEC-17: e-mail and phone are masked by default; the full values come from revealTenantMemberContact,
  // which writes an audit row.
  const members = subscriptions.map((s) => {
    const u = userMap[s.userId];
    return {
      ...s.toJSON(),
      user: u
        ? { ...u.toJSON(), email: maskEmail(u.email), phone: maskPhone(u.phone), contactMasked: true }
        : null,
    };
  });

  return { members, pagination: buildPagination(count, page, limit) };
};

// ── revealTenantMemberContact (admin, audited) ────────────────────────────────
/**
 * The full e-mail and phone of one member of a tenant, for a platform admin who needs them.
 * The audit row is written BEFORE anything is returned: if it cannot be written, nothing is revealed.
 * The row holds ids, the field names and the admin's reason, never the values.
 */
const revealTenantMemberContact = async (organizationId, memberUserId, { adminUserId, reason } = {}) => {
  const actualTenantId = organizationId;
  if (!/^[0-9a-f-]{36}$/i.test(String(memberUserId))) throw createError('Member not found in this tenant', 404);
  const { models } = await _getTenantDb(organizationId);

  // Only people who belong to this tenant: the route is not a way to look up any user.
  const membership = await models.MemberSubscription.findOne({ where: { userId: memberUserId }, attributes: ['id'] });
  const user = membership
    ? await User.findByPk(memberUserId, { attributes: ['id', 'email', 'phone'] })
    : null;
  if (!user) throw createError('Member not found in this tenant', 404);

  const cleanReason = typeof reason === 'string'
    ? [...reason].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? ' ' : c)).join('').trim().slice(0, 200)
    : '';
  try {
    await PlatformAuditLog.create({
      actorUserId: adminUserId || null,
      action: 'admin.member_contact_revealed',
      targetType: 'user',
      targetId: user.id,
      details: { organizationId: actualTenantId, fields: ['email', 'phone'], ...(cleanReason && { reason: cleanReason }) },
      createdAt: new Date(),
    });
  } catch (err) {
    console.error('[Admin:Audit] Could not record member contact reveal:', err.message);
    throw createError('Could not record the audit entry, so the contact details were not revealed', 500);
  }

  return { userId: user.id, email: user.email, phone: user.phone };
};

// ── getTenantMembershipPlans (admin) ──────────────────────────────────────────
const getTenantMembershipPlans = async (organizationId) => {
  const tenantDb = await _getTenantDb(organizationId);
  const { models } = tenantDb;
  const plans = await models.MembershipPlan.findAll({
    include: [{ model: models.Branch, as: 'branch', attributes: ['id', 'branchName'] }],
    order: [['createdAt', 'DESC']],
  });
  // P9b (R-80, BUG-09): the admin Plans tab shows each plan in its branch's currency, as every other plan payload.
  await require('./membership-plan.service').withCurrency(tenantDb, plans);
  return { plans };
};

// ── uploadTenantLogo ──────────────────────────────────────────────────────────
const uploadTenantLogo = async (organizationId, fileBuffer, mimetype) => {
  const storageService = require('./storage.service');
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);
  if (tenant.logoUrl) await storageService.deleteImage(tenant.logoUrl).catch(() => {});
  const logoUrl = await storageService.uploadImage(fileBuffer, mimetype, 'tenants/logos', `tenant-${organizationId}`);
  await tenant.update({ logoUrl });
  // Sync to gym listing if it exists
  const { GymListing: GL } = require('../models/platform');
  await GL.update({ logoUrl }, { where: { organizationId } });
  return { logoUrl };
};

// ── uploadTenantCover ─────────────────────────────────────────────────────────
/**
 * NEW-318: a cover is often one of the branch photos (Become a Host and Add Business send the first photo as the
 * cover). Replacing or dropping the cover deletes the old file only when the cover upload made it (its own
 * folder); a branch photo stays, else the branch shows a broken first photo. (Deleting a whole pending
 * application, `deleteTenant`, still deletes its cover: nothing else uses it.)
 */
const ownCoverFile = (url, folder) => typeof url === 'string' && url.includes(`/${folder}/`);

const uploadTenantCover = async (organizationId, fileBuffer, mimetype) => {
  const storageService = require('./storage.service');
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);
  if (ownCoverFile(tenant.coverImageUrl, 'tenants/covers')) await storageService.deleteImage(tenant.coverImageUrl).catch(() => {});
  const coverImageUrl = await storageService.uploadImage(fileBuffer, mimetype, 'tenants/covers', `tenant-${organizationId}`);
  await tenant.update({ coverImageUrl });
  const { GymListing: GL } = require('../models/platform');
  await GL.update({ coverImageUrl }, { where: { organizationId } });
  return { coverImageUrl };
};

// ── getTenantSubscriptions ────────────────────────────────────────────────────
const getTenantSubscriptions = async (organizationId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);

  const subscriptions = await TenantSubscription.findAll({
    where: { organizationId },
    include: [{ model: PlatformPackage, as: 'package', attributes: ['id', 'name', 'price', 'billingCycle', 'maxBranches', 'maxTrainers', 'maxMembers'] }],
    order: [['createdAt', 'DESC']],
  });
  return { subscriptions };
};

// ── assignTenantSubscription ──────────────────────────────────────────────────
const assignTenantSubscription = async (organizationId, { packageId, startDate, billingCycle, amount, autoRenew, createInvoice }, adminUserId) => {
  const tenant = await Tenant.findByPk(organizationId, {
    include: [{ model: User, as: 'owner', attributes: ['id', 'fullName', 'email'] }],
  });
  if (!tenant) throw createError('Tenant not found', 404);

  const pkg = await PlatformPackage.findByPk(packageId);
  if (!pkg) throw createError('Package not found', 404);

  // INTENTIONAL PRODUCT RULE — same as host.controller.js#upgradeSubscription's
  // guard: this legacy manual/PlatformPackage path has no concept of
  // reservedSlots or overQuotaCount and is NOT unified with the IAP
  // reconciliation workflow, only kept from colliding with it. Unlike that
  // endpoint, this one doesn't even cancel the tenant's existing ACTIVE
  // subscription first, so assigning one to a tenant already on a
  // store-verified plan would leave two simultaneously "ACTIVE" rows and
  // silently strand their reservedSlots. Blocked outright; a genuine
  // IAP-to-manual transition needs its own deliberate, explicitly-reconciled
  // admin operation, not a side effect of this form.
  const subscriptionQuotaService = require('./subscription-quota.service');
  const existingActiveSub = await subscriptionQuotaService.getActiveSubscription(organizationId);
  if (existingActiveSub && existingActiveSub.branchCount != null) {
    const err = createError(
      'This tenant has an active store-verified (IAP) subscription — assigning a manual package would conflict with it. Resolve that first.',
      409
    );
    err.code = 'iap_subscription_active';
    throw err;
  }

  const cycle = billingCycle || pkg.billingCycle || 'MONTHLY';
  const start = startDate ? new Date(startDate) : new Date();
  let end = new Date(start);
  if (cycle === 'MONTHLY') end.setMonth(end.getMonth() + 1);
  else if (cycle === 'QUARTERLY') end.setMonth(end.getMonth() + 3);
  else if (cycle === 'YEARLY') end.setFullYear(end.getFullYear() + 1);

  const subscriptionAmount = amount ?? pkg.price;

  const subscription = await TenantSubscription.create({
    organizationId,
    platformPackageId: packageId,
    startDate: start.toISOString().split('T')[0],
    endDate: end.toISOString().split('T')[0],
    amount: subscriptionAmount,
    billingCycle: cycle,
    status: 'ACTIVE',
    autoRenew: autoRenew !== false,
    paymentStatus: 'PENDING',
  });

  // Update tenant's selected package; reactivate if auto-suspended due to subscription expiry
  const wasAutoSuspended = tenant.status === 'SUSPENDED';
  await tenant.update({
    selectedPackageId: packageId,
    ...(wasAutoSuspended ? { status: 'ACTIVE' } : {}),
  });

  if (wasAutoSuspended) {
    // Restore the gym listing visibility
    await GymListing.update(
      { status: 'ACTIVE' },
      { where: { organizationId, status: 'INACTIVE' } }
    );
    // Send reactivation email
    const owner = tenant.owner;
    if (owner) {
      emailService.sendTenantAccountReactivatedEmail(owner.email, owner.fullName, {
        organizationName: tenant.organizationName,
        packageName: pkg.name,
        endDate: end.toISOString().split('T')[0],
      }).catch((err) => console.error('[assignTenantSubscription] reactivation email failed:', err.message));
    }
  }

  let invoice = null;
  if (createInvoice) {
    const invoiceNo = `INV-${Date.now().toString(36).toUpperCase()}`;
    invoice = await PlatformInvoice.create({
      organizationId,
      organizationSubscriptionId: subscription.id,
      invoiceNo,
      description: `${pkg.name} — ${cycle.toLowerCase()} subscription`,
      subtotal: subscriptionAmount,
      taxAmount: 0,
      totalAmount: subscriptionAmount,
      status: 'ISSUED',
      dueDate: start.toISOString().split('T')[0],
      createdBy: adminUserId,
    });
  }

  return { subscription, invoice };
};

// ── revokeTenantSubscription ──────────────────────────────────────────────────
// INTENTIONAL PRODUCT RULE, not an oversight: revoking never touches
// reservedSlots or any real Branch. The tenant's branch-count entitlement
// simply drops to the legacy default (1) going forward — resolveMaxBranches
// falls through once no ACTIVE subscription remains — so new consumption
// (createBranch, restoreBranch) is naturally blocked without this function
// having to compute or trim anything itself. Real branches are NEVER
// auto-deleted or deactivated by a revoke, and reservedSlots are NEVER
// stripped, even though this is a punitive admin action: capacity the host
// already paid for is not destroyed by revocation, matching the same "never
// touch what already exists" rule reconcileCapacity enforces for a plain
// downgrade (see subscription-quota.service.js#reconcileCapacity). If a
// genuine "claw back paid capacity" admin action is ever needed, it should
// be its own explicit, deliberate operation — not a side effect of revoke.
const revokeTenantSubscription = async (organizationId, subscriptionId) => {
  const sub = await TenantSubscription.findOne({ where: { id: subscriptionId, organizationId } });
  if (!sub) throw createError('Subscription not found', 404);
  if (sub.status === 'CANCELLED') throw createError('Subscription is already cancelled', 400);

  await sub.update({ status: 'CANCELLED', autoRenew: false });

  // Cancel any open invoices linked to this subscription
  await PlatformInvoice.update(
    { status: 'CANCELLED' },
    { where: { organizationSubscriptionId: subscriptionId, status: ['DRAFT', 'ISSUED'] } }
  );

  return { subscription: sub };
};

// ── getTenantInvoices ─────────────────────────────────────────────────────────
const getTenantInvoices = async (organizationId, { page = 1, limit = 20 } = {}) => {
  const offset = (page - 1) * limit;
  const { count, rows } = await PlatformInvoice.findAndCountAll({
    where: { organizationId },
    include: [
      { model: TenantSubscription, as: 'subscription', attributes: ['id', 'billingCycle', 'startDate', 'endDate'], include: [{ model: PlatformPackage, as: 'package', attributes: ['id', 'name'] }] },
    ],
    order: [['createdAt', 'DESC']],
    limit,
    offset,
    distinct: true,
  });
  return { invoices: rows, pagination: buildPagination(count, page, limit) };
};

// ── createTenantInvoice ───────────────────────────────────────────────────────
const createTenantInvoice = async (organizationId, { organizationSubscriptionId, description, subtotal, taxAmount, dueDate, notes, status }, adminUserId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);

  const tax = taxAmount ?? 0;
  const total = Number(subtotal) + Number(tax);
  const invoiceNo = `INV-${Date.now().toString(36).toUpperCase()}`;

  const invoice = await PlatformInvoice.create({
    organizationId,
    organizationSubscriptionId: organizationSubscriptionId || null,
    invoiceNo,
    description: description || null,
    subtotal,
    taxAmount: tax,
    totalAmount: total,
    status: status || 'ISSUED',
    dueDate: dueDate || null,
    notes: notes || null,
    createdBy: adminUserId,
  });

  return { invoice };
};

// ── updateTenantInvoice ───────────────────────────────────────────────────────
const updateTenantInvoice = async (organizationId, invoiceId, { status, paidAt, notes, dueDate }) => {
  const invoice = await PlatformInvoice.findOne({ where: { id: invoiceId, organizationId } });
  if (!invoice) throw createError('Invoice not found', 404);

  const patch = {};
  if (status) patch.status = status;
  if (status === 'PAID' && !invoice.paidAt) patch.paidAt = paidAt || new Date();
  if (notes !== undefined) patch.notes = notes;
  if (dueDate !== undefined) patch.dueDate = dueDate;

  await invoice.update(patch);
  return { invoice };
};

// ── deleteTenant ──────────────────────────────────────────────────────────────
const deleteTenant = async (organizationId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);

  const deletableStatuses = ['PENDING_REVIEW', 'UNDER_REVIEW', 'APPROVED', 'REJECTED'];
  if (!deletableStatuses.includes(tenant.status)) {
    throw createError('Only pending, under-review, approved (not yet active), or rejected tenants can be deleted. Suspend the tenant first.', 409);
  }

  // Clean up logo/cover images from R2
  const storageService = require('./storage.service');
  if (tenant.logoUrl) await storageService.deleteImage(tenant.logoUrl).catch(() => {});
  if (tenant.coverImageUrl) await storageService.deleteImage(tenant.coverImageUrl).catch(() => {});

  // Remove linked GymListing if any
  await GymListing.destroy({ where: { organizationId } });

  // Cascade delete subscriptions and invoices
  await TenantSubscription.destroy({ where: { organizationId } });
  await PlatformInvoice.destroy({ where: { organizationId } });

  await tenant.destroy();
};

// ── getPlatformStats ──────────────────────────────────────────────────────────
const getPlatformStats = async () => {
  const today = new Date();
  const twoDaysFromNow = new Date(today);
  twoDaysFromNow.setDate(twoDaysFromNow.getDate() + 2);

  const [
    totalTenants,
    activeTenants,
    pendingApprovals,
    suspendedTenants,
    totalMembers,
    activeSubscriptions,
    expiredSubscriptions,
    expiringInTwoDays,
    totalRevenue,
  ] = await Promise.all([
    Tenant.count(),
    Tenant.count({ where: { status: 'ACTIVE' } }),
    Tenant.count({ where: { status: { [Op.in]: ['PENDING_REVIEW', 'UNDER_REVIEW'] } } }),
    Tenant.count({ where: { status: 'SUSPENDED' } }),
    UserGymMembership.count({ where: { status: 'ACTIVE' } }),
    TenantSubscription.count({ where: { status: 'ACTIVE' } }),
    TenantSubscription.count({ where: { status: 'EXPIRED' } }),
    TenantSubscription.count({
      where: {
        status: 'ACTIVE',
        endDate: { [Op.between]: [today.toISOString().split('T')[0], twoDaysFromNow.toISOString().split('T')[0]] },
      },
    }),
    PlatformInvoice.sum('totalAmount', { where: { status: 'PAID' } }),
  ]);

  return {
    totalTenants,
    activeTenants,
    pendingApprovals,
    suspendedTenants,
    totalMembers,
    activeSubscriptions,
    expiredSubscriptions,
    expiringInTwoDays,
    totalRevenue: totalRevenue ?? 0,
  };
};

// ── getPlatformAnalytics ──────────────────────────────────────────────────────
const getPlatformAnalytics = async (period = 'year') => {
  const now = new Date();
  const year = now.getFullYear();

  // Monthly tenant registrations for current year
  const tenantGrowthRaw = await Tenant.findAll({
    attributes: [
      [fn('MONTH', col('created_at')), 'month'],
      [fn('COUNT', col('id')), 'count'],
    ],
    where: {
      createdAt: {
        [Op.between]: [new Date(`${year}-01-01`), new Date(`${year}-12-31 23:59:59`)],
      },
    },
    group: [fn('MONTH', col('created_at'))],
    order: [[fn('MONTH', col('created_at')), 'ASC']],
    raw: true,
  });

  // Monthly member registrations for current year
  const memberGrowthRaw = await UserGymMembership.findAll({
    attributes: [
      [fn('MONTH', col('created_at')), 'month'],
      [fn('COUNT', col('id')), 'count'],
    ],
    where: {
      createdAt: {
        [Op.between]: [new Date(`${year}-01-01`), new Date(`${year}-12-31 23:59:59`)],
      },
    },
    group: [fn('MONTH', col('created_at'))],
    order: [[fn('MONTH', col('created_at')), 'ASC']],
    raw: true,
  });

  // City distribution — tenants per city
  const cityDistRaw = await Tenant.findAll({
    attributes: [
      'cityId',
      [fn('COUNT', col('Tenant.id')), 'tenants'],
    ],
    include: [{ model: City, as: 'city', attributes: ['name'] }],
    where: { cityId: { [Op.ne]: null } },
    group: ['cityId', 'city.id'],
    order: [[fn('COUNT', col('Tenant.id')), 'DESC']],
    limit: 8,
    raw: true,
  });

  // Monthly revenue from paid invoices
  const revenueRaw = await PlatformInvoice.findAll({
    attributes: [
      [fn('MONTH', col('paid_at')), 'month'],
      [fn('SUM', col('total_amount')), 'revenue'],
    ],
    where: {
      status: 'PAID',
      paidAt: {
        [Op.between]: [new Date(`${year}-01-01`), new Date(`${year}-12-31 23:59:59`)],
      },
    },
    group: [fn('MONTH', col('paid_at'))],
    order: [[fn('MONTH', col('paid_at')), 'ASC']],
    raw: true,
  });

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  // Build 12-slot arrays (index = month - 1)
  const tenantsByMonth = new Array(12).fill(0);
  tenantGrowthRaw.forEach((r) => { tenantsByMonth[Number(r.month) - 1] = Number(r.count); });

  const membersByMonth = new Array(12).fill(0);
  memberGrowthRaw.forEach((r) => { membersByMonth[Number(r.month) - 1] = Number(r.count); });

  const revenueByMonth = new Array(12).fill(0);
  revenueRaw.forEach((r) => { revenueByMonth[Number(r.month) - 1] = Number(r.revenue); });

  // Cumulative tenant growth
  let cumTenants = 0;
  const tenantGrowth = MONTHS.map((month, i) => {
    cumTenants += tenantsByMonth[i];
    return { month, tenants: cumTenants };
  });

  // Cumulative member growth
  let cumMembers = 0;
  const memberGrowth = MONTHS.map((month, i) => {
    cumMembers += membersByMonth[i];
    return { month, members: cumMembers };
  });

  const monthlyRevenue = MONTHS.map((month, i) => ({
    month,
    revenue: revenueByMonth[i],
  }));

  // City distribution
  const cityDistribution = cityDistRaw.map((r) => ({
    city: r['city.name'] || 'Unknown',
    tenants: Number(r.tenants),
  }));

  return { tenantGrowth, memberGrowth, monthlyRevenue, cityDistribution, year };
};

// ── GymListing management ─────────────────────────────────────────────────────

const _getListingIncludes = () => [
  { model: City, as: 'city', attributes: ['id', 'name'] },
  { model: Area, as: 'area', attributes: ['id', 'name'] },
];

const getGymListing = async (businessId) => {
  const listing = await GymListing.findByPk(businessId, { include: _getListingIncludes() });
  if (!listing) throw createError('Gym listing not found', 404);
  // NEW-265 (R-109 F7): the listing's pending or rejected area request.
  const [gymListing] = await areaRequests.withPendingAreas('business', listing.organizationId, [listing]);
  return { gymListing };
};

const createGymListing = async (organizationId, data) => {
  const actualTenantId = organizationId;
  const existing = await GymListing.findOne({ where: { organizationId: actualTenantId }, order: [['createdAt', 'ASC'], ['id', 'ASC']] });
  if (existing) throw createError('Gym listing already exists for this tenant', 409);

  const tenant = await Tenant.findByPk(actualTenantId);
  if (!tenant) throw createError('Tenant not found', 404);
  await assertAreaInCity({ cityId: data.cityId || tenant.cityId, areaId: data.areaId }); // NEW-259

  const listing = await GymListing.create({
    organizationId: actualTenantId,
    name: data.name || tenant.organizationName,
    description: data.description || null,
    genderType: data.genderType || 'MIXED',
    contactPhone: data.contactPhone || null,
    website: data.website || null,
    cityId: data.cityId || tenant.cityId,
    areaId: data.areaId || null,
    latitude: data.latitude || null,
    longitude: data.longitude || null,
    facilitiesJson: data.facilitiesJson || null,
    isFeatured: false,
    status: 'ACTIVE',
    // NEW-303 M2: a business an administrator creates is approved by that act.
    kycStatus: 'APPROVED',
    approvedAt: new Date(),
  });

  const full = await GymListing.findByPk(listing.id, { include: _getListingIncludes() });
  return { gymListing: full };
};

const updateGymListing = async (businessId, data) => {
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Gym listing not found', 404);
  if (data.cityId !== undefined || data.areaId !== undefined) { // NEW-259
    await assertAreaInCity({
      cityId: data.cityId !== undefined ? data.cityId : listing.cityId,
      areaId: data.areaId !== undefined ? data.areaId : listing.areaId,
    });
  }

  const fields = ['name', 'description', 'genderType', 'contactPhone', 'website', 'cityId', 'areaId', 'latitude', 'longitude', 'facilitiesJson', 'isFeatured', 'status'];
  fields.forEach((f) => { if (data[f] !== undefined) listing[f] = data[f]; });
  // NEW-265 (R-109 F7): admins pick real areas only; saving one (or clearing it) drops the listing's request.
  if (data.areaId !== undefined) {
    listing.areaStatus = null;
    listing.areaRequestId = null;
  }
  await listing.save();
  if (data.areaId !== undefined) await areaRequests.removeLink({ target: 'business', organizationId: listing.organizationId, targetId: listing.id });

  const full = await GymListing.findByPk(listing.id, { include: _getListingIncludes() });
  return { gymListing: full };
};

const uploadGymListingLogo = async (businessId, fileBuffer, mimetype) => {
  const storageService = require('./storage.service');
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Gym listing not found', 404);

  if (listing.logoUrl) await storageService.deleteImage(listing.logoUrl).catch(() => {});
  const logoUrl = await storageService.uploadImage(fileBuffer, mimetype, 'gym-listings/logos', `listing-${listing.id}`);
  await listing.update({ logoUrl });
  return { logoUrl };
};

const uploadGymListingCover = async (businessId, fileBuffer, mimetype) => {
  const storageService = require('./storage.service');
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Gym listing not found', 404);

  if (ownCoverFile(listing.coverImageUrl, 'gym-listings/covers')) await storageService.deleteImage(listing.coverImageUrl).catch(() => {});
  const coverImageUrl = await storageService.uploadImage(fileBuffer, mimetype, 'gym-listings/covers', `listing-${listing.id}`);
  await listing.update({ coverImageUrl });
  return { coverImageUrl };
};

const uploadGymListingImages = async (businessId, files) => {
  const storageService = require('./storage.service');
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Gym listing not found', 404);

  const newUrls = await storageService.uploadImages(files, `gym-listings/${listing.id}/images`);
  const existing = Array.isArray(listing.imagesJson) ? listing.imagesJson : [];
  await listing.update({ imagesJson: [...existing, ...newUrls] });
  return { images: listing.imagesJson };
};

const deleteGymListingImage = async (businessId, imageUrl) => {
  const storageService = require('./storage.service');
  const listing = await GymListing.findByPk(businessId);
  if (!listing) throw createError('Gym listing not found', 404);

  await storageService.deleteImage(imageUrl).catch(() => {});
  const existing = Array.isArray(listing.imagesJson) ? listing.imagesJson : [];
  await listing.update({ imagesJson: existing.filter((u) => u !== imageUrl) });
  return null;
};

// ── Admin branch management ───────────────────────────────────────────────────

// CAP-03: Every branch creator must use createBranch. Admin branch
// creation delegates directly to gymService.createBranch, ensuring uniform
// capacity enforcement, reservedSlots consumption, and CapacityEvent audit logging.
const createAdminTenantBranch = async (organizationId, data, adminUserId) => {
  const actualTenantId = organizationId;
  const tenant = await Tenant.findByPk(actualTenantId, { attributes: ['id', 'connectionStringEncrypted', 'status'] });
  if (!tenant) throw createError('Tenant not found', 404);
  if (tenant.status !== 'ACTIVE') throw createError('Tenant must be active to manage branches', 400);

  const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const gymService = require('./gym.service');

  // NEW-265 (R-109 F7): administrators pick real areas only; an area request is never taken here.
  const adminData = { ...data };
  delete adminData.areaRequestId;
  const { branch } = await gymService.createBranch(
    tenantDb,
    actualTenantId,
    {
      ...adminData,
      businessId: data.businessId,
    },
    adminUserId,
    {
      actorType: 'ADMIN',
      allowNoPlan: true, // NEW-146: the host adds the plans; none is invented
      reason: `Branch "${data.branchName}" created by admin`,
    }
  );

  return { branch };
};

const updateAdminTenantBranch = async (organizationId, branchId, data, adminUserId) => {
  const actualTenantId = organizationId;
  const tenant = await Tenant.findByPk(actualTenantId, { attributes: ['id', 'connectionStringEncrypted', 'status'] });
  if (!tenant) throw createError('Tenant not found', 404);

  const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const branch = await tenantDb.models.Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);
  if (data.cityId !== undefined || data.areaId !== undefined) { // NEW-259
    await assertAreaInCity({
      cityId: data.cityId !== undefined ? data.cityId : branch.cityId,
      areaId: data.areaId !== undefined ? data.areaId : branch.areaId,
    });
  }

  // `status` deliberately excluded from the generic mass-assignment below —
  // found during a final capacity-path audit to be a second, independent
  // route to the exact same bypass fixed in updateTenantBranchStatus (no
  // capacity check, no reservedSlots credit/consumption, no cascade, no
  // audit row). Routed through the same gymService functions instead.
  // NEW-103: latitude / longitude (null clears them) and `facilities` (the array the CMS form sends) were dropped here;
  // same handling as the host-side gym.service#updateBranch.
  // NEW-140 (P9): googlePlaceId, the address the admin picked from Google (as the host's updateBranch).
  // R-113 H4 / H5: the week or the old pair (a CMS form sending the pair cannot flatten a weekly schedule).
  const hoursValues = require('./branch-hours.service').resolveWrite(data, branch);
  const fields = ['branchName', 'address', 'cityId', 'areaId', 'latitude', 'longitude', 'googlePlaceId', 'phone', 'facilitiesJson'];
  fields.forEach((f) => { if (data[f] !== undefined) branch[f] = data[f]; });
  if (hoursValues) Object.assign(branch, hoursValues);
  if (Array.isArray(data.facilities)) branch.facilitiesJson = data.facilities;
  await branch.save();
  // NEW-265 (R-109 F7): a real area (or a clear) saved by an admin drops the branch's request.
  if (data.areaId !== undefined) await areaRequests.removeLink({ target: 'branch', organizationId: actualTenantId, targetId: branch.id });

  if (data.status !== undefined && data.status !== branch.status) {
    const gymService = require('./gym.service');
    if (data.status === 'INACTIVE') {
      await gymService.deleteBranch(tenantDb, branchId, adminUserId);
    } else if (data.status === 'ACTIVE') {
      await gymService.restoreBranch(tenantDb, actualTenantId, branchId, adminUserId);
    } else {
      throw createError('status must be ACTIVE or INACTIVE', 400);
    }
    await branch.reload();
  }

  return { branch };
};

const uploadAdminBranchImages = async (organizationId, branchId, files) => {
  const actualTenantId = organizationId;
  const storageService = require('./storage.service');
  const tenant = await Tenant.findByPk(actualTenantId, { attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw createError('Tenant not found', 404);

  const { models } = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const branch = await models.Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  const newUrls = await storageService.uploadImages(files, `branches/${branchId}/images`);
  const existing = Array.isArray(branch.imagesJson) ? branch.imagesJson : [];
  await branch.update({ imagesJson: [...existing, ...newUrls] });

  return { branch };
};

const deleteAdminBranchImage = async (organizationId, branchId, imageUrl) => {
  const actualTenantId = organizationId;
  const storageService = require('./storage.service');
  const tenant = await Tenant.findByPk(actualTenantId, { attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw createError('Tenant not found', 404);

  const { models } = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  const branch = await models.Branch.findByPk(branchId);
  if (!branch) throw createError('Branch not found', 404);

  await storageService.deleteImage(imageUrl).catch(() => {});
  const existing = Array.isArray(branch.imagesJson) ? branch.imagesJson : [];
  await branch.update({ imagesJson: existing.filter((u) => u !== imageUrl) });

  return null;
};

const updateBranchTravelerVisibility = async (branchId, status, reason, adminUserId) => {
  const tenants = await Tenant.findAll({
    where: { status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted'],
  });

  let foundBranch = null;
  let foundDb = null;

  for (const tenant of tenants) {
    if (tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING') {
      try {
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const branch = await tenantDb.models.Branch.findByPk(branchId);
        if (branch) {
          foundBranch = branch;
          foundDb = tenantDb;
          break;
        }
      } catch (err) {
        // Ignore unreachable
      }
    }
  }

  if (!foundBranch) {
    throw createError('Branch not found across active tenants', 404);
  }

  await foundBranch.update({
    travelerVisibilityStatus: status,
    deactivationReason: status === 'deactivated' ? reason : null,
    deactivatedAt: status === 'deactivated' ? new Date() : null,
    deactivatedBy: status === 'deactivated' ? adminUserId : null,
  });

  // Log to BranchVisibilityHistory
  const { BranchVisibilityHistory } = foundDb.models;
  if (BranchVisibilityHistory) {
    await BranchVisibilityHistory.create({
      branchId: foundBranch.id,
      status: status,
      reason: status === 'deactivated' ? reason : null,
      changedBy: adminUserId,
      changedAt: new Date(),
    });
  }

  // Notify the gym host
  try {
    const notificationsService = require('./notifications.service');
    const tenant = await Tenant.findByPk(foundBranch.organizationId);
    if (tenant && tenant.ownerUserId) {
      await notificationsService.createNotification({
        userId: tenant.ownerUserId,
        role: 'host',
        type: 'branch_visibility',
        title: status === 'deactivated' ? 'Branch Deactivated by Admin' : 'Branch Reactivated by Admin',
        message: status === 'deactivated'
          ? `Your listing ${foundBranch.branchName} is no longer visible to travelers. Reason: ${reason}`
          : `Your listing ${foundBranch.branchName} is now live again.`,
        deepLink: '/host/businesses',
        metadataJson: { branchId: foundBranch.id }
      });
    }
  } catch (notifErr) {
    console.warn('[Notification Error] Failed to create notification for visibility change:', notifErr.message);
  }

  return { branch: foundBranch };
};

const getBranchVisibilityHistory = async (branchId) => {
  const tenants = await Tenant.findAll({
    where: { status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted'],
  });

  let foundBranch = null;
  let foundDb = null;

  for (const tenant of tenants) {
    if (tenant.connectionStringEncrypted && tenant.connectionStringEncrypted !== 'PENDING_PROVISIONING') {
      try {
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const branch = await tenantDb.models.Branch.findByPk(branchId);
        if (branch) {
          foundBranch = branch;
          foundDb = tenantDb;
          break;
        }
      } catch (err) {
        // Ignore unreachable
      }
    }
  }

  if (!foundBranch) {
    throw createError('Branch not found across active tenants', 404);
  }

  const { BranchVisibilityHistory } = foundDb.models;
  let history = [];
  if (BranchVisibilityHistory) {
    history = await BranchVisibilityHistory.findAll({
      where: { branchId },
      order: [['changedAt', 'DESC']],
    });
  }

  return { history };
};

module.exports = {
  revealTenantMemberContact,
  createTenant, listTenants, getTenant, approveTenant, rejectTenant, approveBusiness, rejectBusiness, getReviewQueue, businessForAdmin, suspendTenant,
  reactivateTenant, deleteTenant, getTenantBranches, getTenantCapacityAudit, updateTenantBranchStatus,
  suspendTenantBranch, unsuspendTenantBranch, deleteTenantBranch,
  getTenantMembers, getTenantMembershipPlans,
  uploadTenantLogo, uploadTenantCover,
  getGymListing, createGymListing, updateGymListing,
  uploadGymListingLogo, uploadGymListingCover, uploadGymListingImages, deleteGymListingImage,
  createAdminTenantBranch, updateAdminTenantBranch, uploadAdminBranchImages, deleteAdminBranchImage,
  getTenantSubscriptions, assignTenantSubscription, revokeTenantSubscription,
  getTenantInvoices, createTenantInvoice, updateTenantInvoice,
  getPlatformStats, getPlatformAnalytics,
  updateBranchTravelerVisibility,
  getBranchVisibilityHistory,
};
