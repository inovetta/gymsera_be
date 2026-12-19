/**
 * Approvable commands for Payments (PAY-07, spec §6.3, §12).
 */
const { register } = require('./index');
const { createError } = require('../../utils/response.utils');
const { assertAtBranch } = require('../../utils/branchAccess.utils');
const { PaymentStatus } = require('../../constants/payment-status');
const { toMinorUnits, fromMinorUnits, toMajorUnitsNumber, sumMinor } = require('../../utils/money.utils');
const { UserGymMembership } = require('../../models/platform');
const ledgerService = require('../ledger.service');
const { moneyText } = require('../../utils/currency.utils');

/** PAY-07: the part of a payment not refunded yet, in minor units (every REVERSAL against it subtracted). */
const remainingRefundableMinorOf = async (LedgerAdjustment, payment, transaction = null) => {
  const reversals = await LedgerAdjustment.findAll({
    where: { relatedPaymentId: payment.id, type: 'REVERSAL' },
    transaction,
  });
  const alreadyRefundedMinor = reversals.reduce((acc, a) => acc + Math.abs(toMinorUnits(a.amount)), 0);
  return Math.max(0, toMinorUnits(payment.amount) - alreadyRefundedMinor);
};

/**
 * PAY-07 refund inside the caller's transaction `tx`. NEW-253: a staff cancel with refund and a member
 * refund approval run it together with their own write. Locks the payment row, so two refunds of the
 * same payment run one after the other and the second sees the first's REVERSAL.
 */
const refundPaymentInTransaction = async (ctx, payload, tx) => {
  const { Payment, LedgerAdjustment, MemberSubscription, ServicePurchase } = ctx.tenantDb.models;
  // Row-level lock to prevent concurrent double-refunds
  const payment = await Payment.findByPk(payload.paymentId, {
    transaction: tx,
    lock: tx.LOCK.UPDATE,
  });
  if (!payment) throw createError('Payment not found', 404);

  if (payment.status === PaymentStatus.REFUNDED) {
    const err = createError('Payment has already been fully refunded', 422);
    err.code = 'payment_already_refunded';
    throw err;
  }

  if (payment.status !== PaymentStatus.COMPLETED) {
    const err = createError(`Only completed payments can be refunded (current status: ${payment.status})`, 422);
    err.code = 'payment_not_refundable';
    throw err;
  }

  const remainingRefundableMinor = await remainingRefundableMinorOf(LedgerAdjustment, payment, tx);

  if (remainingRefundableMinor <= 0) {
    const err = createError('Payment has already been fully refunded', 422);
    err.code = 'payment_already_refunded';
    throw err;
  }

  const refundMinor = payload.amount != null ? toMinorUnits(payload.amount) : remainingRefundableMinor;
  if (refundMinor <= 0) {
    const err = createError('Refund amount must be strictly greater than zero', 422);
    err.code = 'invalid_refund_amount';
    throw err;
  }
  if (refundMinor > remainingRefundableMinor) {
    const err = createError(
      `Refund amount exceeds remaining refundable balance of ${moneyText(fromMinorUnits(remainingRefundableMinor), payment.currency)}`,
      422
    );
    err.code = 'refund_exceeds_refundable';
    throw err;
  }

  const isFullRefund = refundMinor === remainingRefundableMinor;

  // 1. Post reversing entry in LedgerAdjustment to today's open ledger day
  const todayBusinessDate = await ledgerService.todayBusinessDate(ctx.tenantDb, payment.branchId);
  const openDay = await ledgerService.getOrCreateLedgerDay(ctx.tenantDb, payment.branchId, todayBusinessDate);

  const reversalAdjustment = await LedgerAdjustment.create(
    {
      ledgerDayId: openDay.id,
      type: 'REVERSAL',
      relatedPaymentId: payment.id,
      amount: -Math.abs(toMajorUnitsNumber(refundMinor)),
      reason: payload.reason || 'Member payment refund',
      createdBy: ctx.requestedBy || ctx.userId,
    },
    { transaction: tx }
  );

  // 2. Update payment status if full refund, and append audit note
  const refundNote = `Refunded ${moneyText(fromMinorUnits(refundMinor), payment.currency)}: ${payload.reason || 'Member refund'}`;
  const newNotes = payment.notes ? `${payment.notes}\n${refundNote}` : refundNote;

  const updateData = { notes: newNotes };
  if (isFullRefund) {
    updateData.status = PaymentStatus.REFUNDED;
  }
  await payment.update(updateData, { transaction: tx });
  if (isFullRefund && payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId) {
    await require('../referral.service').transitionForPayment(ctx.tenantDb, payment, { action: 'REFUND', actorId: ctx.requestedBy || ctx.userId, transaction: tx });
  }

  // 3. Adjust membership if full refund
  if (isFullRefund && payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId && MemberSubscription) {
    const familyLifecycle = require('../family-lifecycle.service');
    const familyLink = await familyLifecycle.familyForSubscription(ctx.tenantDb.models, payment.referenceEntityId, tx);
    const group = familyLink && Number(familyLink.member.slotNumber) === 1
      ? await familyLifecycle.cancelRefundedGroup(ctx.tenantDb, payment.referenceEntityId, {
        transaction: tx, actorUserId: ctx.requestedBy || ctx.userId, reason: payload.reason,
      })
      : null;
    const cancelledIds = group?.subscriptionIds || [payment.referenceEntityId];
    if (!group) {
      await MemberSubscription.update(
        { status: 'CANCELLED' },
        { where: { id: payment.referenceEntityId }, transaction: tx }
      );
    }

    tx.afterCommit(async () => {
      await UserGymMembership.update(
        { status: 'CANCELLED' },
        { where: { subscriptionId: { [require('sequelize').Op.in]: cancelledIds } } }
      ).catch((err) => {
        console.warn('[Refund] Failed to sync UserGymMembership cancellation:', err.message);
      });
    });
  }

  if (isFullRefund && payment.paymentFor === 'SERVICE' && payment.referenceEntityId && ServicePurchase) {
    await ServicePurchase.update(
      { status: 'CANCELLED' },
      { where: { id: payment.referenceEntityId, paymentId: payment.id, status: 'ACTIVE' }, transaction: tx }
    );
  }

  return {
    paymentId: payment.id,
    refundedAmount: fromMinorUnits(refundMinor),
    remainingRefundable: fromMinorUnits(remainingRefundableMinor - refundMinor),
    isFullRefund,
    status: isFullRefund ? PaymentStatus.REFUNDED : PaymentStatus.COMPLETED,
    adjustmentId: reversalAdjustment.id,
  };
};

register({
  actionKey: 'payments.refund',

  summarize: (p) => {
    const amountStr = p.amount != null ? moneyText(fromMinorUnits(toMinorUnits(p.amount)), p.currency) : 'full';
    return `Refund payment ${p.paymentId || ''}: ${amountStr}${p.reason ? ` — ${p.reason}` : ''}`;
  },

  validate: async (ctx, payload) => {
    if (!payload || !payload.paymentId) {
      throw createError('A paymentId is required to process a refund', 400);
    }
    const { Payment, LedgerAdjustment } = ctx.tenantDb.models;
    const payment = await Payment.findByPk(payload.paymentId);
    if (!payment) {
      throw createError('Payment not found', 404);
    }
    assertAtBranch(ctx.branchId, payment.branchId, 'That payment');

    if (payment.status === PaymentStatus.REFUNDED) {
      const err = createError('Payment has already been fully refunded', 422);
      err.code = 'payment_already_refunded';
      throw err;
    }

    if (payment.status !== PaymentStatus.COMPLETED) {
      const err = createError(`Only completed payments can be refunded (current status: ${payment.status})`, 422);
      err.code = 'payment_not_refundable';
      throw err;
    }

    const existingReversals = await LedgerAdjustment.findAll({
      where: { relatedPaymentId: payment.id, type: 'REVERSAL' },
    });
    const alreadyRefundedMinor = existingReversals.reduce(
      (acc, a) => acc + Math.abs(toMinorUnits(a.amount)),
      0
    );
    const paymentAmountMinor = toMinorUnits(payment.amount);
    const remainingRefundableMinor = Math.max(0, paymentAmountMinor - alreadyRefundedMinor);

    if (remainingRefundableMinor <= 0) {
      const err = createError('Payment has already been fully refunded', 422);
      err.code = 'payment_already_refunded';
      throw err;
    }

    if (payload.amount != null) {
      const requestedRefundMinor = toMinorUnits(payload.amount);
      if (requestedRefundMinor <= 0) {
        const err = createError('Refund amount must be strictly greater than zero', 422);
        err.code = 'invalid_refund_amount';
        throw err;
      }
      if (requestedRefundMinor > remainingRefundableMinor) {
        const err = createError(
          `Refund amount (${moneyText(fromMinorUnits(requestedRefundMinor), payment.currency)}) exceeds remaining refundable balance (${moneyText(fromMinorUnits(remainingRefundableMinor), payment.currency)})`,
          422
        );
        err.code = 'refund_exceeds_refundable';
        throw err;
      }
    }
  },

  execute: async (ctx, payload) =>
    ctx.tenantDb.sequelize.transaction((tx) => refundPaymentInTransaction(ctx, payload, tx)),
});

module.exports = { refundPaymentInTransaction, remainingRefundableMinorOf };
