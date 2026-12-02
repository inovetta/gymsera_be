const { body, param, query } = require('express-validator');
const {
  VALID_FREQUENCIES,
  VALID_STATUSES,
  isValidCalendarDate,
  isValidTimezone,
} = require('../services/committee.service');
const { isSupportedCurrency } = require('../utils/currency.utils');

const isPositiveMoney = (value) => {
  if (typeof value === 'boolean' || (typeof value !== 'number' && typeof value !== 'string')) {
    return false;
  }
  const str = String(value).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(str)) return false;
  const num = Number(str);
  return Number.isFinite(num) && num > 0 && num <= 999999999.99;
};

const isStrictInt = (min, max) => (value) => {
  if (typeof value === 'boolean' || (typeof value !== 'number' && typeof value !== 'string')) {
    return false;
  }
  const str = String(value).trim();
  if (!/^-?\d+$/.test(str)) return false;
  const n = Number(str);
  return Number.isInteger(n) && n >= min && n <= max;
};

const nullableString = (fieldName, maxLen) =>
  body(fieldName)
    .optional({ nullable: true })
    .custom((v) => {
      if (v === null) return true;
      if (typeof v !== 'string') throw new Error(`${fieldName} must be a string`);
      if (v.length > maxLen) throw new Error(`${fieldName} must be ${maxLen} characters or fewer`);
      return true;
    });

const committeeIdParam = param('committeeId').isUUID().withMessage('committeeId must be a valid UUID');
const roundIdParam = param('roundId').isUUID().withMessage('roundId must be a valid UUID');
const paymentIdParam = param('paymentId').isUUID().withMessage('paymentId must be a valid UUID');

const committeeValidators = {
  list: [
    query('status')
      .optional()
      .isIn([...VALID_STATUSES, 'all'])
      .withMessage(`status must be one of: ${[...VALID_STATUSES, 'all'].join(', ')}`),
  ],

  byId: [committeeIdParam],

  create: [
    body('name')
      .isString()
      .withMessage('name is required')
      .trim()
      .notEmpty()
      .withMessage('name is required')
      .isLength({ max: 150 })
      .withMessage('name must be 150 characters or fewer'),
    body('roundAmount')
      .custom((v) => {
        if (v === undefined || v === null || v === '') throw new Error('roundAmount is required');
        if (!isPositiveMoney(v)) throw new Error('roundAmount must be a positive amount with at most 2 decimal places');
        return true;
      }),
    body('participants')
      .custom((v) => {
        if (v === undefined || v === null || v === '') throw new Error('participants is required');
        if (!isStrictInt(1, 200)(v)) throw new Error('participants must be an integer between 1 and 200');
        return true;
      }),
    body('frequency')
      .isString()
      .withMessage('frequency is required')
      .isIn(VALID_FREQUENCIES)
      .withMessage(`frequency must be one of: ${VALID_FREQUENCIES.join(', ')}`),
    body('startDate')
      .custom((v) => {
        if (!v || !isValidCalendarDate(v)) throw new Error('startDate must be a valid YYYY-MM-DD date');
        return true;
      }),
    body('dueDay')
      .optional({ nullable: true })
      .custom((v, { req }) => {
        if (v === null || v === '') return true;
        if (!isStrictInt(1, 31)(v)) throw new Error('dueDay must be a valid day integer');
        if (req.body?.frequency === 'weekly' && Number(v) > 7) {
          throw new Error('For weekly frequency, dueDay must be between 1 and 7');
        }
        return true;
      }),
    body('payoutTurn')
      .custom((v, { req }) => {
        if (v === undefined || v === null || v === '') throw new Error('payoutTurn is required');
        if (!isStrictInt(1, 200)(v)) throw new Error('payoutTurn must be a positive integer');
        const p = Number(req.body?.participants);
        if (Number.isInteger(p) && p >= 1 && Number(v) > p) {
          throw new Error(`payoutTurn must be between 1 and ${p}`);
        }
        return true;
      }),
    body('expectedPayoutAmount')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === null || v === '') return true;
        if (!isPositiveMoney(v)) {
          throw new Error('expectedPayoutAmount must be a positive amount with at most 2 decimal places');
        }
        return true;
      }),
    body('currency')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === null || v === '') return true;
        if (typeof v !== 'string' || !isSupportedCurrency(v)) {
          throw new Error('currency must be a supported ISO 4217 code');
        }
        return true;
      }),
    body('timezone')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === null || v === '') return true;
        if (!isValidTimezone(v)) throw new Error('timezone must be a valid IANA timezone');
        return true;
      }),
    nullableString('notes', 2000),
  ],

  update: [
    committeeIdParam,
    body('name')
      .optional()
      .isString()
      .withMessage('name must be a string')
      .trim()
      .notEmpty()
      .withMessage('name cannot be empty')
      .isLength({ max: 150 })
      .withMessage('name must be 150 characters or fewer'),
    body('roundAmount')
      .optional()
      .custom((v) => {
        if (!isPositiveMoney(v)) throw new Error('roundAmount must be a positive amount with at most 2 decimal places');
        return true;
      }),
    body('participants')
      .optional()
      .custom((v) => {
        if (!isStrictInt(1, 200)(v)) throw new Error('participants must be an integer between 1 and 200');
        return true;
      }),
    body('frequency')
      .optional()
      .isString()
      .isIn(VALID_FREQUENCIES)
      .withMessage(`frequency must be one of: ${VALID_FREQUENCIES.join(', ')}`),
    body('startDate')
      .optional()
      .custom((v) => {
        if (!isValidCalendarDate(v)) throw new Error('startDate must be a valid YYYY-MM-DD date');
        return true;
      }),
    body('dueDay')
      .optional()
      .custom((v) => {
        if (!isStrictInt(1, 31)(v)) throw new Error('dueDay must be a valid day integer');
        return true;
      }),
    body('payoutTurn')
      .optional()
      .custom((v) => {
        if (!isStrictInt(1, 200)(v)) throw new Error('payoutTurn must be a positive integer');
        return true;
      }),
    body('expectedPayoutAmount')
      .optional()
      .custom((v) => {
        if (!isPositiveMoney(v)) {
          throw new Error('expectedPayoutAmount must be a positive amount with at most 2 decimal places');
        }
        return true;
      }),
    body('currency')
      .optional()
      .custom((v) => {
        if (typeof v !== 'string' || !isSupportedCurrency(v)) {
          throw new Error('currency must be a supported ISO 4217 code');
        }
        return true;
      }),
    body('timezone')
      .optional()
      .custom((v) => {
        if (!isValidTimezone(v)) throw new Error('timezone must be a valid IANA timezone');
        return true;
      }),
    body('status')
      .optional()
      .isIn(VALID_STATUSES)
      .withMessage(`status must be one of: ${VALID_STATUSES.join(', ')}`),
    nullableString('notes', 2000),
  ],

  recordPayment: [
    committeeIdParam,
    roundIdParam,
    body('amount')
      .custom((v) => {
        if (v === undefined || v === null || v === '') throw new Error('amount is required');
        if (!isPositiveMoney(v)) throw new Error('amount must be a positive amount with at most 2 decimal places');
        return true;
      }),
    body('paidDate')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === null || v === '') return true;
        if (!isValidCalendarDate(v)) throw new Error('paidDate must be a valid YYYY-MM-DD date');
        return true;
      }),
    nullableString('note', 1000),
  ],

  updatePayment: [
    committeeIdParam,
    paymentIdParam,
    body('amount')
      .optional()
      .custom((v) => {
        if (!isPositiveMoney(v)) throw new Error('amount must be a positive amount with at most 2 decimal places');
        return true;
      }),
    body('paidDate')
      .optional()
      .custom((v) => {
        if (!isValidCalendarDate(v)) throw new Error('paidDate must be a valid YYYY-MM-DD date');
        return true;
      }),
    nullableString('note', 1000),
  ],

  deletePayment: [committeeIdParam, paymentIdParam],

  recordPayout: [
    committeeIdParam,
    body('amount')
      .custom((v) => {
        if (v === undefined || v === null || v === '') throw new Error('amount is required');
        if (!isPositiveMoney(v)) throw new Error('amount must be a positive amount with at most 2 decimal places');
        return true;
      }),
    body('receivedDate')
      .optional({ nullable: true })
      .custom((v) => {
        if (v === null || v === '') return true;
        if (!isValidCalendarDate(v)) throw new Error('receivedDate must be a valid YYYY-MM-DD date');
        return true;
      }),
    nullableString('note', 1000),
  ],
};

module.exports = committeeValidators;

