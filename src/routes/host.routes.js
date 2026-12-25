const { Router } = require('express');
const hostController = require('../controllers/host.controller');
const moderationController = require('../controllers/moderation.controller');
const moderationValidators = require('../validators/moderation.validator');
const planPaymentsController = require('../controllers/plan-payments.controller');
const gymsController = require('../controllers/gyms.controller');
const expensesController = require('../controllers/expenses.controller');
const payoutsController = require('../controllers/payouts.controller');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const refusePlatformAdmin = require('../middleware/refusePlatformAdmin');
const requirePayoutsEnabled = require('../middleware/requirePayoutsEnabled');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const canSubscriptionBranch = require('../middleware/canSubscriptionBranch');
const idempotency = require('../middleware/idempotency');
const gymsValidators = require('../validators/gyms.validator');
const validate = require('../middleware/validate');
const upload = require('../middleware/upload');
const subscriptionsValidators = require('../validators/subscriptions.validator');
const serviceSessionController = require('../controllers/service-session.controller');
const STAGING_IMAGES_PER_REQUEST = 5; // NEW-317, = MAX_BRANCH_PHOTOS

const router = Router();
router.use('/services', require('./host-services.routes'));

// NEW-433: session balances and their immutable use/restore audit trail are per purchase.
router.post('/services/purchases/:purchaseId/sessions/use', authenticate, tenantContext, validate.allowBody(['quantity', 'memberId', 'reason']), serviceSessionController.use);
router.post('/services/purchases/:purchaseId/sessions/restore', authenticate, tenantContext, validate.allowBody(['quantity', 'reason']), serviceSessionController.restore);

// NEW-432: staff lifecycle quotes resolve the subscription's real branch before
// checking the matching command permission; body/query branch IDs cannot widen scope.
router.post('/subscriptions/quote', authenticate, tenantContext, validate.strict([...subscriptionsValidators.pricingQuoteFields, ...subscriptionsValidators.referralAttachFields, ...subscriptionsValidators.manualJoiningFeeFields], { allow: ['memberId', 'newMember', 'planId', 'branchId', 'startDate', 'reason', 'concession', 'referralPartnerId', 'referralReason'], stage: 2 }), require('../controllers/subscriptions.controller').staffFirstPaymentQuote);
router.post('/subscriptions/:id/renew-quote', authenticate, tenantContext, canSubscriptionBranch('subscriptions.create'), validate.allowBody(['planId', 'pricingOptionId', 'membershipType']), require('../controllers/subscriptions.controller').staffRenewQuote);
router.post('/subscriptions/:id/change-plan-quote', authenticate, tenantContext, canSubscriptionBranch('subscriptions.plan.change'), validate.allowBody(['planId', 'pricingOptionId', 'membershipType']), require('../controllers/subscriptions.controller').staffChangePlanQuote);
router.post('/subscriptions/:id/upgrade-quote', authenticate, tenantContext, canSubscriptionBranch('subscriptions.plan.change'), validate.allowBody(['planId', 'pricingOptionId', 'membershipType']), require('../controllers/subscriptions.controller').staffUpgradeQuote);
router.post('/subscriptions/:id/renew', authenticate, tenantContext, canSubscriptionBranch('subscriptions.create', { requireDirect: true }), validate.strict(subscriptionsValidators.staffLifecycleApply, { allow: [], stage: 2 }), require('../controllers/subscriptions.controller').staffApplyRenewal);
router.post('/subscriptions/:id/change-plan', authenticate, tenantContext, canSubscriptionBranch('subscriptions.plan.change', { requireDirect: true }), validate.strict(subscriptionsValidators.staffLifecycleApply, { allow: [], stage: 2 }), require('../controllers/subscriptions.controller').staffApplyChangePlan);
router.post('/subscriptions/:id/upgrade', authenticate, tenantContext, canSubscriptionBranch('subscriptions.plan.change', { requireDirect: true }), validate.strict(subscriptionsValidators.staffLifecycleApply, { allow: [], stage: 2 }), require('../controllers/subscriptions.controller').staffApplyUpgrade);

// NEW-108: authorize('GYM_HOST') before tenantContext checks the account role (the
// user owns *a* gym). After tenantContext, GYM_HOST means the owner of the tenant
// this request resolved to, so routes that act on req.user.organizationId check again.
const ownerHere = authorize('GYM_HOST');

// NEW-196 (R-89): an organization's profile (read, save, photo upload) is edited by the owner or by a
// team member with listing.manage organization-wide, the rule /gyms/profile uses (NEW-45). The owner
// passes first, as before (the photo upload runs without a tenant context for the owner: onboarding
// uploads before the tenant database exists). Anyone else needs a tenant they belong to and the grant
// at organization level (a branch-level listing.manage is not enough); a caller with no such tenant,
// and a platform admin, keep the owner check's 403. Edits are audited in hostController.updateListing.
const canManageListing = can('listing.manage', { orgWide: true });
const ownerOrListingManager = ({ ownerNeedsContext }) => (req, res, next) =>
  ownerHere(req, res, async (notOwner) => {
    if (!notOwner) return ownerNeedsContext ? tenantContext(req, res, next) : next();
    // Deny by default: a platform admin uses the admin routes, never a host's organization routes.
    if (req.user?.role === 'PLATFORM_ADMIN') return next(notOwner);
    try {
      if (!(await tenantContext.resolveTenantId(req))) return next(notOwner);
    } catch (err) {
      return next(err);
    }
    return tenantContext(req, res, (ctxErr) => (ctxErr ? next(ctxErr) : canManageListing(req, res, next)));
  });

// Payouts (PAY-10, SEC-13). forTeamRoutes: a caller in no gym's team gets 403, not 400 (NEW-221).
// R-99 (P11d): 404 payouts_not_available for everyone while PAYOUTS_ENABLED is not "true" (first, so
// the answer does not depend on the caller). The payout account below is not gated.
router.get('/payouts/balance', requirePayoutsEnabled, authenticate, tenantContext.forTeamRoutes, can('payouts.view', { orgWide: true }), payoutsController.getBalance);
router.get('/payouts', requirePayoutsEnabled, authenticate, tenantContext.forTeamRoutes, can('payouts.view', { orgWide: true }), payoutsController.listPayouts);
// NEW-232 (R-98): the payout always goes to the saved payout account. A platform admin is refused
// first (403); destination / bank fields in the body are dropped with a log line (older clients
// keep working) and never reach the command.
router.post('/payouts', requirePayoutsEnabled, authenticate, refusePlatformAdmin.payoutRequest, tenantContext.forTeamRoutes, idempotency({ required: true }), payoutsController.ignoreBodyDestination, validate.allowBody(['amount', 'branchId', 'notes', 'idempotencyKey']), payoutsController.requestPayout);

// P7b (R-94, NEW-217): the tenant's default payout account. Owner only (payouts.bank.manage is
// owner-only and organization-wide); saving needs re-authentication (SEC-13 / NEW-35).
// NEW-228 (R-97): a platform admin never writes a payout account: 403 before tenant context, body
// validation and re-authentication, so the answer is the same with any header or body. An admin
// read is masked and audited (payoutsController.getPayoutAccount).
const PAYOUT_ACCOUNT_BODY = ['details', 'password', 'provider', 'idToken', 'reauthProvider', 'reauthIdToken'];
const payoutAccountOwnerOnly = refusePlatformAdmin.payoutAccountWrite;
router.get('/payout-account', authenticate, tenantContext.forTeamRoutes, can('payouts.bank.manage', { orgWide: true }), payoutsController.getPayoutAccount);
router.put('/payout-account', authenticate, payoutAccountOwnerOnly, tenantContext.forTeamRoutes, can('payouts.bank.manage', { orgWide: true }), validate.allowBody(PAYOUT_ACCOUNT_BODY), payoutsController.savePayoutAccount);

// Expense Categories
router.get('/expense-categories', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can.atAnyBranch('expenses.view'), expensesController.listExpenseCategories);
router.post('/expense-categories', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can.atAnyBranch('expenses.category.manage'), validate.allowBody(['name']), expensesController.createExpenseCategory);

// Branch Expenses
router.get('/branches/:branchId/expenses', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), expensesController.listExpenses);
router.post('/branches/:branchId/expenses', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), validate.allowBody(['amount', 'categoryId', 'expenseDate', 'isRecurring', 'notes', 'paymentMethod', 'receiptUrl', 'recurrenceEndDate', 'recurrenceFrequency', 'title', 'vendorName']), expensesController.createExpense);
router.get('/branches/:branchId/expenses/summary', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), expensesController.getExpenseSummary);
router.get('/branches/:branchId/expenses/:expenseId', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), expensesController.getExpenseDetail);
router.patch('/branches/:branchId/expenses/:expenseId', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('expenses.delete', { branch: 'params.branchId' }), validate.allowBody(['amount', 'categoryId', 'expenseDate', 'isRecurring', 'notes', 'paymentMethod', 'receiptUrl', 'recurrenceEndDate', 'recurrenceFrequency', 'title', 'vendorName']), expensesController.updateExpense);
router.delete('/branches/:branchId/expenses/:expenseId', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('expenses.delete', { branch: 'params.branchId' }), validate.allowBody([]), expensesController.deleteExpense);

// Phase 7 P2: no authorize — the answer is the caller's own host status (NONE for a non-host).
router.get('/status', authenticate, hostController.getHostStatus);
router.get('/today-summary', authenticate, authorize('GYM_HOST'), hostController.getTodaySummary);
router.get('/branch-quota', authenticate, authorize('GYM_HOST'), hostController.getBranchQuota);
router.get('/business-quota', authenticate, authorize('GYM_HOST'), hostController.getOrganizationQuota);
router.get('/businesses', authenticate, ownerOrListingManager({ ownerNeedsContext: false }), hostController.getListings);
// R-120 A3 J13: a first-time host has no organization yet; any signed-in user may upload. Stateless (stores files, saves no draft).
// NEW-317: at most 5 files a request (a branch has at most 5 photos); clients send one photo a request, several at once.
router.post('/staging-images', authenticate, refusePlatformAdmin('staging_images_not_for_platform_admins', 'Platform admins do not upload host images.'), upload.images('images', STAGING_IMAGES_PER_REQUEST), upload.handleMulterError, validate.allowBody([], { stage: 1 }), hostController.uploadStagingImages);
router.post(
  '/businesses/staging-images',
  authenticate,
  ownerOrListingManager({ ownerNeedsContext: false }),
  upload.images('images', STAGING_IMAGES_PER_REQUEST),
  upload.handleMulterError,
  validate.allowBody([]), hostController.uploadListingStagingImages
);
// NEW-140 (P9): the first branch's location may come from Google (CMS New Organization), with its place id.
// NEW-282: a retry with the same Idempotency-Key answers the first result (no second brand / slot).
router.post('/businesses', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, idempotency(), validate.strict([require('../validators/first-branch.validator').nested()], { stage: 1, allow: ['businessName', 'businessDescription', 'genderType', 'contactPhone', 'logoUrl', 'coverImageUrl', 'facilitiesJson'] }), hostController.createListing);
const firstBranchValidator = require('../validators/first-branch.validator');
router.patch('/businesses/:businessId/first-branch', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere,
  validate.strict([firstBranchValidator.wholeBody({ partial: true })], { stage: 1, allow: [...firstBranchValidator.KEYS] }), hostController.updateHeldFirstBranch);
// NEW-303 M2 (D10, A2 H3, J11): business documents. Private; the file is read only through /stream.
router.post('/businesses/:businessId/kyc-documents', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere,
  upload.documents('documents', 5), upload.handleMulterError, validate.allowBody(['type']), hostController.uploadBusinessKycDocuments);
router.get('/businesses/:businessId/kyc-documents', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, hostController.listBusinessKycDocuments);
router.get('/businesses/:businessId/kyc-documents/:documentId/stream', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, hostController.streamBusinessKycDocument);
// Phase 7 P5 (BUG-22): one organization and its own gym details, for Edit Organization.
router.get('/businesses/:businessId', authenticate, ownerOrListingManager({ ownerNeedsContext: true }), hostController.getListing);
router.put('/businesses/:businessId', authenticate, ownerOrListingManager({ ownerNeedsContext: true }), validate.strict(gymsValidators.updateOrganization, { stage: 2, allow: ['areaId', 'areaRequestId', 'cityId', 'contactPhone', 'coverImageUrl', 'genderType', 'businessDescription', 'businessName', 'latitude', 'logoUrl', 'longitude'] }), hostController.updateListing);
router.patch('/businesses/:businessId', authenticate, ownerOrListingManager({ ownerNeedsContext: true }), validate.strict(gymsValidators.updateOrganization, { stage: 2, allow: ['areaId', 'areaRequestId', 'cityId', 'contactPhone', 'coverImageUrl', 'genderType', 'businessDescription', 'businessName', 'latitude', 'logoUrl', 'longitude'] }), hostController.updateListing);
router.delete('/businesses/:businessId', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, validate.allowBody(['cascade', 'cascadeDelete', 'strategy', 'idToken', 'password', 'provider', 'reauthIdToken', 'reauthProvider']), hostController.deleteListing);
router.post('/businesses/:businessId/reserved-slots/transfer', authenticate, authorize('GYM_HOST'), validate.allowBody(['count', 'toBusinessId']), hostController.transferReservedSlots);
router.post('/branches/:branchId/restore', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, validate.allowBody([]), hostController.restoreBranch);
// P5b item 2 (R-81): pause hides a branch from travellers and changes nothing else; who may change the branch's settings may pause it.
router.post('/branches/:branchId/pause', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('branch.settings'), validate.allowBody([]), hostController.pauseBranch);
router.post('/branches/:branchId/resume', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('branch.settings'), validate.allowBody([]), hostController.resumeBranch);
/**
 * @swagger
 * /host/subscription/current:
 *   get:
 *     summary: The host's GymsEra plan, entitled or lapsed (R-21 read-only, R-82 / NEW-174)
 *     description: >
 *       Read-only; never creates a plan. With an entitling plan (ACTIVE, or GRACE while a renewal
 *       or a pay-later payment is due): `entitled: true`, `lapse: null`. With none but a plan that
 *       ended (EXPIRED, ON_HOLD, PAUSED, REVOKED): 200 with that row, `entitled: false` and `lapse`
 *       (why, where the host fixes it, when the branches lock). 404 only when the tenant never had
 *       a plan. A store test purchase has `environment: SANDBOX`: it entitles the host but never
 *       makes a gym live for travellers (R-87).
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: The current plan
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     id: { type: string, format: uuid }
 *                     status: { type: string, enum: [ACTIVE, GRACE, EXPIRED, ON_HOLD, PAUSED, REVOKED] }
 *                     platform: { type: string, enum: [IOS, ANDROID, STRIPE, MANUAL] }
 *                     environment: { type: string, nullable: true, enum: [SANDBOX, PRODUCTION, null] }
 *                     branchCount: { type: integer, nullable: true }
 *                     billingCycle: { type: string }
 *                     amount: { type: number }
 *                     currency: { type: string }
 *                     startDate: { type: string, format: date }
 *                     endDate: { type: string, format: date }
 *                     overQuotaCount: { type: integer }
 *                     pendingChange: { type: object, nullable: true }
 *                     entitled: { type: boolean }
 *                     lapse:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         status: { type: string, enum: [EXPIRED, ON_HOLD, PAUSED, REVOKED] }
 *                         reason: { type: string, enum: [expired, on_hold, paused, refunded, ended] }
 *                         provider: { type: string, nullable: true }
 *                         manageUrl: { type: string, nullable: true, description: Store page where the host fixes or resumes the plan }
 *                         endedAt: { type: string, format: date-time, nullable: true }
 *                         branchesLockAt: { type: string, format: date-time, nullable: true }
 *                         inGrace: { type: boolean }
 *                         remainingDays: { type: integer, nullable: true }
 *                     paymentIssue:
 *                       type: object
 *                       nullable: true
 *                       description: GRACE only. A store renewal being retried (provider, manageUrl) or pay later (payBy, daysLeft)
 *                     overQuotaGraceDays: { type: integer, description: Entitled plans only }
 *                     overQuotaGraceRemainingDays: { type: integer, nullable: true }
 *                     isOverQuotaGraceExpired: { type: boolean }
 *                     duplicateBilling: { type: boolean, description: A superseded store subscription still bills (BILL-09) }
 *                     duplicateBillingPlatform: { type: string, nullable: true }
 *                     duplicateBillingManageUrl: { type: string, nullable: true }
 *       401: { description: Not signed in }
 *       403: { description: Not a gym host }
 *       404: { description: The tenant never had a plan (or only a cancelled one) }
 */
router.get('/subscription/current', authenticate, authorize('GYM_HOST'), hostController.getCurrentSubscription);
// P9c item D (R-95): pay for a GymsEra plan by bank transfer; the owner only (checked in the service).
router.get('/plan-payments', authenticate, authorize('GYM_HOST'), planPaymentsController.getOverview);
router.post(
  '/plan-payments',
  authenticate,
  authorize('GYM_HOST'),
  upload.image('proof'),
  upload.handleMulterError,
  // New route: unknown fields (a price, a duration, dates) are refused now, not only logged (SEC-06 stage 1).
  validate.allowBody(['billingPlanId', 'billingCycle', 'method', 'payerReference'], { stage: 1 }),
  planPaymentsController.submit
);
router.post('/subscription/upgrade', authenticate, authorize('GYM_HOST'), validate.allowBody(['newPlanId', 'planId']), hostController.upgradeSubscription);

// Branches routes mapped to gymsController but under /host prefix
router.get('/branches', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, gymsController.listBranches);
router.post(
  '/branches',
  authenticate,
  authorize('GYM_HOST'),
  tenantContext,
  ownerHere,
  idempotency(), // NEW-282: a retried create answers the first result
  // SEC-06: facilities is the key the CMS sends (the service reads facilitiesJson); country is ignored
  validate.strict(gymsValidators.createBranch, { stage: 2, allow: ['facilities', 'country', 'hours'] }), // R-113 H4
  gymsController.createBranch
);

// GET /host/listings/:listingId/branches — branches scoped to an org listing
router.get('/businesses/:businessId/branches', authenticate, authorize('GYM_HOST'), tenantContext, ownerHere, gymsController.listBranches);

// GET /host/branches/:branchId/listing-content — get all storefront fields
router.get(
  '/branches/:branchId/public-content',
  authenticate,
  authorize('GYM_HOST'),
  tenantContext,
  ownerHere,
  gymsController.getBranchListingContent
);

// PATCH /host/branches/:branchId/listing-content — content fields only (photos, amenities)
router.patch(
  '/branches/:branchId/public-content',
  authenticate,
  authorize('GYM_HOST'),
  tenantContext,
  ownerHere,
  // Phase 7 P3: coordinates in range and the Google place id (the app's branch location editor).
  validate.strict(gymsValidators.branchLocation, {
    stage: 2,
    allow: ['address', 'addressLine1', 'addressLine2', 'areaId', 'branchName', 'category', 'cityId', 'closingTime', 'country', 'description', 'establishedYear', 'facilitiesJson', 'floorArea', 'googlePlaceId', 'hours', 'imagesJson', 'latitude', 'longitude', 'openingTime', 'phone', 'postalCode', 'tagline', 'tagsJson'],
  }),
  gymsController.updateBranchListingContent
);

// DELETE /host/branches/:branchId — delete/deactivate a branch
router.delete(
  '/branches/:branchId',
  authenticate,
  authorize('GYM_HOST'),
  tenantContext,
  ownerHere,
  validate.allowBody(['confirmBusinessDeletion', 'idToken', 'password', 'provider', 'reauthIdToken', 'reauthProvider']),
  gymsController.deleteBranch
);

// Branch-scoped endpoints for Branch Detail screen tabs
router.get('/branches/:branchId/dashboard', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('dashboard.view'), hostController.getBranchDashboard);
router.get('/branches/:branchId/members/duplicate-check', authenticate, tenantContext, can('members.view'), hostController.getBranchMemberDuplicateCheck);
router.get('/branches/:branchId/members/lookup', authenticate, tenantContext, can('members.view'), hostController.lookupBranchMember);
router.post('/branches/:branchId/members', authenticate, tenantContext, can('members.create'), validate.strict([...subscriptionsValidators.manualJoiningFeeFields, subscriptionsValidators.gymGender, ...subscriptionsValidators.pricingQuoteFields], { allow: ['email', 'fullName', 'phone', 'noContact', 'dateOfBirth', 'planId', 'startDate', 'reason', 'notes', 'paymentMethod', 'waiveJoiningFee', 'paymentCollected', 'collected', 'collectionMethod', 'payment'], stage: 2 }), hostController.createBranchMember);
router.get('/branches/:branchId/members/summary', authenticate, tenantContext, can('members.view'), hostController.getMemberGenderSummary);
router.get('/branches/:branchId/members', authenticate, tenantContext, can('members.view'), hostController.getBranchMembers);
router.patch('/branches/:branchId/members/:memberUserId/gender', authenticate, tenantContext, validate.strict([subscriptionsValidators.gymGender], { allow: [], stage: 1 }), hostController.updateBranchMemberGender);
router.post(
  '/branches/:branchId/members/:memberUserId/photo',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  can('members.update'),
  upload.image('image'),
  upload.handleMulterError,
  validate.allowBody([]),
  hostController.updateBranchMemberPhoto
);
router.get('/branches/:branchId/checkins', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('checkins.view'), hostController.getBranchCheckins);
router.get('/branches/:branchId/announcements', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('announcements.view'), hostController.getBranchAnnouncements);
router.post('/branches/:branchId/announcements', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('announcements.create'), validate.allowBody(['message', 'status', 'tag', 'title']), hostController.createBranchAnnouncement);
router.delete('/branches/:branchId/announcements/:announcementId', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('announcements.delete'), validate.allowBody([]), hostController.deleteBranchAnnouncement);
router.get('/branches/:branchId/schedule', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('schedule.view'), hostController.getBranchSchedule);
router.post('/branches/:branchId/schedule', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('schedule.class.create'), validate.allowBody(['day', 'instructor', 'maxCapacity', 'name', 'time']), hostController.createBranchSchedule);
router.patch('/branches/:branchId/resubmit-visibility', authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can('branch.settings'), validate.allowBody([]), hostController.resubmitBranchReview);

// Inbox & Inquiries
router.get('/inbox/inquiries', authenticate, authorize('GYM_HOST'), hostController.listInquiries);
router.post('/inbox/conversations', authenticate, authorize('GYM_HOST'), validate.allowBody(['branchId', 'initialMessage', 'userId']), hostController.findOrCreateConversation);
router.get('/inbox/inquiries/:inquiryId', authenticate, authorize('GYM_HOST'), hostController.getInquiryDetail);
router.post('/inbox/inquiries/:inquiryId/reply', authenticate, authorize('GYM_HOST'), validate.allowBody(['clientMessageId', 'text']), hostController.replyToInquiry);
router.patch('/inbox/inquiries/:inquiryId/read', authenticate, authorize('GYM_HOST'), validate.allowBody([]), hostController.markInquiryRead);
// NEW-256: the gym blocks / unblocks the traveller of a conversation; the inbox lists the blocked.
router.post('/inbox/inquiries/:inquiryId/block', authenticate, authorize('GYM_HOST'), validate.strict(moderationValidators.hostConversation), moderationController.blockFromHost);
router.delete('/inbox/inquiries/:inquiryId/block', authenticate, authorize('GYM_HOST'), validate.strict(moderationValidators.hostConversation), moderationController.unblockFromHost);
router.get('/inbox/blocks', authenticate, authorize('GYM_HOST'), moderationController.listHostBlocks);

module.exports = router;
