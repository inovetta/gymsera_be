const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const validate = require('../middleware/validate');
const upload = require('../middleware/upload');
const meValidators = require('../validators/me.validator');
const subscriptionValidators = require('../validators/subscriptions.validator');
const meController = require('../controllers/me.controller');
const moderationController = require('../controllers/moderation.controller');
const moderationValidators = require('../validators/moderation.validator');
const subscriptionsController = require('../controllers/subscriptions.controller');

const router = Router();

// All /me routes require authentication
router.use(authenticate);

/**
 * @swagger
 * tags:
 *   name: Me
 *   description: Authenticated user self-service endpoints
 */

/**
 * @swagger
 * /me/profile:
 *   get:
 *     summary: Get own full profile (DB lookup)
 *     description: profile.gender is the account-level User.gender. It is returned in the existing profile.gender field; private gender is never exposed by public routes.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Full user profile
 */
router.get('/profile', meController.getProfile);

/**
 * @swagger
 * /me/profile:
 *   put:
 *     summary: Update own name, phone, fitness fields
 *     description: gender updates User.gender and records an audited change; other fitness fields remain tenant-scoped. A no-op gender update creates no history row.
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               fullName: { type: string }
 *               phone: { type: string }
 *               gender: { type: string, nullable: true, enum: [MALE, FEMALE, OTHER] }
 *               dateOfBirth: { type: string, format: date }
 *               heightCm: { type: number }
 *               weightKg: { type: number }
 *               fitnessGoal: { type: string }
 *     responses:
 *       200:
 *         description: Updated profile
 */
router.put('/profile', validate.strict(meValidators.updateProfile, { stage: 2 }), meController.updateProfile);
// Alias: PATCH /me/profile (web portal sends PATCH)
router.patch('/profile', validate.strict(meValidators.updateProfile, { stage: 2 }), meController.updateProfile);

/**
 * @swagger
 * /me/password:
 *   post:
 *     summary: Change own password (must supply current password)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [currentPassword, newPassword]
 *             properties:
 *               currentPassword: { type: string }
 *               newPassword: { type: string }
 *     responses:
 *       200:
 *         description: Password changed
 *       401:
 *         description: Current password incorrect
 */
router.post('/password', validate.strict(meValidators.changePassword, { stage: 2 }), meController.changePassword);
// Alias: POST /me/change-password (web portal uses this path)
router.post('/change-password', validate.strict(meValidators.changePassword, { stage: 2 }), meController.changePassword);

/**
 * @swagger
 * /me/profile-image:
 *   post:
 *     summary: Upload own profile image
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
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
 *         description: Profile image updated
 */
router.post('/profile-image', upload.image('image'), upload.handleMulterError, validate.allowBody([]), meController.uploadProfileImage);
// Alias: POST /me/profile/image (web portal uses this path)
router.post('/profile/image', upload.image('image'), upload.handleMulterError, validate.allowBody([]), meController.uploadProfileImage);

/**
 * @swagger
 * /me/subscriptions:
 *   get:
 *     summary: List all of the authenticated user's gym memberships (cross-tenant)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [PENDING, ACTIVE, FROZEN, EXPIRED, CANCELLED]
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10, maximum: 50 }
 */
router.get(
  '/subscriptions',
  validate(subscriptionValidators.listMySubscriptions),
  subscriptionsController.listMySubscriptions
);

/**
 * @swagger
 * /me/account-statement:
 *   get:
 *     summary: Combined subscriptions + payments history
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 20 }
 */
router.get('/account-statement', validate(meValidators.accountStatement), meController.accountStatement);

/**
 * @swagger
 * /me/account-statement/export:
 *   get:
 *     summary: Download account statement as PDF
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: PDF download
 *         content:
 *           application/pdf: {}
 */
router.get('/account-statement/export', meController.accountStatementExport);

/**
 * @swagger
 * /me/payment-requests:
 *   get:
 *     summary: View own pending payment requests
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 */
router.get('/payment-requests', meController.getPaymentRequests);

router.get('/services', validate(meValidators.servicePurchases), meController.getMyServicePurchases);
router.get('/services/:purchaseId', validate(meValidators.servicePurchase), meController.getMyServicePurchase);
router.post('/services/:purchaseId/renew-quote', validate.strict(meValidators.serviceRenewalQuote, { stage: 2 }), meController.createMyServiceRenewalQuote);
router.post('/services/:purchaseId/renew', validate.strict(meValidators.serviceRenewal, { stage: 2 }), meController.renewMyServicePurchase);

/**
 * @swagger
 * /me/payment-request:
 *   post:
 *     summary: Submit a manual payment request
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [subscriptionId, method, amount]
 *             properties:
 *               subscriptionId: { type: string, format: uuid }
 *               method: { type: string, enum: [CASH, BANK_TRANSFER, ONLINE, POS] }
 *               amount: { type: number }
 *               notes: { type: string }
 *     responses:
 *       201:
 *         description: Payment request submitted
 */
router.post('/payment-request', validate.strict(meValidators.submitPaymentRequest, { stage: 2 }), meController.submitPaymentRequest);

/**
 * @swagger
 * /me/payment-requests/{id}/proof:
 *   post:
 *     summary: Upload bank receipt image for a payment request
 *     tags: [Me]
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
 *         description: Proof uploaded
 */
router.post(
  '/payment-requests/:id/proof',
  validate(meValidators.proofId),
  upload.image('image'),
  upload.handleMulterError,
  validate.allowBody([]), meController.uploadPaymentProof
);

// ── Aliases for web portal (uses /payments instead of /payment-requests) ──────
router.get('/payments', meController.getPaymentRequests);
router.post('/payments', validate.strict(meValidators.submitPaymentRequest, { stage: 2 }), meController.submitPaymentRequest);
router.post(
  '/payments/:id/proof',
  validate(meValidators.proofId),
  upload.image('image'),
  upload.handleMulterError,
  validate.allowBody([]), meController.uploadPaymentProof
);

// ── Subscription detail (member self-serve, no tenant context needed) ─────────
router.get('/subscriptions/:id', subscriptionsController.getMySubscriptionDetail);
router.get('/subscriptions/:id/qr-token', subscriptionsController.getSubscriptionQrToken);

// ── Attendance logs (cross-tenant, resolved via subscriptionId query param) ───
router.get('/attendance', meController.getMyAttendance);

// ── Wishlist / Saved Gyms ────────────────────────────────────────────────────
// ZKTeco Phase 3 (spec §14): the member's own biometric consent per gym; withdraw at any time.
router.get('/biometric-consents', require('../controllers/me-biometrics.controller').list);
router.delete(
  '/biometric-consents/:organizationId',
  validate.strict([require('express-validator').param('organizationId').isUUID().withMessage('Unknown gym')], { stage: 2 }),
  require('../controllers/me-biometrics.controller').withdraw
);

router.get('/saved-businesses', meController.getSavedGyms);
router.post('/saved-businesses/:businessId', validate.allowBody([]), meController.saveGym);
router.delete('/saved-businesses/:businessId', validate.allowBody([]), meController.unsaveGym);

/**
 * @swagger
 * /me/data-export:
 *   get:
 *     summary: Download everything GymsEra holds about the signed-in person (JSON, GLB-09)
 *     tags: [Me]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: The export document under `data`; `complete` is false and `unavailable` lists any gym that could not be read
 */
router.get('/data-export', meController.dataExport);

// ── Account deletion (AUTH-07): preflight → re-authenticated request → 30-day undo ──
router.get('/deletion-preflight', meController.deletionPreflight);
router.post('/request-deletion', validate.allowBody(['idToken', 'password', 'provider']), meController.requestDeletion);
router.post('/cancel-deletion', validate.allowBody([]), meController.cancelDeletion);

// ── Traveler Inbox ────────────────────────────────────────────────────────────
router.get('/inbox', meController.listMyInbox);
router.get('/inbox/:conversationId', meController.getMyConversation);
router.post('/inbox/:conversationId/reply', validate.allowBody(['clientMessageId', 'text']), meController.replyToMyConversation);
router.patch('/inbox/:conversationId/read', validate.allowBody([]), meController.markMyConversationRead);
// NEW-256: the traveller blocks / unblocks the gym of a conversation; Settings › Blocked lists them.
router.post('/inbox/:conversationId/block', validate.strict(moderationValidators.travellerConversation), moderationController.blockTraveller);
router.delete('/inbox/:conversationId/block', validate.strict(moderationValidators.travellerConversation), moderationController.unblockTraveller);
router.get('/blocks', moderationController.listMyBlocks);

router.get('/staff-status', meController.getStaffStatus);

/**
 * @swagger
 * /me/context:
 *   get:
 *     summary: Bootstrap context — organizations, branches and effective permissions
 *     description: >
 *       One call on login that drives the entire app shell. Returns every
 *       organization the user belongs to, the branches they can act in, and the
 *       exact permission keys they hold in each. The client uses this to decide
 *       what to render; the server still authorizes every request.
 *     tags: [Me]
 *     responses:
 *       200:
 *         description: User context with organizations, branches and permissions
 */
router.get('/context', require('../controllers/context.controller').getContext);

/**
 * @swagger
 * /me/bootstrap:
 *   get:
 *     summary: App-shell bootstrap — user, contexts, active tenant, quota, unread counts
 *     description: >
 *       One request after sign-in. Tenants come only from the caller's verified
 *       memberships; X-Organization-Id may only select one of them (404 otherwise).
 *       Supports ETag / If-None-Match (304). Cache-Control is private.
 *     tags: [Me]
 *     responses:
 *       200:
 *         description: Bootstrap payload
 *       304:
 *         description: Unchanged since the supplied ETag
 *       404:
 *         description: X-Organization-Id names a tenant the caller does not belong to
 */
router.get('/bootstrap', require('../controllers/context.controller').getBootstrap);

module.exports = router;

