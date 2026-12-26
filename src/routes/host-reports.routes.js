const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const reportsController = require('../controllers/reports.controller');
const familyReportAccess = require('../middleware/familyReportAccess');

const router = Router();
router.get('/services', authenticate, tenantContext, reportsController.serviceRevenueReport);
router.get('/families', authenticate, tenantContext, familyReportAccess, reportsController.familyReport);

module.exports = router;
