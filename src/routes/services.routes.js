const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const optionalAuthenticate = require('../middleware/optional-authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/service-catalog.controller');
const publicBranchTenantContext = tenantContext.forPublicBranchRoutes;
const { createError } = require('../utils/response.utils');

const router = Router();
const requireBranchId = (req, _res, next) => (req.query.branchId
  ? next()
  : next(createError('Select a branch for services.', 422, 'branch_required')));

router.get('/', optionalAuthenticate, requireBranchId, publicBranchTenantContext, controller.publicList);
router.use(authenticate, tenantContext);
router.post('/quote', validate.allowBody(['serviceId', 'optionId', 'branchId', 'quantity', 'idempotencyKey']), controller.quote);
router.post('/:serviceId/purchases', validate.allowBody(['quoteId', 'idempotencyKey']), controller.purchase);

module.exports = router;
