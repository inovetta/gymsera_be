const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/subscriptions.controller');

const router = Router();

// Require auth and tenant context for all member subroutes
router.use(authenticate, tenantContext.forMemberRoutes);

router.get('/branches/:branchId/subscription-status', controller.getMemberBranchSubscriptionStatus);
router.get('/subscriptions/:id/upgrade-options', controller.getUpgradeOptions);
router.get('/subscriptions/:id/upgrade-quote', controller.upgradeQuote);
router.post('/subscriptions/:id/upgrade', validate.allowBody(['newPlanId', 'planId', 'pricingOptionId', 'membershipType', 'quoteId']), controller.upgradeSubscription);

module.exports = router;
