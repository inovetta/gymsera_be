const { body, param, query } = require('express-validator');

const SOURCE_CHANNELS = ['ONLINE', 'WALK_IN', 'STAFF'];

// ── POST /subscriptions — subscribe to a plan ─────────────────────────────────
const subscribe = [
  body('planId')
    .notEmpty().withMessage('planId is required')
    .isUUID(4).withMessage('planId must be a valid UUID'),
  body('businessId')
    .notEmpty().withMessage('businessId is required')
    .isUUID(4).withMessage('businessId must be a valid UUID'),
  body('branchId')
    .notEmpty().withMessage('branchId is required')
    .isUUID(4).withMessage('branchId must be a valid UUID'),
  body('pricingOptionId').optional().isUUID(4),
  body('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']),
  body('quoteId').optional().isUUID(4),
  body('referralInvitationId').optional().isUUID(4),
  body('autoRenew')
    .optional()
    .isBoolean(),
  body('sourceChannel')
    .optional()
    .isIn(SOURCE_CHANNELS).withMessage(`sourceChannel must be one of: ${SOURCE_CHANNELS.join(', ')}`),
];

// ── GET /subscriptions/quote ──────────────────────────────────────────────────
const quote = [
  query('planId')
    .notEmpty().withMessage('planId is required')
    .isUUID(4).withMessage('planId must be a valid UUID'),
  query('businessId')
    .notEmpty().withMessage('businessId is required')
    .isUUID(4).withMessage('businessId must be a valid UUID'),
  query('branchId')
    .notEmpty().withMessage('branchId is required')
    .isUUID(4).withMessage('branchId must be a valid UUID'),
  query('pricingOptionId').optional().isUUID(4).withMessage('pricingOptionId must be a valid UUID'),
  query('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']),
  query('referralInvitationId').optional().isUUID(4),
];

// ── GET /me/subscriptions ─────────────────────────────────────────────────────
const listMySubscriptions = [
  query('status')
    .optional()
    .isIn(['PENDING', 'ACTIVE', 'FROZEN', 'EXPIRED', 'CANCELLED'])
    .withMessage('Invalid status value'),
  query('page')
    .optional()
    .isInt({ min: 1 }).withMessage('page must be a positive integer'),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 50 }).withMessage('limit must be between 1 and 50'),
];

// ── POST /subscriptions/:id/freeze ────────────────────────────────────────────
const freeze = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('startDate').optional().isISO8601().withMessage('startDate must be a valid date (YYYY-MM-DD)'),
  body('days').optional().isInt({ min: 1 }).withMessage('days must be a positive integer'),
  body('freezeFrom').optional().isISO8601().withMessage('freezeFrom must be a valid date (YYYY-MM-DD)'),
  body('freezeTo').optional().isISO8601().withMessage('freezeTo must be a valid date (YYYY-MM-DD)'),
  body('reason').optional().isString().trim().isLength({ min: 3, max: 500 }).withMessage('reason must be 3 to 500 characters'),
  body().custom((body) => {
    const newShape = body.startDate && body.days;
    const legacyShape = body.freezeFrom && body.freezeTo;
    if (!newShape && !legacyShape) throw new Error('startDate and days (or freezeFrom and freezeTo) are required');
    if (newShape && !String(body.reason || '').trim()) throw new Error('reason is required for a freeze request');
    return true;
  }),
];

// ── POST /subscriptions/:id/cancel ────────────────────────────────────────────
const cancel = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
];

// ── POST /subscriptions/:id/renew ─────────────────────────────────────────────
const renew = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('planId').optional().isUUID(4).withMessage('planId must be a valid UUID'),
  body('startDate').optional().isISO8601().withMessage('startDate must be a valid date'),
  // Legacy clients may still send these. The server deliberately ignores both.
  body('amount').optional().isFloat({ min: 0 }).withMessage('amount must be a non-negative number'),
  body('price').optional().isFloat({ min: 0 }).withMessage('price must be a non-negative number'),
  body('pricingOptionId').optional().isUUID(4), body('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']), body('quoteId').optional().isUUID(4),
];

const renewQuote = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  query('planId').optional().isUUID(4).withMessage('planId must be a valid UUID'),
  query('pricingOptionId').optional().isUUID(4), query('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']),
];

const changePlanQuote = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  query('planId').optional().isUUID(4).withMessage('planId must be a valid UUID'),
  query('pricingOptionId').optional().isUUID(4), query('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']),
];

// ── POST /subscriptions/:id/change-plan ─────────────────────────────────────────────
const changePlan = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('planId').optional().isUUID(4).withMessage('planId must be a valid UUID'),
  body('pricingOptionId').optional().isUUID(4), body('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']), body('quoteId').optional().isUUID(4),
  body().custom((body) => { if (!body.planId && !body.pricingOptionId) throw new Error('planId or pricingOptionId is required'); return true; }),
  // Accepted for compatibility and ignored; a scheduled change has no payment.
  body('amount').optional().isFloat({ min: 0 }).withMessage('amount must be a non-negative number'),
  body('price').optional().isFloat({ min: 0 }).withMessage('price must be a non-negative number'),
];

// ── NEW-253 (R-103): refunds on cancellation ──────────────────────────────────
const staffCancel = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('refund').optional().isBoolean({ strict: true }).withMessage('refund must be true or false'),
  body('refundAmount').optional({ values: 'null' }).isFloat({ gt: 0 }).withMessage('refundAmount must be greater than zero'),
  body('refundReason').optional({ values: 'null' }).isString().isLength({ max: 500 }).withMessage('refundReason is at most 500 characters'),
  body('voidReason').optional({ values: 'null' }).isString().isLength({ min: 1, max: 500 }).withMessage('voidReason is at most 500 characters'),
];

const refundRequest = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('reason').optional({ values: 'null' }).isString().isLength({ max: 500 }).withMessage('reason is at most 500 characters'),
];

const freezeDecision = [
  param('requestId').isUUID(4).withMessage('requestId must be a valid UUID'),
  body('decision').isIn(['APPROVE', 'REJECT']).withMessage('decision must be APPROVE or REJECT'),
  body('approvedDays').optional().isInt({ min: 1 }).withMessage('approvedDays must be a positive integer'),
  body('reason').optional().isString().trim().isLength({ max: 500 }).withMessage('reason must be at most 500 characters'),
];

const expiryReminder = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('daysBefore').isIn([1, 3, 7]).withMessage('daysBefore must be 1, 3, or 7'),
];

const decideRefund = [
  param('requestId').isUUID(4).withMessage('requestId must be a valid UUID'),
  body('decision').isIn(['APPROVE', 'REJECT']).withMessage('decision must be APPROVE or REJECT'),
  body('amount').optional({ values: 'null' }).isFloat({ gt: 0 }).withMessage('amount must be greater than zero'),
  body('reason').optional({ values: 'null' }).isString().isLength({ max: 500 }).withMessage('reason is at most 500 characters'),
];

const refundPolicy = [
  body('branchId').optional({ values: 'null' }).isUUID().withMessage('branchId must be a valid UUID'),
  body('applyToAllBranches').optional().isBoolean({ strict: true }).withMessage('applyToAllBranches must be true or false'),
  body('refundsAllowed').optional().isBoolean({ strict: true }).withMessage('refundsAllowed must be true or false'),
  body('refundWindowDays').optional({ values: 'null' }).isInt({ min: 1, max: 3650 }).toInt().withMessage('refundWindowDays must be 1 to 3650, or empty for no limit'),
];

const manualJoiningFeeFields = [
  body('waiveJoiningFee').optional().isBoolean({ strict: true }).withMessage('waiveJoiningFee must be true or false'),
  body('startDate').optional({ nullable: true }).matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true, strictSeparator: true }).withMessage('startDate must be an ISO date (YYYY-MM-DD)'),
  body('reason').optional({ nullable: true }).isString().isLength({ min: 10, max: 500 }).withMessage('reason must be at least 10 characters'),
];

const gymGender = body('gymGender').optional({ nullable: true }).custom((value) => {
  if (value !== null && value !== 'MALE' && value !== 'FEMALE') {
    throw new Error('gymGender must be MALE, FEMALE, or null');
  }
  return true;
}).withMessage({ message: 'gymGender must be MALE, FEMALE, or null', code: 'invalid_gender' });

const activate = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  gymGender,
  body('startDate').optional({ nullable: true }).matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true, strictSeparator: true }).withMessage('startDate must be an ISO date (YYYY-MM-DD)'),
  body('reason').optional({ nullable: true }).isString().isLength({ min: 10, max: 500 }).withMessage('reason must be at least 10 characters'),
];

const staffPreview = [
  body('planId').notEmpty().isUUID(4).withMessage('planId must be a valid UUID'),
  body('branchId').optional({ values: 'null' }).isUUID(4).withMessage('branchId must be a valid UUID'),
  body('userId').optional({ values: 'null' }).isUUID(4).withMessage('userId must be a valid UUID'),
  body('startDate').optional().isISO8601({ strict: true }).withMessage('startDate must be a valid ISO date'),
  body('autoRenew').optional().isBoolean({ strict: true }).withMessage('autoRenew must be true or false'),
  ...manualJoiningFeeFields,
];

const staffCreate = [
  body('userId').notEmpty().isUUID(4).withMessage('userId must be a valid UUID'),
  body('planId').notEmpty().isUUID(4).withMessage('planId must be a valid UUID'),
  body('branchId').notEmpty().isUUID(4).withMessage('branchId must be a valid UUID'),
  body('startDate').optional().isISO8601({ strict: true }).withMessage('startDate must be a valid ISO date'),
  body('reason').optional({ nullable: true }).isString().isLength({ min: 10, max: 500 }).withMessage('reason must be at least 10 characters'),
  ...manualJoiningFeeFields,
];

const pricingQuoteFields = [
  body('pricingOptionId').optional().isUUID(4).withMessage('pricingOptionId must be a valid UUID'),
  body('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']).withMessage('membershipType must be INDIVIDUAL or FAMILY'),
  body('quoteId').optional().isUUID(4).withMessage('quoteId must be a valid UUID'),
];
const referralAttachFields = [
  body('referralPartnerId').optional().isUUID(4).withMessage('referralPartnerId must be a valid UUID'),
  body('referralPartnerId').optional().custom((value, { req }) => {
    if (!req.body.referralReason) throw new Error('referralPartnerId and referralReason must be provided together');
    return true;
  }),
  body('referralReason').optional().isString().trim().isLength({ min: 10, max: 500 }).withMessage('referralReason must be 10 to 500 characters'),
  body('referralReason').optional().custom((value, { req }) => {
    if (!req.body.referralPartnerId) throw new Error('referralPartnerId and referralReason must be provided together');
    return true;
  }),
];
const staffLifecycleApply = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('planId').optional().isUUID(4).withMessage('planId must be a valid UUID'),
  body('pricingOptionId').optional().isUUID(4).withMessage('pricingOptionId must be a valid UUID'),
  body('pricingOptionId').custom((value, { req }) => {
    const upgrade = req.path.endsWith('/upgrade');
    if (upgrade && req.body.planId && !value) return true;
    if (value && req.body.quoteId) return true;
    throw new Error(upgrade
      ? 'A planId is required for an unquoted upgrade; pricingOptionId and quoteId must be supplied together.'
      : 'pricingOptionId and quoteId must be supplied together.');
  }),
  body('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']).withMessage('membershipType must be INDIVIDUAL or FAMILY'),
  body('quoteId').optional().isUUID(4).withMessage('quoteId must be a valid UUID'),
  body('startDate').optional().isISO8601({ strict: true }).withMessage('startDate must be a valid ISO date'),
  body('reason').optional().isString().trim().isLength({ min: 3, max: 500 }).withMessage('reason must be 3 to 500 characters'),
];

module.exports = { subscribe, quote, listMySubscriptions, freeze, cancel, renew, renewQuote, changePlanQuote, changePlan, staffCancel, refundRequest, decideRefund, freezeDecision, expiryReminder, refundPolicy, manualJoiningFeeFields, gymGender, staffPreview, staffCreate, activate, pricingQuoteFields, referralAttachFields, staffLifecycleApply };
