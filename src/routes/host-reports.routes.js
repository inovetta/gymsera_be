const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const reportsController = require('../controllers/reports.controller');

const router = Router();
router.get('/services', authenticate, tenantContext, reportsController.serviceRevenueReport);

module.exports = router;
