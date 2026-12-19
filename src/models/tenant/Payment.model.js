const { DataTypes } = require('sequelize');
const { PaymentStatus, PaymentMethod } = require('../../constants/payment-status');

module.exports = (sequelize) => {
  const Payment = sequelize.define(
    'Payment',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
      },
      // Platform user ID (cross-DB reference)
      userId: {
        type: DataTypes.UUID,
        allowNull: false,
      },
      paymentFor: {
        type: DataTypes.ENUM('MEMBERSHIP', 'TRAINER', 'PRODUCT', 'OTHER', 'SERVICE'),
        allowNull: false,
        defaultValue: 'MEMBERSHIP',
      },
      // UUID of the entity being paid for (e.g. member_subscription id)
      referenceEntityId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      method: {
        type: DataTypes.ENUM(...Object.values(PaymentMethod)),
        allowNull: false,
      },
      gatewayName: {
        type: DataTypes.STRING(50),
        allowNull: true,
      },
      gatewayTransactionId: {
        type: DataTypes.STRING(200),
        allowNull: true,
      },
      amount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      currency: {
        type: DataTypes.STRING(5),
        allowNull: false,
        defaultValue: 'PKR',
      },
      status: {
        type: DataTypes.ENUM(...Object.values(PaymentStatus)),
        allowNull: false,
        defaultValue: PaymentStatus.PENDING,
      },
      paidAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      verifiedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      // Platform user ID who created this payment record
      createdBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // Role of the creator ('GYM_HOST' | 'BRANCH_MANAGER') — drives auto-complete logic
      createdByRole: {
        type: DataTypes.STRING(30),
        allowNull: true,
      },
      // Branch this payment belongs to (for branch-level filtering)
      branchId: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // Staff who collected the cash (step 1 of 2-step verification)
      staffCollectedBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // NEW-420 canonical collector fields; staffCollectedBy remains for old clients.
      collectedBy: { type: DataTypes.UUID, allowNull: true },
      collectedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      // Shift during which cash/payment was collected (PAY-06)
      shift: {
        type: DataTypes.STRING(20),
        allowNull: true,
        defaultValue: 'DEFAULT',
      },
      // Platform user ID of the tenant who gave final approval (cross-DB reference)
      verifiedBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      source: { type: DataTypes.ENUM('STAFF', 'PROVIDER'), allowNull: false, defaultValue: 'STAFF' },
      provider: { type: DataTypes.STRING(50), allowNull: true },
      providerReference: { type: DataTypes.STRING(200), allowNull: true },
      providerStatus: { type: DataTypes.STRING(40), allowNull: true },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      // Receipt / bank transfer proof uploaded by the member
      // Phase 7 P9c (A): the column holds `private:<key>` in the private store; reads give the
      // authenticated route that serves it (payment-proof.service.js), never the key and never a
      // public URL. A pre-P9c `/uploads/...` value was never stored: it reads as null and
      // `proofMissing` is true. Raw queries see the column as stored.
      proofUrl: {
        type: DataTypes.STRING(500),
        allowNull: true,
        get() {
          const raw = this.getDataValue('proofUrl');
          if (!raw) return raw;
          const { isPrivateProof, proofRoute } = require('../../services/payment-proof.service');
          return isPrivateProof(raw) ? proofRoute(this.getDataValue('id')) : null;
        },
      },
      proofMissing: {
        type: DataTypes.VIRTUAL,
        get() {
          const raw = this.getDataValue('proofUrl');
          return !!raw && !require('../../services/payment-proof.service').isPrivateProof(raw);
        },
      },
      // Reason provided when a payment is rejected by staff
      rejectedReason: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      // Branch-timezone calendar date this collection belongs to, stamped once at
      // creation (see ledger.service.js#computeBusinessDate). Every ledger query —
      // daily, weekly, monthly, reconciliation — filters on this, never on a
      // recomputed timezone conversion.
      businessDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      // Immutable billing-period identity.  This is deliberately independent
      // of payment/subscription updatedAt timestamps: edits such as freeze,
      // notes, check-in and verification must not move a payment to another
      // period.
      periodStartDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      periodEndDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      // Optional client-supplied key so a retried/double-tapped "record payment"
      // can't create the same collection twice.
      idempotencyKey: {
        type: DataTypes.STRING(120),
        allowNull: true,
      },
      // A thermal-printer receipt was handed to the customer for this payment.
      // Set by a fire-and-forget ping from the app after a successful print —
      // never required for anything, purely a "was a receipt actually given
      // out" fact for the one dispute that matters: a customer saying they
      // never got one.
      printedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      printedBy: {
        type: DataTypes.UUID,
        allowNull: true,
      },
      // FLOW-08: what this payment unlocks once it is verified, as JSON —
      // {"type":"UPGRADE","planId":…}. Nothing reads it before verifyPayment,
      // so the member keeps the old plan until the money is confirmed.
      pendingChangeJson: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      // PAY-08: deadline for a member-started pending payment. Staff-recorded
      // payments (cash in the collect box) have none and never expire.
      expiresAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
    },
    {
      tableName: 'payments',
      underscored: true,
      timestamps: true,
      indexes: [
        { fields: ['user_id'] },
        { fields: ['status', 'paid_at'] },
        { fields: ['status', 'expires_at'] },
        { fields: ['payment_for', 'reference_entity_id'] },
        { fields: ['branch_id'] },
        { fields: ['created_by'] },
      ],
    }
  );

  const resolveBranchTimezone = async (payment, options) => {
    let effectiveBranchId = payment.branchId || (payment.getDataValue && payment.getDataValue('branchId'));
    if (!effectiveBranchId && payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP') {
      try {
        const { MemberSubscription } = sequelize.models;
        if (MemberSubscription) {
          const sub = await MemberSubscription.findByPk(payment.referenceEntityId, {
            attributes: ['id', 'branchId'],
            transaction: options?.transaction,
          });
          if (sub && sub.branchId) {
            payment.setDataValue('branchId', sub.branchId);
            payment.branchId = sub.branchId;
            effectiveBranchId = sub.branchId;
          }
        }
      } catch (_) { /* ignored on purpose */ }
    }

    let timezone = 'Asia/Karachi';
    if (effectiveBranchId) {
      try {
        const { Branch } = sequelize.models;
        if (Branch) {
          const branch = await Branch.findByPk(effectiveBranchId, {
            attributes: ['id', 'timezone'],
            transaction: options?.transaction,
          });
          if (branch?.timezone) {
            timezone = branch.timezone;
          }
        }
      } catch (_) { /* ignored on purpose */ }
    }
    return timezone;
  };

  const stampBusinessDateIfMissing = async (payment, options) => {
    const currentBDate = payment.businessDate || (payment.getDataValue && payment.getDataValue('businessDate'));
    if (currentBDate) return;

    const timezone = await resolveBranchTimezone(payment, options);
    const { getPaymentCollectionTime, computeBusinessDate } = require('../../services/ledger.service');
    const collectionTime = getPaymentCollectionTime(payment);
    const bDate = computeBusinessDate(collectionTime, timezone);
    payment.setDataValue('businessDate', bDate);
    payment.businessDate = bDate;
  };

  Payment.beforeCreate(async (instance, options) => {
    await stampBusinessDateIfMissing(instance, options);
  });

  Payment.beforeBulkCreate(async (instances, options) => {
    for (const inst of instances) {
      await stampBusinessDateIfMissing(inst, options);
    }
  });

  Payment.beforeUpdate(async (instance, options) => {
    // Explicit bypass allowed ONLY for the official repair script (repair-payment-business-dates.js)
    if (options && options.allowBusinessDateRepair === true) {
      return;
    }

    // Rejected/cancelled request records are the immutable audit ledger for
    // money attached to an approval that never created a member. They must not
    // be repurposed as a later charge or have their collector/reason rewritten.
    if ([PaymentStatus.FAILED, PaymentStatus.CANCELLED].includes(instance.previous('status'))) {
      throw new Error('Rejected or cancelled payments are immutable audit records.');
    }

    const previousBDate = instance.previous('businessDate');
    const currentBDate = (instance.getDataValue && instance.getDataValue('businessDate')) || instance.businessDate;

    // 1. Non-cash payments still PENDING: provisional business_date set at creation is finalized ONCE
    // upon transition to paid/completed status via payment service.
    const rawMethod = (instance.method || instance.previous('method') || '').toUpperCase();
    const isCash = rawMethod === 'CASH';
    const prevStatus = instance.previous('status');
    const newStatus = (instance.getDataValue && instance.getDataValue('status')) || instance.status;

    // A pending request becomes a physical collection only when staff records
    // it. Move the provisional request-day stamp to the collection's current
    // branch-local day exactly once; the collection service checks that day is
    // open before reaching this hook.
    if (
      options &&
      (options.fromCollectionTransition === true || options.fromPaymentServiceTransition === true) &&
      prevStatus === PaymentStatus.PENDING &&
      newStatus === PaymentStatus.STAFF_COLLECTED
    ) {
      return;
    }

    if (
      options &&
      options.fromPaymentServiceTransition === true &&
      !isCash &&
      prevStatus === PaymentStatus.PENDING &&
      newStatus === PaymentStatus.COMPLETED
    ) {
      const { getPaymentCollectionTime, computeBusinessDate } = require('../../services/ledger.service');
      const timezone = await resolveBranchTimezone(instance, options);
      const collectionTime = getPaymentCollectionTime(instance);
      const bDate = computeBusinessDate(collectionTime, timezone);
      instance.setDataValue('businessDate', bDate);
      instance.businessDate = bDate;
      return;
    }

    // Financial immutability: once a payment is completed, its amount, currency, and branch cannot be modified
    if (prevStatus === PaymentStatus.COMPLETED) {
      if (instance.changed('amount')) {
        throw new Error('Completed payments cannot have their amount modified. Use a refund or ledger adjustment.');
      }
      if (instance.changed('currency')) {
        throw new Error('Completed payments cannot have their currency modified.');
      }
      if (instance.changed('branchId') || instance.changed('branch_id')) {
        throw new Error('Completed payments cannot have their branch modified.');
      }
      if (instance.changed('paidAt') || instance.changed('paid_at')) {
        throw new Error('Completed payments cannot have their paidAt date modified.');
      }
    }

    // 2. NEVER change an existing business_date: if an update tries to change it, throw an error
    if (previousBDate) {
      // A legacy open payment may carry a provisional/stale date. Its first
      // real collection is the authoritative current branch business day.
      if (options.fromCollectionTransition && prevStatus === PaymentStatus.PENDING && instance.changed('businessDate')) {
        return;
      }
      if (instance.changed('businessDate') && currentBDate !== previousBDate) {
        throw new Error('business_date is immutable and cannot be changed once set');
      }
      return;
    }

    // 3. If an old row has NULL business_date:
    // If update explicitly provided a businessDate, allow it to be set once
    if (currentBDate) {
      return;
    }

    // If still NULL, stamp it from its original collection time, not from "now"
    const timezone = await resolveBranchTimezone(instance, options);
    const { getPaymentCollectionTime, computeBusinessDate } = require('../../services/ledger.service');
    const originalTime = getPaymentCollectionTime(instance);
    const bDate = computeBusinessDate(originalTime, timezone);
    instance.setDataValue('businessDate', bDate);
    instance.businessDate = bDate;
  });

  Payment.beforeBulkUpdate((options) => {
    if (options && options.allowBusinessDateRepair === true) {
      return;
    }
    if (options.attributes && ('businessDate' in options.attributes || 'business_date' in options.attributes)) {
      throw new Error('business_date cannot be changed via bulk update');
    }
  });

  Payment.beforeDestroy(() => {
    throw new Error('Payment records are append-only financial records and cannot be deleted');
  });

  Payment.beforeBulkDestroy(() => {
    throw new Error('Payment records are append-only financial records and cannot be deleted');
  });

  return Payment;
};
