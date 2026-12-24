const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const familyTenantContext = require('../middleware/familyTenantContext').forFamilyRoutes;
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();
router.post('/quote', authenticate, familyTenantContext, validate.allowBody(['familyId', 'pricingOptionId', 'concession']), controller.quote);
router.post('/', authenticate, familyTenantContext, validate.allowBody(['familyId', 'quoteId', 'idempotencyKey']), controller.checkout);
module.exports = router;
