const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const familyTenantContext = tenantContext.forFamilyRoutes;
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();
router.post('/quote', authenticate, familyTenantContext, validate.allowBody(['familyId', 'pricingOptionId', 'concession']), controller.quote);
router.post('/', authenticate, familyTenantContext, validate.allowBody(['familyId', 'quoteId', 'idempotencyKey']), controller.checkout);
module.exports = router;
