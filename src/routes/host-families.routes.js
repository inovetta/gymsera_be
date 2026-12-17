const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');

const router = Router();
router.post('/families/:familyId/members/contactless', authenticate, tenantContext, validate.allowBody(['slotNumber', 'relationship', 'contactlessMember', 'deskConsent']), controller.addDeskMember);
module.exports = router;
