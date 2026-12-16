const { body, query, param } = require('express-validator');

const limit = (field) => body(field).optional({ nullable: true }).isInt({ min: 1 }).withMessage(`${field} must be a positive integer or null`);

const programmeRead = [query('branchId').optional().isUUID(4)];
const programmeWrite = [
  body('branchId').optional({ nullable: true }).isUUID(4),
  body('enabled').isBoolean(),
  body('defaultDiscount').isObject(),
  body('defaultDiscount.type').isIn(['PERCENT', 'FIXED_AMOUNT']),
  body('defaultDiscount.value').isFloat({ min: 0 }),
  body('defaultDiscount.maxDiscountAmount').optional({ nullable: true }).isFloat({ min: 0 }),
  limit('totalLimit'), limit('yearlyLimit'),
  body('invitationValidityDays').optional().isInt({ min: 1, max: 90 }),
  body('eligiblePricingOptionIds').optional().isArray(),
  body('eligiblePricingOptionIds.*').optional().isUUID(4),
];
const partnerList = [query('branchId').optional().isUUID(4), query('status').optional().isIn(['ACTIVE', 'SUSPENDED', 'ENDED']), query('cursor').optional().isUUID(4), query('limit').optional().isInt({ min: 1, max: 100 })];
const partnerCreate = [
  body('branchId').optional({ nullable: true }).isUUID(4), body('memberId').optional().isUUID(4), body('userId').optional().isUUID(4),
  body('discountOverride').optional({ nullable: true }).isObject(),
  body('discountOverride.type').optional().isIn(['PERCENT', 'FIXED_AMOUNT']), body('discountOverride.value').optional().isFloat({ min: 0 }),
  body('discountOverride.maxDiscountAmount').optional({ nullable: true }).isFloat({ min: 0 }),
  limit('totalLimit'), limit('yearlyLimit'), body('validUntil').optional({ nullable: true }).isISO8601({ strict: true, strictSeparator: true }),
  body('notes').optional({ nullable: true }).isString().isLength({ max: 2000 }),
];
const partnerUpdate = [
  body('discountOverride').optional({ nullable: true }).isObject(),
  body('discountOverride.type').optional().isIn(['PERCENT', 'FIXED_AMOUNT']), body('discountOverride.value').optional().isFloat({ min: 0 }),
  body('discountOverride.maxDiscountAmount').optional({ nullable: true }).isFloat({ min: 0 }),
  limit('totalLimit'), limit('yearlyLimit'), body('validUntil').optional({ nullable: true }).isISO8601({ strict: true, strictSeparator: true }),
  body('notes').optional({ nullable: true }).isString().isLength({ max: 2000 }),
];
const byPartnerId = [param('partnerId').isUUID(4)];
const partnerDetail = [...byPartnerId, query('cursor').optional().isUUID(4), query('limit').optional().isInt({ min: 1, max: 100 })];
const partnerReason = [param('partnerId').isUUID(4), body('reason').isString().trim().isLength({ min: 10, max: 500 })];
const invitationCreate = [
  body('contact').isObject(), body('contact.email').optional().isEmail(), body('contact.phone').optional().isString().isLength({ min: 8, max: 20 }),
  body('branchId').optional({ nullable: true }).isUUID(4),
];
const invitationCancel = [param('invitationId').isUUID(4), body('reason').optional().isString().trim().isLength({ max: 500 })];
const report = [query('branchId').optional().isUUID(4), query('partnerId').optional().isUUID(4), query('from').optional().isISO8601({ strict: true, strictSeparator: true }), query('to').optional().isISO8601({ strict: true, strictSeparator: true }), query('status').optional().isIn(['PENDING', 'RESERVED', 'CONFIRMED', 'EXPIRED', 'CANCELLED', 'RELEASED'])];
const offer = [query('businessId').isUUID(4), query('branchId').isUUID(4), query('pricingOptionId').isUUID(4), query('referralInvitationId').optional().isUUID(4)];

module.exports = { programmeRead, programmeWrite, partnerList, partnerCreate, partnerUpdate, byPartnerId, partnerDetail, partnerReason, invitationCreate, invitationCancel, report, offer };
