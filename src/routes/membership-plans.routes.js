const { Router } = require('express');
const controller = require('../controllers/membership-plans.controller');
const validators = require('../validators/membership-plans.validator');
const validate = require('../middleware/validate');
const authenticate = require('../middleware/authenticate');
const authorize = require('../middleware/authorize');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const upload = require('../middleware/upload');
const optionalAuthenticate = require('../middleware/optional-authenticate');

const router = Router();

/**
 * @swagger
 * tags:
 *   name: MembershipPlans
 *   description: Gym membership plan management and public browsing
 */

// ── Public routes (no auth required) ─────────────────────────────────────────

/**
 * @swagger
 * /membership-plans:
 *   get:
 *     summary: List active membership plans for a gym (public)
 *     tags: [MembershipPlans]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: businessId
 *         required: true
 *         schema: { type: string, format: uuid }
 *         description: GymListing UUID (from discovery endpoint)
 *       - in: query
 *         name: branchId
 *         schema: { type: string, format: uuid }
 *         description: Filter to branch-specific plans only
 *     responses:
 *       200:
 *         description: List of active membership plans
 *       404:
 *         description: Gym not found or inactive
 */
router.get('/', optionalAuthenticate, validate(validators.listPublic), controller.listPublic);

// NEW-432: pricing option management and server-side CMS preview.
const pricingManagers = [authenticate, tenantContext, authorize('GYM_HOST', 'BRANCH_MANAGER'), can.atAnyBranch('plans.pricing.manage')];
router.get('/host/:planId/pricing-preview', ...pricingManagers, controller.previewPricingOption);
router.get('/host/:planId/pricing-options', ...pricingManagers, controller.listPricingOptions);
router.post('/host/:planId/pricing-options', ...pricingManagers, validate.allowBody(['durationUnit', 'durationValue', 'membershipType', 'label', 'price', 'currency', 'effectiveFrom', 'effectiveTo', 'discountType', 'discountValue', 'maxDiscountAmount', 'status']), controller.createPricingOption);
router.patch('/host/:planId/pricing-options/:optionId', ...pricingManagers, validate.allowBody(['durationUnit', 'durationValue', 'membershipType', 'label', 'price', 'currency', 'effectiveFrom', 'effectiveTo', 'discountType', 'discountValue', 'maxDiscountAmount', 'reason', 'status']), controller.updatePricingOption);
router.post('/host/:planId/pricing-options/:optionId/deactivate', ...pricingManagers, validate.allowBody(['reason']), controller.deactivatePricingOption);
router.post('/host/:planId/pricing-options/:optionId/duplicate', ...pricingManagers, validate.allowBody(['label', 'price', 'durationValue', 'membershipType']), controller.duplicatePricingOption);
router.post('/host/:planId/pricing-options/:optionId/archive', ...pricingManagers, validate.allowBody(['reason']), controller.archivePricingOption);

// ── Host routes (auth + tenantContext required) ───────────────────────────────

/**
 * @swagger
 * /membership-plans/host:
 *   get:
 *     summary: List saleable plans for the authenticated host's gym
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: branchId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: includeInactive
 *         schema: { type: boolean, default: false }
 *         description: Set true for management screens to include deactivated plans. Soft-archived plans (status INACTIVE) are always excluded; MembershipPlan has no DRAFT status.
 *     responses:
 *       200:
 *         description: Active, non-deactivated plans by default; active deactivated plans are included only when includeInactive=true. Soft-archived plans are always excluded.
 */
router.get(
  '/host',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  // NEW-49: listing needs plans.view at one or more branches.
  can.atAnyBranch('plans.view'),
  controller.listForHost
);

/**
 * @swagger
 * /membership-plans/{id}:
 *   get:
 *     summary: Get a single membership plan (public)
 *     tags: [MembershipPlans]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: businessId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Membership plan detail
 *       404:
 *         description: Plan not found
 */
router.get('/:id', optionalAuthenticate, validate(validators.getPublic), controller.getPublic);

/**
 * @swagger
 * /membership-plans:
 *   post:
 *     summary: Create a new membership plan
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, durationType, durationValue, price]
 *             properties:
 *               name: { type: string }
 *               description: { type: string }
 *               branchId: { type: string, format: uuid }
 *               durationType:
 *                 type: string
 *                 enum: [DAILY, WEEKLY, MONTHLY, QUARTERLY, YEARLY]
 *               durationValue: { type: integer, minimum: 1 }
 *               price: { type: number, minimum: 0 }
 *               joiningFee: { type: number, minimum: 0 }
 *               securityFee: { type: number, minimum: 0 }
 *               visitLimit: { type: integer, minimum: 1 }
 *               freezeLimitDays: { type: integer, minimum: 0 }
 *               isTrial: { type: boolean }
 *     responses:
 *       201:
 *         description: Plan created
 */
router.post(
  '/',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.strict(validators.createPlan),
  controller.createPlan
);

/**
 * @swagger
 * /membership-plans/{id}:
 *   patch:
 *     summary: Update a membership plan
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Plan updated
 */
router.patch(
  '/:id',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.strict(validators.updatePlan),
  controller.updatePlan
);

/**
 * @swagger
 * /membership-plans/{id}:
 *   delete:
 *     summary: Archive (soft-delete) a membership plan
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Plan archived
 */
router.delete(
  '/:id',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.strict(validators.deletePlan),
  controller.deletePlan
);

/**
 * @swagger
 * /membership-plans/{id}/status:
 *   post:
 *     summary: Toggle plan active/inactive status
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Status toggled
 */
router.post(
  '/:id/status',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.allowBody([]),
  controller.toggleStatus
);

/**
 * @swagger
 * /membership-plans/{id}/public:
 *   post:
 *     summary: Toggle whether a plan is visible to travellers in the public listing
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Public visibility toggled
 */
router.post(
  '/:id/public',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.allowBody([]),
  controller.togglePublic
);

/**
 * @swagger
 * /membership-plans/{id}/featured:
 *   post:
 *     summary: Set (or unset) a plan as the featured "Starting from" price on the gym listing
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Featured status toggled
 */
router.post(
  '/:id/featured',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  validate.allowBody([]),
  controller.setFeatured
);


/**
 * @swagger
 * /membership-plans/{id}/poster:
 *   post:
 *     summary: Upload a poster image for a membership plan
 *     tags: [MembershipPlans]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               image: { type: string, format: binary }
 *     responses:
 *       200:
 *         description: Poster updated
 */
router.post(
  '/:id/poster',
  authenticate,
  tenantContext,
  authorize('GYM_HOST', 'BRANCH_MANAGER'),
  upload.image('image'),
  upload.handleMulterError,
  validate.allowBody([]), controller.uploadPoster
);

module.exports = router;
