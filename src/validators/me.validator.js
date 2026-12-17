const { body, query, param } = require('express-validator');

const meValidators = {
  updateProfile: [
    body('fullName').optional().trim().isLength({ max: 100 }),
    body('phone')
      .optional({ nullable: true, checkFalsy: true })
      .isMobilePhone().withMessage('Valid phone number required'),
    body('gender')
      .optional({ nullable: true, checkFalsy: true })
      .isIn(['MALE', 'FEMALE', 'OTHER']),
    body('dateOfBirth')
      .optional({ nullable: true, checkFalsy: true })
      .isDate().withMessage('Valid date required (YYYY-MM-DD)'),
    body('heightCm')
      .optional({ nullable: true, checkFalsy: true })
      .isFloat({ min: 0 }),
    body('weightKg')
      .optional({ nullable: true, checkFalsy: true })
      .isFloat({ min: 0 }),
    body('fitnessGoal').optional().trim().isLength({ max: 200 }),
  ],

  changePassword: [
    body('currentPassword').notEmpty().withMessage('Current password is required'),
    body('newPassword')
      .isLength({ min: 8 }).withMessage('Password must be at least 8 characters')
      .matches(/[A-Z]/).withMessage('Must contain uppercase')
      .matches(/[a-z]/).withMessage('Must contain lowercase')
      .matches(/[0-9]/).withMessage('Must contain a number')
      .matches(/[^A-Za-z0-9]/).withMessage('Must contain a special character'),
  ],

  accountStatement: [
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    query('from').optional().isDate(),
    query('to').optional().isDate(),
  ],

  servicePurchases: [
    query('status').optional().isIn(['PENDING', 'ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED']),
    query('page').optional().isInt({ min: 1 }).toInt(),
    query('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
  ],

  servicePurchase: [
    param('purchaseId').isUUID().withMessage('Invalid service purchase ID'),
  ],

  serviceRenewalQuote: [
    param('purchaseId').isUUID().withMessage('Invalid service purchase ID'),
    body('optionId').isUUID().withMessage('Valid service option ID required'),
  ],

  serviceRenewal: [
    param('purchaseId').isUUID().withMessage('Invalid service purchase ID'),
    body('quoteId').isUUID().withMessage('Valid renewal quote ID required'),
    body('idempotencyKey').isString().trim().notEmpty().isLength({ max: 128 }),
  ],

  submitPaymentRequest: [
    body('subscriptionId').isUUID().withMessage('Valid subscription ID required'),
    body('quoteId').optional().isUUID().withMessage('Valid quote ID required'),
    body('method')
      .notEmpty().withMessage('Payment method is required')
      .isIn(['CASH', 'BANK_TRANSFER', 'ONLINE', 'POS'])
      .withMessage('Invalid payment method'),
    // Ignored by the server (FLOW-08: the server prices the payment). Still
    // accepted so released apps that send it keep working.
    body('amount')
      .optional()
      .isFloat({ min: 0.01 }).withMessage('Amount must be a positive number'),
    body('notes').optional().trim().isLength({ max: 500 }),
  ],

  proofId: [
    param('id').isUUID().withMessage('Invalid payment ID'),
  ],
};

module.exports = meValidators;
