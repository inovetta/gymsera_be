const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/service-catalog.controller');

const router = Router();
router.use(authenticate, tenantContext);
router.get('/', controller.publicList);
router.post('/quote', validate.allowBody(['serviceId', 'optionId', 'branchId', 'quantity', 'idempotencyKey']), controller.quote);

module.exports = router;
