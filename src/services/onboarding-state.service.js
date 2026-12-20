'use strict';

/**
 * NEW-321 (owner decision R-122, 2026-11-30; replaces contract J12): the whole Become a Host state lives on the
 * server, so any device can resume it. `GET /organizations/me/onboarding` and the draft save
 * (`PATCH /organizations/:organizationId/first-business`) answer this shape (API contract A4 K5):
 *
 *   { organization, business, branch, photos, plans, plan, documents, currentStep, completedSteps, updatedAt }
 *
 * `currentStep` is computed, never stored: the first wizard step whose data the submit would refuse (the server's
 * FirstBranch rules), else `review` (not yet submitted) or `plan` (first business submitted, application not
 * finalized); after finalize `submitted`, then `approved` / `rejected`. The enterprise spec §3.3 rule "resume lands
 * on the first incomplete step", decided on the server so every device agrees.
 */

const { Tenant, City, PlatformPackage, TenantSubscription } = require('../models/platform');
const { createError } = require('../utils/response.utils');
const { normalizeKycDocuments } = require('./kyc-storage.service');
const { MIN_BRANCH_PHOTOS, MAX_BRANCH_PHOTOS } = require('../validators/first-branch.validator');
const { TenantStatus } = require('../constants/subscription-status');

/** The wizard steps in order (the app's `SetupStep` names for a first-time host). */
const WIZARD_STEPS = ['organization', 'business', 'branchDetails', 'branchLocation', 'contactHours', 'amenities', 'photos', 'packages'];

const parseJson = (v) => {
  if (v == null) return null;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return null; } }
  return v;
};
const text = (v, min = 1) => typeof v === 'string' && v.trim().length >= min;

/** Whether each wizard step's data would pass the submit (first-business validators). */
const stepComplete = (tenant, branch) => ({
  organization: text(tenant.organizationName, 2),
  business: text(tenant.firstBusinessName, 2),
  branchDetails: text(branch.branchName, 2),
  branchLocation: Number(branch.cityId) > 0 && text(branch.address)
    && (branch.areaId != null || branch.areaRequestId != null)
    && Number.isFinite(Number(branch.latitude)) && Number.isFinite(Number(branch.longitude))
    && branch.latitude != null && branch.longitude != null,
  contactHours: text(branch.phone),
  amenities: true, // optional
  photos: Array.isArray(branch.imagesJson) && branch.imagesJson.length >= MIN_BRANCH_PHOTOS && branch.imagesJson.length <= MAX_BRANCH_PHOTOS,
  packages: Array.isArray(branch.packages) && branch.packages.length > 0
    && branch.packages.every((p) => p && text(p.name) && Number.isFinite(Number(p.price)) && Number(p.price) >= 0),
});

const currentStepOf = (tenant, complete) => {
  if (tenant.status === TenantStatus.ACTIVE) return 'approved';
  if (tenant.status === TenantStatus.REJECTED) return 'rejected';
  if ([TenantStatus.PENDING_REVIEW, TenantStatus.UNDER_REVIEW, TenantStatus.APPROVED].includes(tenant.status)) return 'submitted';
  const open = WIZARD_STEPS.find((s) => !complete[s]);
  if (open) return open;
  return (tenant.onboardingStep || 0) >= 3 ? 'plan' : 'review';
};

const packageView = (p) => (p ? { id: p.id, name: p.name, price: p.price, billingCycle: p.billingCycle || null } : null);

const buildState = async (tenant) => {
  const draft = parseJson(tenant.firstBranchDraft) || {};
  const { imagesJson, packages, pendingArea: _ignored, submittedBy: _by, submittedAt: _at, ...branchKeys } = draft;
  // Older drafts predate plan audience. Apply the same validation/default as provisioning, then
  // return the normalized value so a resumed wizard can display the actual plan audience.
  require('./membership-audience.service').assertPlanAudiencesCompatible(tenant.genderType || 'MIXED', packages);
  const plans = Array.isArray(packages)
    ? packages.map((plan) => ({ ...plan, audience: plan?.audience === undefined ? 'EVERYONE' : plan.audience }))
    : [];
  const areaRequests = require('./area-requests.service');
  const [orgPendingArea, branchPendingArea, subscription] = await Promise.all([
    areaRequests.pendingAreaFor('organization', tenant.id, tenant.id),
    areaRequests.pendingAreaFor('first_branch_draft', tenant.id, tenant.id),
    TenantSubscription.findOne({ where: { organizationId: tenant.id }, order: [['created_at', 'DESC']] }),
  ]);
  const complete = stepComplete(tenant, draft);
  const photos = Array.isArray(imagesJson) ? imagesJson : [];
  return {
    organization: {
      id: tenant.id,
      organizationCode: tenant.organizationCode,
      name: tenant.organizationName || '',
      email: tenant.email || null,
      phone: tenant.phone || null,
      cityId: tenant.cityId || null,
      city: tenant.city ? { id: tenant.city.id, name: tenant.city.name } : null,
      areaId: tenant.areaId || null,
      areaRequestId: tenant.areaRequestId || null,
      pendingArea: orgPendingArea,
      status: tenant.status,
      kycStatus: tenant.kycStatus,
      onboardingStep: tenant.onboardingStep,
      rejectionReason: tenant.rejectionReason || null,
    },
    business: {
      name: tenant.firstBusinessName || '',
      description: tenant.firstBusinessDescription || null,
      genderType: tenant.genderType || null,
      logoUrl: tenant.logoUrl || null,
      coverImageUrl: tenant.coverImageUrl || photos[0] || null,
    },
    branch: { ...branchKeys, currency: branchKeys.currency || tenant.firstBranchCurrency || null, pendingArea: branchPendingArea },
    photos,
    plans,
    plan: {
      selectedPackageId: tenant.selectedPackageId || null,
      selectedPackage: packageView(tenant.selectedPackage),
      paymentMethod: tenant.paymentMethod || null,
      subscription: subscription
        ? { id: subscription.id, status: subscription.status, paymentStatus: subscription.paymentStatus || null, billingCycle: subscription.billingCycle || null, endDate: subscription.endDate || null }
        : null,
    },
    // Identity documents of the organization: type and date only (no storage key, no file name; SEC-10).
    documents: normalizeKycDocuments(tenant.kycDocumentsJson).map((d) => ({
      id: d.documentId, type: d.documentType || null, uploadedAt: d.uploadedAt || null,
    })),
    currentStep: currentStepOf(tenant, complete),
    completedSteps: WIZARD_STEPS.filter((s) => complete[s]),
    updatedAt: tenant.updatedAt,
  };
};

const loadOwned = async ({ userId, organizationId = null }) => {
  const tenant = await Tenant.findOne({
    where: organizationId ? { id: organizationId, ownerUserId: userId } : { ownerUserId: userId },
    include: [
      { model: City, as: 'city', attributes: ['id', 'name'] },
      { model: PlatformPackage, as: 'selectedPackage', required: false },
    ],
  });
  if (!tenant) throw createError('No organization is registered for this account', 404, 'organization_not_found');
  return tenant;
};

/** GET /organizations/me/onboarding */
const getOnboardingState = async (userId) => buildState(await loadOwned({ userId }));

/** The state after a write, read back from the database (the answer of the draft save). */
const getOnboardingStateFor = async (organizationId, userId) => buildState(await loadOwned({ userId, organizationId }));

module.exports = { WIZARD_STEPS, getOnboardingState, getOnboardingStateFor, currentStepOf, stepComplete };
