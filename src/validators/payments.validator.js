const { body, param, query } = require('express-validator');
const { PaymentStatus } = require('../constants/payment-status');

const PAYMENT_STATUSES = Object.values(PaymentStatus);

const PAYMENT_METHODS = ['CASH', 'BANK_TRANSFER', 'CARD', 'WALLET', 'ONLINE', 'POS', 'TEST'];
const PAYMENT_FOR     = ['MEMBERSHIP', 'TRAINER', 'PRODUCT', 'OTHER', 'SERVICE'];

// ── POST /payments ─────────────────────────────────────────────────────────────
const recordPayment = [
  // SEC-06: read by payments.controller#recordPayment and payment.service#recordPayment
  body('branchId').optional({ nullable: true }).isUUID(4).withMessage('branchId must be a valid UUID'),
  body('shift').optional({ nullable: true }).isString().isLength({ max: 20 }),
  body('idempotencyKey').optional({ nullable: true }).isString().isLength({ max: 128 }),
  body('userId')
    .notEmpty().withMessage('userId is required')
    .isUUID(4).withMessage('userId must be a valid UUID'),
  body('paymentFor')
    .optional()
    .isIn(PAYMENT_FOR).withMessage(`paymentFor must be one of: ${PAYMENT_FOR.join(', ')}`),
  body('referenceEntityId')
    .optional({ nullable: true })
    .isUUID(4).withMessage('referenceEntityId must be a valid UUID'),
  body('quoteId')
    .if((value, { req }) => req.body?.paymentFor === 'SERVICE')
    .notEmpty().withMessage('quoteId is required for a service payment')
    .bail().isUUID(4).withMessage('quoteId must be a valid UUID'),
  body('method')
    .notEmpty().withMessage('method is required')
    .isIn(PAYMENT_METHODS).withMessage(`method must be one of: ${PAYMENT_METHODS.join(', ')}`),
  body('gatewayName')
    .optional({ nullable: true })
    .isString().isLength({ max: 50 }),
  body('gatewayTransactionId')
    .optional({ nullable: true })
    .isString().isLength({ max: 200 }),
  body('amount')
    .notEmpty().withMessage('amount is required')
    .isFloat({ min: 0.01 }).withMessage('amount must be greater than 0'),
  body('currency')
    .optional()
    .isString().isLength({ max: 5 }),
  body('notes')
    .optional({ nullable: true })
    .isString().isLength({ max: 500 }),
  // NEW-364: lets a pending membership be paid without its joining fee.
  body('waiveJoiningFee').optional().isBoolean({ strict: true }).withMessage('waiveJoiningFee must be true or false'),
  body('startDate').optional({ nullable: true }).matches(/^\d{4}-\d{2}-\d{2}$/).isISO8601({ strict: true, strictSeparator: true }).withMessage('startDate must be an ISO date (YYYY-MM-DD)'),
  body('reason').optional({ nullable: true }).isString().isLength({ min: 10, max: 500 }).withMessage('reason must be at least 10 characters'),
];

// ── GET /payments ──────────────────────────────────────────────────────────────
const listPayments = [
  query('pricingOptionId').optional().isUUID(4).withMessage('pricingOptionId must be a valid UUID'),
  query('durationUnit').optional().isIn(['DAY', 'WEEK', 'MONTH', 'YEAR', 'LEGACY']).withMessage('Invalid durationUnit'),
  query('durationValue').optional().isInt({ min: 1 }).withMessage('durationValue must be a positive integer'),
  query('membershipType').optional().isIn(['INDIVIDUAL', 'FAMILY']).withMessage('Invalid membershipType'),
  query('userId')
    .optional()
    .isUUID(4).withMessage('userId must be a valid UUID'),
  query('status')
    .optional()
    .isIn(PAYMENT_STATUSES)
    .withMessage('Invalid status'),
  query('method')
    .optional()
    .isIn(PAYMENT_METHODS).withMessage('Invalid method'),
  query('from')
    .optional()
    .isISO8601().withMessage('from must be a valid date'),
  query('to')
    .optional()
    .isISO8601().withMessage('to must be a valid date'),
  query('page')
    .optional()
    .isInt({ min: 1 }),
  query('limit')
    .optional()
    .isInt({ min: 1, max: 100 }),
];

// ── POST /payments/:id/verify ──────────────────────────────────────────────────
const verifyPayment = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
  body('notes')
    .optional({ nullable: true })
    .isString().isLength({ max: 500 }),
];

const paymentAction = [
  body('gymGender').optional({ nullable: true }).custom((value) => {
    if (value !== null && value !== 'MALE' && value !== 'FEMALE') throw new Error('gymGender must be MALE, FEMALE, or null');
    return true;
  }).withMessage({ message: 'gymGender must be MALE, FEMALE, or null', code: 'invalid_gender' }),
  body('method')
    .optional()
    .isIn(PAYMENT_METHODS.filter((method) => method !== 'TEST'))
    .withMessage(`method must be one of: ${PAYMENT_METHODS.filter((method) => method !== 'TEST').join(', ')}`),
  body('startDate')
    .optional({ nullable: true })
    .matches(/^\d{4}-\d{2}-\d{2}$/)
    .isISO8601({ strict: true, strictSeparator: true })
    .withMessage('startDate must be an ISO date (YYYY-MM-DD)'),
  body('reason').optional({ nullable: true }).isString().isLength({ min: 10, max: 500 })
    .withMessage('reason must be at least 10 characters'),
];

const collectionAction = [
  body('paymentIds').isArray({ min: 1 }).withMessage('paymentIds must be a non-empty array'),
  body('method').optional().isIn(PAYMENT_METHODS.filter((method) => method !== 'TEST'))
    .withMessage(`method must be one of: ${PAYMENT_METHODS.filter((method) => method !== 'TEST').join(', ')}`),
  body('startDate').optional().isISO8601({ strict: true, strictSeparator: true }).withMessage('startDate must be an ISO date (YYYY-MM-DD)'),
  body('reason').optional().isString().isLength({ min: 10, max: 500 }).withMessage('reason must be at least 10 characters'),
  body('waiveJoiningFee').optional().isBoolean().withMessage('waiveJoiningFee must be boolean'),
];

// ── GET /invoices/:id ──────────────────────────────────────────────────────────
const getInvoice = [
  param('id').isUUID(4).withMessage('id must be a valid UUID'),
];

module.exports = { recordPayment, listPayments, verifyPayment, paymentAction, collectionAction, getInvoice };
