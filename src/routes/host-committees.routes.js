const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const refusePlatformAdmin = require('../middleware/refusePlatformAdmin');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const validate = require('../middleware/validate');
const validators = require('../validators/committee.validator');
const controller = require('../controllers/committee.controller');

const router = Router();

// Private to the organization owner (or a role explicitly granted `committee.manage` org-wide).
// Platform admins never see or mutate committees.
router.use(
  authenticate,
  refusePlatformAdmin.committee,
  tenantContext.forTeamRoutes,
  can('committee.manage', { orgWide: true })
);

/**
 * @swagger
 * /host/committees:
 *   get:
 *     summary: List personal committees for the organization
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Committees with server-computed summaries }
 *       401: { description: Unauthorized }
 *       403: { description: Forbidden }
 */
router.get('/', validate(validators.list), controller.listCommittees);

/**
 * @swagger
 * /host/committees:
 *   post:
 *     summary: Create a personal committee and generate its round schedule
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Committee created with generated rounds and summary }
 *       401: { description: Unauthorized }
 *       403: { description: Forbidden }
 *       422: { description: Validation error }
 */
router.post('/', validate.strict(validators.create, { stage: 1 }), controller.createCommittee);

/**
 * @swagger
 * /host/committees/{committeeId}:
 *   get:
 *     summary: Get a personal committee with rounds, payments, and summary
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Committee detail }
 *       404: { description: Committee not found }
 */
router.get('/:committeeId', validate(validators.byId), controller.getCommittee);

/**
 * @swagger
 * /host/committees/{committeeId}:
 *   patch:
 *     summary: Update a personal committee (regenerates schedule if no payments exist)
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Committee updated }
 *       404: { description: Committee not found }
 *       409: { description: Schedule locked by recorded payments or committee archived }
 *       422: { description: Validation error }
 */
router.patch('/:committeeId', validate.strict(validators.update, { stage: 1 }), controller.updateCommittee);

/**
 * @swagger
 * /host/committees/{committeeId}:
 *   delete:
 *     summary: Archive (soft-delete) a personal committee
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Committee archived }
 *       404: { description: Committee not found }
 */
router.delete('/:committeeId', validate.strict(validators.byId, { stage: 1 }), controller.archiveCommittee);

/**
 * @swagger
 * /host/committees/{committeeId}/rounds/{roundId}/payments:
 *   post:
 *     summary: Record a payment (partial or full) for a committee round
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Payment recorded }
 *       404: { description: Committee or round not found }
 *       409: { description: Committee archived }
 *       422: { description: Validation error or overpayment }
 */
router.post(
  '/:committeeId/rounds/:roundId/payments',
  validate.strict(validators.recordPayment, { stage: 1 }),
  controller.recordRoundPayment
);

/**
 * @swagger
 * /host/committees/{committeeId}/payments/{paymentId}:
 *   patch:
 *     summary: Edit a recorded committee payment
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Payment updated }
 *       404: { description: Committee or payment not found }
 *       409: { description: Committee archived }
 *       422: { description: Validation error or overpayment }
 */
router.patch(
  '/:committeeId/payments/:paymentId',
  validate.strict(validators.updatePayment, { stage: 1 }),
  controller.updatePayment
);

/**
 * @swagger
 * /host/committees/{committeeId}/payments/{paymentId}:
 *   delete:
 *     summary: Remove a recorded committee payment
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Payment removed }
 *       404: { description: Committee or payment not found }
 *       409: { description: Committee archived }
 */
router.delete(
  '/:committeeId/payments/:paymentId',
  validate.strict(validators.deletePayment, { stage: 1 }),
  controller.deletePayment
);

/**
 * @swagger
 * /host/committees/{committeeId}/payout:
 *   post:
 *     summary: Record payout received for a personal committee
 *     tags: [Host]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Payout recorded }
 *       404: { description: Committee not found }
 *       409: { description: Committee archived }
 *       422: { description: Validation error }
 */
router.post(
  '/:committeeId/payout',
  validate.strict(validators.recordPayout, { stage: 1 }),
  controller.recordPayout
);

module.exports = router;

