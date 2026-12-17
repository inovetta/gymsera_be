const { Router } = require('express');
const controller     = require('../controllers/payments.controller');
const validators     = require('../validators/payments.validator');
const validate       = require('../middleware/validate');
const authenticate   = require('../middleware/authenticate');
const tenantContext  = require('../middleware/tenantContext');
const upload         = require('../middleware/upload');

const router = Router();

// All payment routes require auth + tenant context. Permission enforcement moved
// into the controller (see hasBranchAccess in payments.controller.js) — this used
// to be a blanket `authorize('GYM_HOST', 'BRANCH_MANAGER')` here, which rejected
// every team member whose access comes from the role_assignments RBAC system
// (they never carry that literal legacy role string) before the request ever
// reached a single permission-aware check. That made the entire payments module
// — record, list, verify, collect, invoices — unusable for any team member no
// matter what the permission catalogue granted them.
router.use(authenticate, tenantContext);

/**
 * @swagger
 * tags:
 *   name: Payments
 *   description: Payment recording, verification, and invoicing
 */

/**
 * @swagger
 * /payments:
 *   post:
 *     summary: Record a payment for a member (cash / bank / card / wallet)
 *     tags: [Payments]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [userId, method, amount]
 *             properties:
 *               userId:               { type: string, format: uuid }
 *               paymentFor:
 *                 type: string
 *                 enum: [MEMBERSHIP, TRAINER, PRODUCT, OTHER, SERVICE]
 *               referenceEntityId:    { type: string, format: uuid }
 *               quoteId:              { type: string, format: uuid, description: Required for SERVICE payments }
 *               method:
 *                 type: string
 *                 enum: [CASH, BANK_TRANSFER, CARD, WALLET, ONLINE, POS, TEST]
 *                 description: Use TEST method with X-Test-Payment-Key header for dev/QA (forbidden in production) — auto-completes as paid
 *               gatewayName:          { type: string }
 *               gatewayTransactionId: { type: string }
 *               amount:               { type: number, minimum: 0.01 }
 *               currency:             { type: string, default: PKR }
 *               notes:                { type: string }
 *     parameters:
 *       - in: header
 *         name: X-Test-Payment-Key
 *         schema: { type: string }
 *         description: Required only when method is TEST in non-production (dev/QA only, forbidden in production — matches PAYMENT_TEST_KEY env var)
 *     responses:
 *       201:
 *         description: Payment recorded; invoice auto-generated for membership payments
 */
const idempotency = require('../middleware/idempotency');
const { hasBranchAccess, assertAtBranch } = require('../utils/branchAccess.utils');

const requirePaymentBranchAccess = async (req, _res, next) => {
  try {
    // NEW-365: a payment against a membership is at that membership's branch, whatever the body says.
    let branchId = req.body?.branchId || null;
    const paymentFor = req.body?.paymentFor || 'MEMBERSHIP';
    const { MemberSubscription } = req.tenantDb?.models || {};
    if (paymentFor === 'SERVICE') {
      const resolved = await require('../services/service-payment-context.service').resolveServicePaymentContext({
        models: req.tenantDb.models,
        actorUserId: req.user?.id || req.user?.sub,
        userId: req.body?.userId,
        purchaseId: req.body?.referenceEntityId,
        quoteId: req.body?.quoteId,
        branchId,
        amount: req.body?.amount,
        allowStaff: true,
      });
      branchId = resolved.branchId;
      req.resolvedServicePurchase = resolved.purchase;
    } else if (paymentFor === 'MEMBERSHIP' && MemberSubscription && typeof req.body?.referenceEntityId === 'string') {
      const subscription = await MemberSubscription.findByPk(req.body.referenceEntityId, {
        attributes: ['id', 'branchId'],
      });
      assertAtBranch(branchId, subscription?.branchId, 'That membership');
      branchId = subscription?.branchId || branchId;
    } else if (paymentFor === 'MEMBERSHIP' && MemberSubscription && req.body?.userId) {
      const { Op } = require('sequelize');
      const where = {
        userId: req.body.userId,
        status: { [Op.in]: ['PENDING', 'ACTIVE', 'FROZEN', 'EXPIRED'] },
        ...(branchId ? { branchId } : {}),
      };
      const subscriptions = await MemberSubscription.findAll({
        where: {
          ...where,
        },
        attributes: ['id', 'branchId'],
        order: [['subscribedAt', 'DESC']],
      });
      if (subscriptions.length !== 1) {
        const code = subscriptions.length === 0 ? 'membership_required' : 'membership_ambiguous';
        const err = new Error(
          subscriptions.length === 0
            ? 'A unique open membership is required for a membership payment'
            : 'The payment must identify one membership because this member has multiple open memberships'
        );
        err.statusCode = 422;
        err.code = code;
        if (subscriptions.length > 1) {
          err.details = { choices: subscriptions.map((subscription) => ({ id: subscription.id, branchId: subscription.branchId })) };
        }
        return next(err);
      }
      req.resolvedMembershipId = subscriptions[0].id;
      branchId = subscriptions[0].branchId;
    } else if (paymentFor === 'MEMBERSHIP') {
      const err = new Error('A membership is required for a membership payment');
      err.statusCode = 422;
      err.code = 'membership_required';
      return next(err);
    }
    if (!(await hasBranchAccess(req, branchId, 'payments.record'))) {
      const err = new Error(
        branchId
          ? 'You do not have permission to record payments at this branch'
          : 'A branch is required to record this payment'
      );
      err.statusCode = branchId ? 403 : 400;
      return next(err);
    }
    req.resolvedBranchId = branchId;
    next();
  } catch (err) {
    next(err);
  }
};

router.post(
  '/',
  idempotency({ required: true }),
  requirePaymentBranchAccess,
  // TEST payment key guard — only enforced when method === TEST (impossible in production)
  (req, _res, next) => {
    if (req.body && req.body.method === 'TEST') {
      if (process.env.NODE_ENV === 'production') {
        const err = new Error('TEST payment method is not allowed in production');
        err.statusCode = 403;
        return next(err);
      }
      const key = req.headers['x-test-payment-key'];
      const expected = process.env.PAYMENT_TEST_KEY;
      if (!expected || !key || key !== expected) {
        const err = new Error('Invalid or missing X-Test-Payment-Key header for TEST payment method');
        err.statusCode = 403;
        return next(err);
      }
    }
    next();
  },
  validate.strict(validators.recordPayment, { stage: 2, allow: ['startDate', 'reason', 'waiveJoiningFee', 'quoteId'] }),
  controller.recordPayment
);

/**
 * @swagger
 * /payments:
 *   get:
 *     summary: List payments for the gym (host/manager view)
 *     tags: [Payments]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: userId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: branchId
 *         schema: { type: string, format: uuid }
 *         description: Filter by branch
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [PENDING, STAFF_COLLECTED, COMPLETED, FAILED, REFUNDED, EXPIRED] }
 *       - in: query
 *         name: method
 *         schema: { type: string, enum: [CASH, BANK_TRANSFER, CARD, WALLET] }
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
 *         schema: { type: integer, default: 20, maximum: 100 }
 *     responses:
 *       200:
 *         description: Paginated list of payments
 */
router.get('/', validate(validators.listPayments), controller.listPayments);
router.get('/:id', controller.getPaymentById);

/**
 * @swagger
 * /payments/{id}/verify:
 *   post:
 *     summary: Tenant final approval — marks PENDING or STAFF_COLLECTED payment as COMPLETED
 *     description: >
 *       Requires `payments.verify` on the payment's own branch — resolved
 *       server-side from the payment record, never from a client-supplied
 *       branchId. The owner always passes. Enforced inside the controller
 *       (see hasPaymentAccess) rather than here, because the permission is
 *       branch-scoped and the branch isn't known until the payment is loaded.
 *     tags: [Payments]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Payment verified; linked invoice marked PAID; subscription activated
 *       403:
 *         description: Caller does not hold payments.verify on this payment's branch
 *       409:
 *         description: Payment is not in a verifiable state
 */
router.post('/:id/verify', validate.strict(validators.verifyPayment, { stage: 2 }), controller.verifyPayment);

/**
 * @swagger
 * /payments/{id}/action:
 *   post:
 *     summary: Act on a payment — collect (staff step 1), verify (tenant final step 2), or reject
 *     tags: [Payments]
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
 *             required: [action]
 *             properties:
 *               action:
 *                 type: string
 *                 enum: [collect, verify, reject]
 *                 description: |
 *                   collect — staff marks PENDING → STAFF_COLLECTED (step 1 of 2)
 *                   verify  — GYM_HOST only; PENDING or STAFF_COLLECTED → COMPLETED (step 2 of 2; activates subscription)
 *                   reject  — either role; marks as FAILED
 *               notes: { type: string }
 *               rejectedReason: { type: string }
 *     responses:
 *       200:
 *         description: Payment action applied
 *       403:
 *         description: Only gym host can verify payments
 */
router.post(
  '/:id/action',
  validate.allowBody(['action', 'notes', 'rejectedReason', 'waiveJoiningFee', 'startDate', 'reason', 'shift', 'method', 'gymGender']),
  validate(validators.paymentAction),
  controller.verifyOrReject
);

/**
 * @swagger
 * /payments/{id}/proof:
 *   post:
 *     summary: Upload bank receipt / proof image for a payment
 *     tags: [Payments]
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
 *         description: Proof uploaded
 */
router.get('/:id/proof', controller.getProof);
router.post('/:id/proof', upload.image('image'), upload.handleMulterError, validate.allowBody([]), controller.uploadProof);

/**
 * @swagger
 * /payments/{id}/printed:
 *   post:
 *     summary: Record that a thermal receipt was printed for this payment
 *     description: >
 *       Fire-and-forget audit ping from the app after a successful print —
 *       nothing depends on this succeeding; it only closes the "the customer
 *       says they never got a receipt" dispute path with an actual record.
 *     tags: [Payments]
 *     responses:
 *       200: { description: Recorded }
 */
router.post('/:id/printed', validate.allowBody([]), controller.markPrinted);

/**
 * @swagger
 * /payments/collection-action:
 *   post:
 *     summary: Staff batch-marks PENDING payments as STAFF_COLLECTED (step 1 of 2-step verification)
 *     tags: [Payments]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [paymentIds]
 *             properties:
 *               paymentIds:
 *                 type: array
 *                 items: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Payments marked as collected
 */
router.post('/collection-action', validate.allowBody(['paymentIds', 'method', 'startDate', 'reason', 'waiveJoiningFee']), validate(validators.collectionAction), controller.collectionAction);

router.post(
  '/:id/refund',
  idempotency({ required: true }),
  validate.allowBody(['amount', 'reason', 'idempotencyKey']),
  controller.refundPayment
);

/**
 * @swagger
 * /invoices/{id}:
 *   get:
 *     summary: Get invoice detail
 *     tags: [Payments]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Invoice detail
 *       404:
 *         description: Invoice not found
 */

module.exports = router;
