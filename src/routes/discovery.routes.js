const { Router } = require('express');
const controller  = require('../controllers/discovery.controller');
const validators  = require('../validators/discovery.validator');
const validate    = require('../middleware/validate');
const authenticate = require('../middleware/authenticate');
const optionalAuthenticate = require('../middleware/optionalAuthenticate');
const publicCache = require('../middleware/publicCache');
const authorize    = require('../middleware/authorize');

const router = Router();

/**
 * @swagger
 * tags:
 *   name: Discovery
 *   description: Public gym discovery — home page, map, featured, top-rated, reviews
 */

// ─────────────────────────────────────────────────────────────────────────────
// Cities (public)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /discovery/cities:
 *   get:
 *     summary: Cities with at least one live gym (R-77), with counts, for the traveller city picker. Every active city (host registration) is GET /cities.
 *     tags: [Discovery]
 *     security: []
 *     responses:
 *       200:
 *         description: Cities with gym count
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         cities:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               id:       { type: integer }
 *                               name:     { type: string }
 *                               gymCount: { type: integer }
 */
router.get('/cities', publicCache, controller.listCities);

/**
 * @openapi
 * /discovery/stats:
 *   get:
 *     tags: [Discovery]
 *     summary: Real platform numbers for the host intro (R-78)
 *     description: Gyms live for travellers (R-77), cities with a live gym, active accounts. Public, cached.
 *     responses:
 *       200:
 *         description: Counts
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:
 *                   type: object
 *                   properties:
 *                     liveGyms:    { type: integer }
 *                     cities:      { type: integer }
 *                     activeUsers: { type: integer }
 */
router.get('/stats', publicCache, controller.platformStats);

// ─────────────────────────────────────────────────────────────────────────────
// Special gym list endpoints — must come BEFORE /gyms/:id to avoid path clash
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /discovery/gyms/featured:
 *   get:
 *     summary: Get featured gyms — for home page featured section
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 12, maximum: 50 }
 *     responses:
 *       200:
 *         description: Featured gym listings
 */
router.get('/businesses', publicCache, controller.listOrganizations);
router.get('/businesses/:businessId/branches', publicCache, controller.listOrganizationBranches);
router.get('/top-businesses', publicCache, controller.getTopBusinesses);
router.get('/branches/featured', publicCache, controller.featuredGyms);
/**
 * @swagger
 * /discovery/gyms/top-rated:
 *   get:
 *     summary: Get top-rated gyms — for home page top-rated section
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: cityId
 *         schema: { type: integer }
 *         description: Filter top-rated to a specific city
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 12, maximum: 50 }
 *     responses:
 *       200:
 *         description: Top-rated gym listings
 */
router.get('/branches/top-rated', publicCache, controller.topRatedGyms);

/**
 * @swagger
 * /discovery/gyms/nearby:
 *   get:
 *     summary: Find gyms near a location using GPS coordinates
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: lat
 *         required: true
 *         schema: { type: number, format: float }
 *         description: User's latitude
 *       - in: query
 *         name: lng
 *         required: true
 *         schema: { type: number, format: float }
 *         description: User's longitude
 *       - in: query
 *         name: radius
 *         schema: { type: number, default: 10 }
 *         description: Search radius in km (max 100)
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *     responses:
 *       200:
 *         description: Nearby gyms sorted by distance
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         gyms:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               distanceKm: { type: number }
 */
router.get('/branches/nearby', publicCache, validate(validators.nearbyGyms), controller.nearbyGyms);

/**
 * @swagger
 * /discovery/gyms/map:
 *   get:
 *     summary: Get lightweight gym pin data for map view (lat/lng + rating + logo)
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: cityId
 *         schema: { type: integer }
 *         description: Scope map pins to a specific city
 *     responses:
 *       200:
 *         description: Array of map pins
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         gyms:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               id:            { type: string, format: uuid }
 *                               title:         { type: string }
 *                               latitude:      { type: number }
 *                               longitude:     { type: number }
 *                               averageRating: { type: number }
 *                               logoUrl:       { type: string }
 */
router.get('/branches/map', publicCache, validate(validators.mapGyms), controller.mapGyms);

// ─────────────────────────────────────────────────────────────────────────────
// General gym directory
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /discovery/gyms:
 *   get:
 *     summary: List active gyms — public directory with filters, city filter, and pagination
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: cityId
 *         schema: { type: integer }
 *         description: Filter by city — used on city gym listing page
 *       - in: query
 *         name: areaId
 *         schema: { type: integer }
 *       - in: query
 *         name: genderType
 *         schema: { type: string, enum: [MIXED, MALE_ONLY, FEMALE_ONLY] }
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *       - in: query
 *         name: featured
 *         schema: { type: boolean }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 12, maximum: 50 }
 *     responses:
 *       200:
 *         description: Paginated gym listings
 */
router.get('/branches', publicCache, validate(validators.listGyms), controller.listGyms);

/**
 * @swagger
 * /discovery/gyms/{id}:
 *   get:
 *     summary: Get public gym detail including available membership plans
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Gym detail with membership plans
 *       404:
 *         description: Gym not found
 */
router.get('/businesses/:businessId', optionalAuthenticate, validate(validators.getGym), controller.getBusiness);
router.get('/businesses/:businessId/payment-details', authenticate, controller.getPaymentDetails);

// ─────────────────────────────────────────────────────────────────────────────
// Reviews
// ─────────────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /discovery/gyms/{id}/reviews:
 *   get:
 *     summary: List approved reviews for a gym (public)
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10 }
 *     responses:
 *       200:
 *         description: Paginated approved reviews
 */
// NEW-256: public; with a token, the reviews the caller reported are left out.
router.get('/businesses/:businessId/reviews', optionalAuthenticate, validate(validators.getGym), controller.listReviews);

/**
 * @swagger
 * /discovery/gyms/{id}/reviews:
 *   post:
 *     summary: Submit a review for a gym (authenticated members only)
 *     description: Requires an active or past membership at this gym. One review per user per gym. Starts as PENDING until admin approves.
 *     tags: [Discovery]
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
 *         application/json:
 *           schema:
 *             type: object
 *             required: [rating]
 *             properties:
 *               rating:
 *                 type: integer
 *                 minimum: 1
 *                 maximum: 5
 *               title:
 *                 type: string
 *                 maxLength: 150
 *               body:
 *                 type: string
 *                 maxLength: 2000
 *     responses:
 *       201:
 *         description: Review submitted, pending admin approval
 *       403:
 *         description: Not a member of this gym
 *       409:
 *         description: Already reviewed this gym
 */
router.post(
  '/businesses/:businessId/reviews',
  authenticate,
  validate.strict(validators.submitReview),
  controller.submitReview
);

module.exports = router;


/**
 * @swagger
 * tags:
 *   name: Discovery
 *   description: Public gym discovery and directory
 */

/**
 * @swagger
 * /discovery/gyms:
 *   get:
 *     summary: List active gyms — public directory with filters and pagination
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: query
 *         name: cityId
 *         schema: { type: integer }
 *         description: Filter by city
 *       - in: query
 *         name: areaId
 *         schema: { type: integer }
 *         description: Filter by area within a city
 *       - in: query
 *         name: genderType
 *         schema:
 *           type: string
 *           enum: [MIXED, MALE_ONLY, FEMALE_ONLY]
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *         description: Search by gym name
 *       - in: query
 *         name: featured
 *         schema: { type: boolean }
 *         description: Show only featured gyms
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 12, maximum: 50 }
 *     responses:
 *       200:
 *         description: Paginated list of gym listings
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         gyms:
 *                           type: array
 *                     pagination:
 *                       type: object
 *                       properties:
 *                         total: { type: integer }
 *                         page: { type: integer }
 *                         limit: { type: integer }
 *                         totalPages: { type: integer }
 */
router.get('/branches', publicCache, validate(validators.listGyms), controller.listGyms);

/**
 * @swagger
 * /discovery/gyms/{id}:
 *   get:
 *     summary: Get public gym detail including available membership plans
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *         description: GymListing UUID
 *     responses:
 *       200:
 *         description: Gym listing detail with membership plans
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         gym:
 *                           type: object
 *                         membershipPlans:
 *                           type: array
 *       404:
 *         description: Gym not found or inactive
 */
router.get('/businesses/:businessId', optionalAuthenticate, validate(validators.getGym), controller.getBusiness);
/**
 * @swagger
 * /discovery/businesses/{businessId}:
 *   get:
 *     summary: Public business detail; each branch carries its refund policy (NEW-337)
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: businessId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ business, membershipPlans }"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     business:
 *                       type: object
 *                       properties:
 *                         branches:
 *                           type: array
 *                           items:
 *                             type: object
 *                             properties:
 *                               refundPolicy:
 *                                 type: object
 *                                 properties:
 *                                   refundsAllowed: { type: boolean }
 *                                   refundWindowDays: { type: integer, nullable: true, description: "Days from the payment; null = no limit" }
 *                     membershipPlans: { type: array, items: { type: object } }
 *       404:
 *         description: Business not found or not live
 */
/**
 * @swagger
 * /discovery/branches/{branchId}:
 *   get:
 *     summary: Public branch detail, with the branch's refund policy (NEW-337)
 *     tags: [Discovery]
 *     security: []
 *     parameters:
 *       - in: path
 *         name: branchId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ branch, business, membershipPlans }"
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean }
 *                 data:
 *                   type: object
 *                   properties:
 *                     branch:
 *                       type: object
 *                       properties:
 *                         refundPolicy:
 *                           type: object
 *                           nullable: true
 *                           properties:
 *                             refundsAllowed: { type: boolean }
 *                             refundWindowDays: { type: integer, nullable: true, description: "Days from the payment; null = no limit" }
 *                     business: { type: object }
 *                     membershipPlans: { type: array, items: { type: object } }
 *       404:
 *         description: gym_not_available
 */
// API contract v2 §3 BranchDetail: { branch, business, membershipPlans }.
router.get('/branches/:branchId', publicCache, validate(validators.getBranch), controller.getBranch);

router.post(
  '/branches/:branchId/inquiries',
  authenticate,
  validate.strict(validators.submitInquiry),
  controller.submitInquiry
);

router.get(
  '/branches/:branchId/reviews/summary',
  optionalAuthenticate, // NEW-256: public; with a token, the preview is never a review the caller reported.
  validate(validators.getBranchReviewsSummary),
  controller.getBranchReviewsSummary
);

router.get(
  '/branches/:branchId/reviews',
  optionalAuthenticate, // NEW-256: public; with a token, the reviews the caller reported are left out.
  validate(validators.getBranchReviews),
  controller.listBranchReviews
);

router.post(
  '/branches/:branchId/reviews',
  authenticate,
  validate.strict(validators.submitBranchReview),
  controller.submitBranchReview
);

module.exports = router;
