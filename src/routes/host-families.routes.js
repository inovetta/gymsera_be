const { Router } = require('express');
const authenticate = require('../middleware/authenticate');
const tenantContext = require('../middleware/tenantContext');
const validate = require('../middleware/validate');
const controller = require('../controllers/family-invitations.controller');
const { createError } = require('../utils/response.utils');
const branchAccess = require('../utils/branchAccess.utils');
const access = require('../services/access.service');
const { familyBranchGrants } = require('../services/family-access.service');

const router = Router();
const staffQuoteAccess = async (req, _res, next) => {
  try {
    let branchId = req.body.branchId || req.branchId;
    if (req.body.familyId) {
      const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.body.familyId }, order: [['id', 'ASC']] });
      if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
      branchId = family.branchId;
    }
    if (!branchId) return next(createError('branchId is required.', 422, 'validation_failed'));
    const grants = await familyBranchGrants(req, branchId);
    if (!grants.has('members.create')) return next(createError('Member creation permission is required.', 403, 'permission_denied'));
    req.grants = grants;
    req.branchId = branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyPayerSearchAccess = async (req, _res, next) => {
  try {
    const branchId = req.query.branchId;
    if (!branchId) return next(createError('branchId is required.', 422, 'validation_failed'));
    const grants = await familyBranchGrants(req, branchId);
    if (!grants.has('members.create')) return next(createError('Member creation permission is required.', 403, 'permission_denied'));
    req.grants = grants;
    req.branchId = branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyDraftDiscardAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findByPk(req.params.familyId);
    if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('members.create')) return next(createError('Member creation permission is required.', 403, 'permission_denied'));
    const members = await req.tenantDb.models.FamilyMember.findAll({ where: { familySubscriptionId: family.id, branchId: family.branchId }, order: [['slotNumber', 'ASC'], ['id', 'ASC']] });
    for (const member of members) {
      if (require('../services/family-purchase.service').isReleasedFamilyMemberState(member.state)) continue;
      await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
        memberId: member.userId || member.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
      });
    }
    req.family = family;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) {
    if (Number(err?.statusCode) === 404) return next(createError('Family not found.', 404, 'family_not_found'));
    return next(err);
  }
};
const staffCheckoutAccess = async (req, _res, next) => {
  try {
    const quote = await req.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: req.body.quoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
    const familyId = quote?.pricingSnapshot?.familyId;
    const family = familyId && await req.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId }, order: [['id', 'ASC']] });
    if (!family) return next(createError('Family quote not found.', 404, 'family_quote_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('members.create.direct')) return next(createError('Direct member creation permission is required.', 403, 'permission_denied'));
    if (req.body.paymentCollected === true && !grants.has('payments.record.direct')) return next(createError('Direct payment recording permission is required.', 403, 'permission_denied'));
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyRenewalAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('subscriptions.create')) return next(createError('Subscription creation permission is required.', 403, 'permission_denied'));
    req.family = family;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyRenewalDirectAccess = (req, _res, next) => {
  if (!req.grants?.has('subscriptions.create.direct')) return next(createError('Direct subscription creation permission is required.', 403, 'permission_denied'));
  return next();
};
const familyMemberReadAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: req.params.memberId, familySubscriptionId: family.id }, order: [['id', 'ASC']] });
    if (!family || !member || member.branchId !== family.branchId) return next(createError('Family member not found.', 404, 'family_member_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('family.view')) return next(createError('Family view permission is required.', 403, 'permission_denied'));
    await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: member.userId || member.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
    });
    req.family = family;
    req.familyMember = member;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyMemberManageAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: req.params.memberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']] });
    if (!family || !member) return next(createError('Family member not found.', 404, 'family_member_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('family.manage')) return next(createError('Family management permission is required.', 403, 'permission_denied'));
    await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: member.userId || member.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
    });
    req.family = family;
    req.familyMember = member;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyDeskIdentityAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: req.params.memberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']] });
    if (!family || !member) return next(createError('Family member not found.', 404, 'family_member_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('family.manage') || !grants.has('members.create.direct')) return next(createError('Family management and direct member creation permissions are required.', 403, 'permission_denied'));
    req.family = family;
    req.familyMember = member;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyMemberFreezeAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    const member = family && await req.tenantDb.models.FamilyMember.findOne({ where: { id: req.params.memberId, familySubscriptionId: family.id, branchId: family.branchId }, order: [['id', 'ASC']] });
    if (!family || !member || !member.memberSubscriptionId) return next(createError('Family member subscription not found.', 404, 'family_member_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('subscriptions.pause.direct')) return next(createError('Direct subscription pause permission is required.', 403, 'permission_denied'));
    await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: member.userId || member.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
    });
    req.family = family;
    req.familyMember = member;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyCancelAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('subscriptions.cancel')) return next(createError('Subscription cancellation permission is required.', 403, 'permission_denied'));
    req.family = family;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyRefundAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('payments.refund')) return next(createError('Refund permission is required.', 403, 'permission_denied'));
    const members = await req.tenantDb.models.FamilyMember.findAll({
      where: {
        familySubscriptionId: family.id, branchId: family.branchId,
        state: { [require('sequelize').Op.notIn]: ['REMOVED', 'REPLACED'] },
      }, order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    });
    for (const member of members) {
      await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
        memberId: member.userId || member.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
      });
    }
    req.family = family;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyMemberAddAccess = async (req, _res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    if (!family) return next(createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('family.manage') || !grants.has('members.create')) return next(createError('Family management and member creation permissions are required.', 403, 'permission_denied'));
    let slot;
    if (req.body.quoteId) {
      const quote = await req.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: req.body.quoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      if (!quote || quote.pricingSnapshot?.familyId !== family.id) return next(createError('Family member quote not found.', 404, 'family_quote_not_found'));
      slot = await req.tenantDb.models.FamilyMember.findOne({ where: { id: quote.pricingSnapshot.familyMemberId, familySubscriptionId: family.id }, order: [['id', 'ASC']] });
    } else {
      slot = await req.tenantDb.models.FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: Number(req.body.slotNumber) }, order: [['id', 'ASC']] });
    }
    if (slot) await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId: slot.userId || slot.contactlessMemberId, branchId: family.branchId, genderScope: grants.genderScope,
    });
    req.family = family;
    req.grants = grants;
    req.branchId = family.branchId;
    return next();
  } catch (err) { return next(err); }
};
const familyRosterListAccess = async (req, _res, next) => {
  try {
    const branchId = req.query.branchId || null;
    const owner = await branchAccess.hasAllBranches(req);
    let permitted = owner ? null : await branchAccess.branchIdsWithPermission(req, 'family.view');
    if (!branchId && permitted !== null && !permitted.length) return next(createError('Family view permission is required.', 403, 'permission_denied'));
    if (branchId) {
      const grants = await familyBranchGrants(req, branchId);
      if (!grants.has('family.view')) return next(createError('Family view permission is required.', 403, 'permission_denied'));
      req.grants = grants;
      req.branchId = branchId;
    } else if (owner) req.grants = access.ownerGrants();
    req.permittedBranchIds = permitted;
    return next();
  } catch (err) { return next(err); }
};
router.get('/families/staff/payer-search', authenticate, tenantContext, familyPayerSearchAccess, controller.searchFamilyPayers);
router.get('/families', authenticate, tenantContext, familyRosterListAccess, controller.listHostFamilies);
router.get('/families/:familyId', authenticate, tenantContext, controller.getHostFamily);
router.post('/families/staff/quote', authenticate, tenantContext, validate.allowBody(['familyId', 'familyPlanId', 'pricingOptionId', 'branchId', 'primaryMemberId', 'members', 'concession', 'waiveJoiningFee', 'waiverReason']), staffQuoteAccess, controller.staffQuote);
router.post('/families/staff/:familyId/discard-draft', authenticate, tenantContext, validate.allowBody([]), familyDraftDiscardAccess, controller.discardFamilyDraft);
router.post('/families/staff', authenticate, tenantContext, validate.allowBody(['quoteId', 'idempotencyKey', 'paymentCollected', 'collectionMethod']), staffCheckoutAccess, controller.staffCheckout);
router.post('/families/:familyId/renew-quote', authenticate, tenantContext, validate.allowBody(['pricingOptionId']), familyRenewalAccess, controller.familyRenewQuote);
router.post('/families/:familyId/renew', authenticate, tenantContext, validate.allowBody(['quoteId', 'idempotencyKey']), familyRenewalAccess, familyRenewalDirectAccess, controller.renewFamily);
router.post('/families/:familyId/members/:memberId/freeze', authenticate, tenantContext, validate.allowBody(['freezeFrom', 'freezeTo', 'reason']), familyMemberFreezeAccess, controller.freezeFamilyMember);
router.post('/families/:familyId/cancel', authenticate, tenantContext, validate.allowBody(['reason']), familyCancelAccess, controller.cancelFamilyAsStaff);
router.get('/families/:familyId/refund-quote', authenticate, tenantContext, familyRefundAccess, controller.familyRefundQuote);
router.post('/families/:familyId/members/contactless', authenticate, tenantContext, validate.allowBody(['slotNumber', 'relationship', 'contactlessMember', 'deskConsent']), controller.addDeskMember);
router.post('/families/:familyId/members/add-quote', authenticate, tenantContext, validate.allowBody(['identityType', 'slotNumber', 'email', 'contactlessMember', 'relationship', 'deskConsent']), familyMemberAddAccess, controller.quoteFamilyMemberAdd);
router.post('/families/:familyId/members/add', authenticate, tenantContext, validate.allowBody(['quoteId', 'idempotencyKey']), familyMemberAddAccess, controller.applyFamilyMemberAdd);
router.post('/families/:familyId/members/:memberId/remove-preview', authenticate, tenantContext, validate.allowBody([]), familyMemberManageAccess, controller.previewFamilyMemberRemoval);
router.post('/families/:familyId/members/:memberId/remove', authenticate, tenantContext, validate.allowBody(['reason', 'idempotencyKey']), familyMemberManageAccess, controller.removeFamilyMember);
router.post('/families/:familyId/members/:memberId/replace-preview', authenticate, tenantContext, validate.allowBody(['replacement', 'relationship']), familyMemberManageAccess, async (req, res, next) => {
  try {
    if (!req.grants.has('members.create')) return next(createError('Member creation permission is required.', 403, 'permission_denied'));
    return controller.previewFamilyMemberReplacement(req, res, next);
  } catch (err) { return next(err); }
});
router.post('/families/:familyId/members/:memberId/replace', authenticate, tenantContext, validate.allowBody(['quoteId', 'reason', 'idempotencyKey']), familyMemberManageAccess, async (req, res, next) => {
  try {
    if (!req.grants.has('members.create.direct')) return next(createError('Direct member creation permission is required; submit a members.create action request instead.', 403, 'permission_denied'));
    return controller.replaceFamilyMember(req, res, next);
  } catch (err) { return next(err); }
});
router.post('/families/:familyId/members/:memberId/complete-desk-identity', authenticate, tenantContext, validate.allowBody(['identity', 'deskConsent', 'fingerprintEnrollmentRequested']), familyDeskIdentityAccess, controller.completeFamilyDeskIdentity);
router.get('/families/:familyId/members/:memberId/print-card', authenticate, tenantContext, familyMemberReadAccess, controller.printFamilyMemberCard);
module.exports = router;
