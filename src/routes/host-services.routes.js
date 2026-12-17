const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/service-catalog.controller');
const purchasesController = require('../controllers/service-purchases.controller');

const router = Router();
router.use(authenticate, tenantContext);

router.get('/', controller.list);
router.post('/purchases', validate.allowBody(['memberId', 'serviceId', 'optionId', 'quantity', 'method', 'idempotencyKey']), controller.receptionSale);
router.get('/purchases', purchasesController.list);
router.get('/purchases/:purchaseId', purchasesController.get);
router.post('/purchases/:purchaseId/cancel', validate.allowBody(['reason']), purchasesController.cancel);
router.post('/', validate.allowBody(['branchId', 'name', 'description', 'serviceType', 'status', 'visibility', 'options']), controller.create);
router.get('/:serviceId', controller.get);
router.get('/:serviceId/pricing-preview', controller.pricingPreview);
router.patch('/:serviceId', validate.allowBody(['name', 'description', 'status']), controller.update);
router.post('/:serviceId/options', validate.allowBody(['label', 'durationType', 'durationValue', 'price', 'currency', 'sessionCount', 'trainerId', 'effectiveFrom', 'effectiveTo', 'status']), controller.createOption);
router.patch('/:serviceId/options/:optionId', validate.allowBody(['label', 'durationType', 'durationValue', 'price', 'currency', 'sessionCount', 'trainerId', 'effectiveFrom', 'effectiveTo', 'status']), controller.updateOption);
router.post('/:serviceId/options/:optionId/deactivate', validate.allowBody(['reason']), controller.deactivateOption);
router.post('/:serviceId/options/:optionId/duplicate', validate.allowBody(['label', 'price', 'durationType', 'durationValue', 'sessionCount']), controller.duplicateOption);

module.exports = router;
