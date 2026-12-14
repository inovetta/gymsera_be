const validate = require('../middleware/validate');
/**
 * Approvals routes — the inbox and the policies behind it.
 */
const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const can = require('../middleware/can');
const { attachGrants } = require('../middleware/can');
const controller = require('../controllers/approvals.controller');
const subscriptionsValidators = require('../validators/subscriptions.validator');
const accessService = require('../services/access.service');
const { createError } = require('../utils/response.utils');

const router = Router();
router.use(authenticate, tenantContext);

// Approval bodies retain the original stage-2 allow-list for every action.
// Only members.create gained a typed optional gymGender field.
const validateApprovalBody = async (req, res, next) => {
  const request = await req.tenantDb.models.ApprovalRequest.findByPk(req.params.id, { attributes: ['actionKey'] });
  if (request?.actionKey === 'members.create') {
    return validate.strict([subscriptionsValidators.gymGender], { allow: ['reason'], stage: 2 })(req, res, next);
  }
  return validate.allowBody(['reason'])(req, res, next);
};

// Resolve action permissions against the approval's own branch. A route-level
// org-wide check rejects branch-scoped approvers before the controller can apply
// the gender-scope 404 rule or verify which member the request concerns.
const attachApprovalBranchGrants = (permissionKey = null) => async (req, _res, next) => {
  try {
    const row = await req.tenantDb.models.ApprovalRequest.findByPk(req.params.id, {
      attributes: ['id', 'branchId'],
    });
    if (!row) return next(createError('Approval not found', 404, 'not_found'));
    const branchId = row.branchId || null;
    const grants = await accessService.resolve(
      req.tenantDb,
      req.tenantDb.organizationId || req.user.organizationId,
      req.user.id || req.user.sub,
      branchId,
    );
    if (permissionKey && !grants.has(permissionKey)) {
      return next(createError('You do not have permission to access this approval', 403, 'permission_denied'));
    }
    req.grants = grants;
    req.branchId = branchId;
    req.organizationId = req.tenantDb.organizationId || req.user.organizationId;
    return next();
  } catch (err) {
    return next(err);
  }
};

const hideOutOfScopeApproval = async (req, _res, next) => {
  try {
    const exists = await req.tenantDb.models.ApprovalRequest.findByPk(req.params.id, { attributes: ['id'] });
    // Let the established permission gate decide the response for an unknown ID:
    // org-wide approvers get the normal 404, while branch-only callers retain 403.
    if (!exists) return next();
    await controller.assertApprovalInGenderScope(req, req.params.id);
    return next();
  } catch (err) {
    return next(err);
  }
};
// Keep SEC-06 route introspection and the stage-2 contract truthful while the
// runtime validator selects the stricter gender check only for members.create.
validateApprovalBody.__strictAllowed = ['reason', 'gymGender'];
validateApprovalBody.__strictStage = 2;

/**
 * @swagger
 * /approvals:
 *   get:
 *     summary: Requests waiting on the caller
 *     tags: [Approvals]
 *     parameters:
 *       - { in: query, name: status, schema: { type: string, enum: [PENDING, APPROVED, REJECTED, ALL] } }
 *     responses:
 *       200: { description: Approval requests scoped to branches the caller can decide for }
 */
router.get('/', can.atAnyBranch('approvals.view'), controller.list);

/**
 * @swagger
 * /approvals/mine:
 *   get:
 *     summary: Requests the caller submitted
 *     description: Needs no permission — everyone can see what they themselves asked for.
 *     tags: [Approvals]
 */
router.get('/mine', attachGrants({ orgWide: true }), controller.listMine);

/**
 * @swagger
 * /approvals/policies:
 *   get:
 *     summary: Who decides which actions, and within what SLA
 *     tags: [Approvals]
 */
router.get('/policies', can('approvals.view', { orgWide: true }), controller.listPolicies);

/**
 * @swagger
 * /approvals/policies/{actionKey}:
 *   put:
 *     summary: Set the approval policy for an action
 *     tags: [Approvals]
 */
router.put('/policies/:actionKey', can('roles.manage', { orgWide: true }), validate.allowBody(['branchId', 'approverPermission', 'minApproverLevel', 'slaHours', 'escalateToLevel', 'autoExpireHours']), controller.upsertPolicy);

/**
 * @swagger
 * /approvals/{id}/approve:
 *   post:
 *     summary: Approve a request and execute it
 *     description: >
 *       Re-validates and then runs the same command handler the direct path uses.
 *       The status transition is a conditional UPDATE, so two approvers racing
 *       cannot both execute.
 *     tags: [Approvals]
 *     responses:
 *       200: { description: Approved and executed }
 *       409: { description: Already decided by someone else }
 */
router.post('/:id/approve', hideOutOfScopeApproval, can('approvals.decide', { orgWide: true }), validateApprovalBody, controller.approve);

/**
 * @swagger
 * /approvals/{id}/reject:
 *   post:
 *     summary: Reject a request, with a reason
 *     tags: [Approvals]
 */
router.post('/:id/reject', hideOutOfScopeApproval, can('approvals.decide', { orgWide: true }), validate.allowBody(['reason']), controller.reject);

/**
 * @swagger
 * /approvals/{id}/collect:
 *   post:
 *     summary: Mark a still-PENDING request as collected — cash already in hand
 *     description: >
 *       For request-tier "Add member" submissions: lets whoever is physically
 *       holding the payment mark it collected immediately, rather than that
 *       attribution silently becoming whoever later approves the request.
 *       Requires payments.record on the request's own branch — checked inside
 *       the service, not here, since the branch isn't known from the URL.
 *     tags: [Approvals]
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               method: { type: string, enum: [CASH, BANK_TRANSFER, CARD, WALLET] }
 *               notes:  { type: string }
 *     responses:
 *       200: { description: Marked as collected }
 *       409: { description: Already collected, or already decided }
 */
router.post('/:id/collect', attachApprovalBranchGrants(), validate.allowBody(['method', 'notes']), controller.collect);

/**
 * @swagger
 * /approvals/{id}/cancel:
 *   post:
 *     summary: Withdraw your own pending request
 *     tags: [Approvals]
 */
router.post('/:id/cancel', attachApprovalBranchGrants(), validate.allowBody([]), controller.cancel);

module.exports = router;
