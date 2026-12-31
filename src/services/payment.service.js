const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError, buildPagination } = require('../utils/response.utils');
const { PaymentStatus, PaymentMethod, InvoiceStatus } = require('../constants/payment-status');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const notificationsService = require('./notifications.service');
const emailService = require('./email.service');
const { User, UserGymMembership } = require('../models/platform');

const { getNextInvoiceNumber } = require('./invoice-sequence.service');

// Keep the default three-connection tenant pool from being exhausted by the
// request-side idempotency/permission reads surrounding a payment transaction.
// Two active payment transactions leave one connection for those short reads;
// queued callers still serialize quickly and receive the committed result.
const paymentSlots = new Map();
const acquirePaymentSlot = async (key) => {
  const state = paymentSlots.get(key) || { active: 0, waiters: [] };
  paymentSlots.set(key, state);
  if (state.active < 2) {
    state.active += 1;
    return () => {
      state.active -= 1;
      const next = state.waiters.shift();
      if (next) { state.active += 1; next(); }
      if (state.active === 0 && state.waiters.length === 0) paymentSlots.delete(key);
    };
  }
  await new Promise((resolve) => state.waiters.push(resolve));
  return () => {
    state.active -= 1;
    const next = state.waiters.shift();
    if (next) { state.active += 1; next(); }
    if (state.active === 0 && state.waiters.length === 0) paymentSlots.delete(key);
  };
};

// ── Helpers ───────────────────────────────────────────────────────────────────

const _createInvoice = async (
  models,
  { userId, payment, subscription, plan, createdBy, createdByRole, branchId, waivedJoiningMinor = 0 },
  transaction = null
) => {
  const { Invoice } = models;

  const totalAmountMinor = toMinorUnits(payment.amount);
  const planPriceMinor = toMinorUnits(plan.price);
  const subtotalMinor = Math.min(planPriceMinor, totalAmountMinor);
  const remainingMinor = Math.max(0, totalAmountMinor - subtotalMinor);

  const securityFeeMinor = toMinorUnits(plan.securityFee || 0);
  const securityMinor = Math.min(securityFeeMinor, remainingMinor);
  const joiningMinor = Math.max(0, remainingMinor - securityMinor);

  const effectiveBranchId = branchId || subscription?.branchId || payment?.branchId || null;
  // GLB-01: the invoice's due date is the branch-local business date, not the server's UTC date.
  const dueDate = payment?.businessDate
    || await require('./ledger.service').stampBusinessDate({ models }, effectiveBranchId, new Date(), { transaction })
    || new Date().toISOString().split('T')[0];
  const invoiceNo = await getNextInvoiceNumber(models.Invoice.sequelize, effectiveBranchId, transaction);

  return Invoice.create(
    {
      userId,
      invoiceNo,
      invoiceType: 'MEMBERSHIP',
      referenceEntityId: subscription.id,
      branchId: branchId || subscription?.branchId || payment?.branchId || null,
      subtotal: fromMinorUnits(subtotalMinor),
      discountAmount: fromMinorUnits(waivedJoiningMinor),
      taxAmount: '0.00',
      totalAmount: fromMinorUnits(totalAmountMinor),
      dueDate,
      paidAt: payment.status === PaymentStatus.COMPLETED ? new Date() : null,
      status: payment.status === PaymentStatus.COMPLETED
        ? InvoiceStatus.PAID
        : InvoiceStatus.ISSUED,
      createdBy: createdBy || payment?.createdBy || null,
      createdByRole: createdByRole || payment?.createdByRole || null,
    },
    transaction ? { transaction } : {}
  );
};

/**
 * Activate a PENDING subscription after tenant gives final payment approval.
 * Transactional: updates MemberSubscription inside transaction, and syncs platform
 * UserGymMembership after transaction commit.
 */
const _activateSubscription = async (tenantDb, subscriptionId, transaction = null, requestedStartDate = null, startDateReason = null) => {
  const { MemberSubscription } = tenantDb.models;
  const sub = await MemberSubscription.findByPk(subscriptionId, transaction ? { transaction } : {});
  if (sub && ['PENDING', 'EXPIRED'].includes(sub.status)) {
    const qrCode = sub.qrCode || `GE-${crypto.randomBytes(20).toString('hex').toUpperCase()}`;
    // BUG-31: a traveller's request starts on the day it is approved.
    const dates = await require('./subscription.service').datesOnApproval(
      tenantDb.models, sub, transaction, requestedStartDate, startDateReason
    );
    const activated = { status: 'ACTIVE', activatedAt: sub.activatedAt || new Date(), newMemberRequest: false, ...(dates || {}) };
    await sub.update({ ...activated, qrCode }, transaction ? { transaction } : {});
    const indexActivated = {
      ...activated,
      startDate: dates?.startDate || sub.startDate,
      endDate: dates?.endDate || sub.endDate,
    };
    if (transaction) {
      transaction.afterCommit(async () => {
        await UserGymMembership.update(indexActivated, { where: { subscriptionId } }).catch((err) => {
          console.warn('[Payment] Failed to sync UserGymMembership after commit:', err.message);
        });
      });
    } else {
      await UserGymMembership.update(indexActivated, { where: { subscriptionId } }).catch(() => {});
    }
  }
};

const _applyGymGender = async (tenantDb, subscriptionId, gymGender, actorUserId, actorRole, req = null) => {
  if (gymGender === undefined) return;
  const { MemberSubscription } = tenantDb.models;
  const subscription = await MemberSubscription.findByPk(subscriptionId, { attributes: ['userId', 'branchId'] });
  if (!subscription) throw createError('The membership for this payment was not found', 422, 'member_not_found');
  await require('./gym.service').updateMemberGymGender(tenantDb, subscription.userId, subscription.branchId, gymGender, {
    id: actorUserId,
    roleKey: actorRole,
    branchId: subscription.branchId,
    req,
  });
};

// ── Member pending payments: deadline and expiry (PAY-08) ─────────────────────
const DEFAULT_MEMBER_PAYMENT_TTL_HOURS = 168; // 7 days, the invoice due date

/** Deadline for a payment a member starts (checkout, upgrade, renewal). */
const memberPaymentExpiresAt = (from = new Date()) => {
  const configured = Number(process.env.MEMBER_PAYMENT_PENDING_TTL_HOURS);
  const hours = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MEMBER_PAYMENT_TTL_HOURS;
  return new Date(from.getTime() + hours * 60 * 60 * 1000);
};

const isMemberPaymentExpiryEnabled = () => process.env.MEMBER_PAYMENT_EXPIRY_ENABLED === 'true';

/**
 * Mark member-started PENDING payments past their deadline EXPIRED (PAY-08).
 * Nothing is activated. A payment with an uploaded proof waits for the host
 * instead (the member says they paid). Staff-recorded payments have no
 * deadline. The UPDATE is conditional on status = PENDING, so a payment the
 * host verifies at the same moment stays verified.
 *
 * For a first checkout the membership never started: it becomes CANCELLED and
 * its open invoice CANCELLED. For an upgrade or renewal the old plan simply
 * continues and only that payment's invoice is cancelled.
 */
const expireStalePendingPayments = async (tenantDb, { now = new Date(), batchSize = 200 } = {}) => {
  const { Payment, Invoice, MemberSubscription } = tenantDb.models;
  const result = { expired: 0, membershipsCancelled: 0 };

  for (;;) {
    const due = await Payment.findAll({
      where: {
        status: PaymentStatus.PENDING,
        expiresAt: { [Op.ne]: null, [Op.lte]: now },
        proofUrl: null,
      },
      order: [['expiresAt', 'ASC']],
      limit: batchSize,
    });
    if (due.length === 0) break;

    for (const payment of due) {
      const familyLifecycle = payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP' ? require('./family-lifecycle.service') : null;
      const familyLink = familyLifecycle && await familyLifecycle.familyForSubscription(tenantDb.models, payment.referenceEntityId);
      const familyMemberLifecycle = familyLink?.family.status === 'ACTIVE' ? require('./family-members.service') : null;
      const pendingFamilyMemberAdd = familyMemberLifecycle ? await familyMemberLifecycle.pendingAddForPayment(tenantDb, payment.id) : null;
      if (pendingFamilyMemberAdd) {
        const released = await tenantDb.sequelize.transaction(async (transaction) => {
          const locked = await Payment.findOne({ where: { id: payment.id, status: PaymentStatus.PENDING }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
          if (!locked) return null;
          const [changed] = await Payment.update({ status: PaymentStatus.EXPIRED }, { where: { id: payment.id, status: PaymentStatus.PENDING }, transaction });
          if (changed !== 1) return null;
          const result = await familyMemberLifecycle.releaseAddPayment(tenantDb, locked, 'MEMBER_ADD_PAYMENT_EXPIRED', transaction);
          if (!result) throw createError('Pending family member add was not found during expiry.', 409, 'family_member_add_missing');
          return result;
        });
        if (released) {
          result.expired += 1;
          result.membershipsCancelled += 1;
          continue;
        }
      }
      if (familyLink && Number(familyLink.member.slotNumber) === 1 && familyLink.family.status === 'PENDING' && !payment.pendingChangeJson) {
        const released = await tenantDb.sequelize.transaction(async (transaction) => {
          const locked = await Payment.findOne({ where: { id: payment.id, status: PaymentStatus.PENDING }, order: [['id', 'ASC']], transaction, lock: transaction.LOCK?.UPDATE });
          if (!locked) return null;
          const group = await familyLifecycle.releasePendingGroup(tenantDb, payment.referenceEntityId, {
            transaction, actorUserId: locked.createdBy || familyLink.family.primaryUserId,
            reason: 'Primary family payment expired before verification.', action: 'FAMILY_PAYMENT_EXPIRED',
          });
          if (!group) return null;
          const [changed] = await Payment.update({ status: PaymentStatus.EXPIRED }, { where: { id: payment.id, status: PaymentStatus.PENDING }, transaction });
          if (changed !== 1) throw createError('Family payment changed while expiry was processed.', 409, 'stale_payment');
          await Invoice.update({ status: InvoiceStatus.CANCELLED }, { where: { referenceEntityId: payment.referenceEntityId, status: InvoiceStatus.ISSUED }, transaction });
          return group;
        });
        if (released) {
          result.expired += 1;
          result.membershipsCancelled += released.subscriptionIds.length;
          await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: { [Op.in]: released.subscriptionIds } } }).catch((err) => {
            console.warn('[payments] Failed to sync UserGymMembership after family payment expiry:', err.message);
          });
          continue;
        }
      }
      const [changed] = await Payment.update(
        { status: PaymentStatus.EXPIRED },
        { where: { id: payment.id, status: PaymentStatus.PENDING } }
      );
      if (changed !== 1) continue;
      result.expired += 1;

      if (!payment.referenceEntityId || payment.paymentFor !== 'MEMBERSHIP') continue;

      const invoice = await Invoice.findOne({
        where: { referenceEntityId: payment.referenceEntityId, status: InvoiceStatus.ISSUED, totalAmount: payment.amount },
        order: [['createdAt', 'DESC']],
      });
      if (invoice) await invoice.update({ status: InvoiceStatus.CANCELLED });

      if (payment.pendingChangeJson) continue; // upgrade/renewal: the old plan continues

      const sub = await MemberSubscription.findByPk(payment.referenceEntityId);
      if (!sub || sub.status !== 'PENDING') continue;
      const stillOpen = await Payment.count({
        where: { referenceEntityId: sub.id, status: [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED] },
      });
      if (stillOpen > 0) continue;
      await sub.update({ status: 'CANCELLED', cancelledAt: new Date() });
      await UserGymMembership.update({ status: 'CANCELLED' }, { where: { subscriptionId: sub.id } }).catch((err) => {
        console.warn('[payments] Failed to sync UserGymMembership after payment expiry:', err.message);
      });
      result.membershipsCancelled += 1;
    }

    if (due.length < batchSize) break;
  }

  return result;
};

/**
 * NEW-364 (R-127): a payment on a PENDING membership is what activates it, so it may not be below the
 * preview total (priceFirstPayment). `waiveJoiningFee` (permission checked by the caller) lowers that
 * total by the joining fee. Payments on any other membership are not priced here.
 * → the joining fee actually left uncollected, in minor units.
 */
const _assertPendingMembershipAmount = async (tenantDb, data, transaction = null) => {
  if ((data.paymentFor || 'MEMBERSHIP') !== 'MEMBERSHIP' || !data.referenceEntityId) return 0;
  const { MemberSubscription, MembershipPlan } = tenantDb.models;
  const sub = await MemberSubscription.findByPk(data.referenceEntityId, transaction ? { transaction } : {});
  if (!sub || sub.status !== 'PENDING') return 0;
  const pricingSnapshot = await tenantDb.models.MembershipPricingSnapshot?.findOne({ where: { subscriptionId: sub.id }, order: [['createdAt', 'DESC']], ...(transaction ? { transaction } : {}) });
  if (pricingSnapshot) {
    const expectedMinor = (pricingSnapshot.lines || []).reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
    if (toMinorUnits(data.amount) !== expectedMinor) throw createError('Payment amount does not match the quoted amount.', 409, 'quote_amount_mismatch');
    data.amount = fromMinorUnits(expectedMinor);
    return 0;
  }
  const plan = await MembershipPlan.findByPk(sub.membershipPlanId, transaction ? { transaction } : {});
  if (!plan) return 0;

  const priced = await require('./subscription.service').priceFirstPayment(
    tenantDb.models, plan, sub.userId, sub.branchId, { waiveJoiningFee: data.waiveJoiningFee === true, transaction }
  );
  const amountMinor = toMinorUnits(data.amount);
  if (amountMinor < priced.totalAmountMinor) {
    const { toMajorUnitsNumber } = require('../utils/money.utils');
    const err = createError(
      `The amount is below the ${fromMinorUnits(priced.totalAmountMinor)} due for this membership`,
      422,
      'amount_below_expected'
    );
    err.details = {
      expectedAmount: toMajorUnitsNumber(priced.totalAmountMinor),
      price: toMajorUnitsNumber(priced.subtotalMinor),
      joiningFee: toMajorUnitsNumber(priced.joiningMinor),
      securityFee: toMajorUnitsNumber(priced.securityMinor),
      joiningFeeWaived: priced.joiningFeeWaived,
    };
    throw err;
  }
  // NEW-425: the preview is authoritative. Preserve the old lower-bound
  // guard, then replace the client amount with the server-priced total so a
  // stale or inflated client amount cannot change the invoice or payment.
  data.amount = fromMinorUnits(priced.totalAmountMinor);
  return priced.waivedJoiningMinor;
};

const _assertOpenMembershipPaymentAmount = async (tenantDb, subscription, amount, transaction = null) => {
  const pricingSnapshot = await tenantDb.models.MembershipPricingSnapshot?.findOne({ where: { subscriptionId: subscription.id }, order: [['createdAt', 'DESC']], ...(transaction ? { transaction } : {}) });
  if (pricingSnapshot) {
    const expectedMinor = (pricingSnapshot.lines || []).reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
    if (toMinorUnits(amount) !== expectedMinor) throw createError('Payment amount does not match the quoted amount.', 409, 'quote_amount_mismatch');
    return;
  }
  const plan = await tenantDb.models.MembershipPlan.findByPk(subscription.membershipPlanId, transaction ? { transaction } : {});
  if (!plan) return;
  const expectedMinor = subscription.status === PaymentStatus.PENDING
    ? (await require('./subscription.service').priceFirstPayment(
      tenantDb.models, plan, subscription.userId, subscription.branchId, transaction ? { transaction } : {}
    )).totalAmountMinor
    : toMinorUnits(plan.price);
  const amountMinor = toMinorUnits(amount);
  if (amountMinor >= expectedMinor) return;
  const { toMajorUnitsNumber } = require('../utils/money.utils');
  const err = createError(
    `The amount is below the ${fromMinorUnits(expectedMinor)} due for this membership`,
    422,
    'amount_below_expected'
  );
  err.details = { expectedAmount: toMajorUnitsNumber(expectedMinor) };
  throw err;
};

// ── POST /payments ─────────────────────────────────────────────────────────────
/**
 * Record a payment.
 *
 * Auto-complete rules (→ COMPLETED immediately, subscription activated):
 *   - creator role is GYM_HOST (tenant owner recording their own payment)
 *   - method is TEST (dev/QA only)
 *
 * All other cases → PENDING (enters the collect-box for 2-step verification):
 *   Step 1: Staff marks as STAFF_COLLECTED (cash received in hand)
 *   Step 2: Tenant (GYM_HOST) gives final approval → COMPLETED
 */
// `isDirect` is the caller's resolved payments.record.direct grant (always true
// for the owner) — the controller works this out from the permission catalogue,
// not from a literal role string, so a Branch Admin or Manager holding DIRECT
// tier gets the same immediate-complete behaviour the owner always got, and a
// Front Desk holding only REQUEST tier lands the payment as PENDING for
// approval instead of either being silently blocked or silently auto-completed.
const recordPayment = async (tenantDb, staffUserId, creatorRole, data, isDirect = false) => {
  const { Payment, MemberSubscription, MembershipPlan } = tenantDb.models;
  const { resolveCreatorRole } = require('../utils/audit.utils');
  const ledgerService = require('./ledger.service');

  if (data.method === PaymentMethod.TEST && process.env.NODE_ENV === 'production') {
    throw createError('TEST payment method is not allowed in production', 403, 'test_payment_forbidden');
  }

  if (data.paymentFor === 'SERVICE') {
    const { resolveServicePaymentContext } = require('./service-payment-context.service');
    const resolved = await resolveServicePaymentContext({
      models: tenantDb.models,
      actorUserId: data.actorUserId,
      userId: data.userId,
      purchaseId: data.referenceEntityId,
      quoteId: data.quoteId,
      branchId: data.branchId,
      amount: data.amount,
      allowStaff: true,
    });
    data.branchId = resolved.branchId;
  }

  // A retried/double-tapped submit with the same key returns the original
  // payment instead of recording the collection twice.
  if (data.idempotencyKey) {
    const existing = await Payment.findOne({ where: { idempotencyKey: data.idempotencyKey } });
    if (existing) {
      return { payment: existing, invoice: null, duplicate: true };
    }
  }

  // Branch billing lock guard (CAP-01): no sales/payments for a locked branch
  let targetBranchId = data.branchId;
  if (!targetBranchId && data.paymentFor === 'MEMBERSHIP' && data.referenceEntityId) {
    const sub = await MemberSubscription.findByPk(data.referenceEntityId);
    if (sub) targetBranchId = sub.branchId;
  }
  if (targetBranchId && tenantDb.models.Branch) {
    const branch = await tenantDb.models.Branch.findByPk(targetBranchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  const findExistingMembershipPayment = async (subscriptionId, transaction = undefined) => {
    if (!subscriptionId) return null;
    const subscription = await MemberSubscription.findByPk(subscriptionId, { attributes: ['id', 'status'], transaction });
    if (!subscription) return null;
    return Payment.findOne({
      where: { referenceEntityId: subscriptionId, paymentFor: 'MEMBERSHIP', status: [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED] },
      attributes: ['id', 'status', 'amount', 'method', 'collectedAt', 'collectedBy', 'staffCollectedBy', 'branchId', 'businessDate', 'notes', 'pendingChangeJson', 'referenceEntityId'],
      order: [['createdAt', 'ASC']],
      transaction,
      ...(transaction ? { lock: transaction.LOCK.UPDATE } : {}),
    });
  };

  let waivedJoiningMinor = 0;

  const resolvedRole = await resolveCreatorRole(tenantDb, staffUserId, creatorRole, targetBranchId);
  const isTest = data.method === 'TEST' && process.env.NODE_ENV !== 'production';
  const autoComplete = data.canVerify === true || isDirect === true || isTest;
  const paidAt = data.paidAt || (autoComplete ? new Date() : null);
  // For legacy direct callers, paidAt was the collection timestamp for a cash
  // payment. Preserve that business-date behavior when no explicit collection
  // stamp is supplied; staff HTTP collection still supplies collectedAt.
  // Staff collection happens now; an old client-supplied paidAt must not move
  // today's cash into a historical or closed business day.
  // HTTP staff collection always supplies/uses the current collection time.
  // Preserve the legacy service contract for callers that explicitly pass
  // paidAt without collectedAt (the old integration/import path).
  const collectedAt = data.collectedAt || (isDirect && data.paidAt) || new Date();
  const collectionTime = ledgerService.getPaymentCollectionTime({
    method: data.method,
    collectedAt,
    paidAt,
    createdAt: new Date(),
  });
  const businessDate = await ledgerService.stampBusinessDate(tenantDb, targetBranchId, collectionTime);

  const effectiveBranchId = data.branchId || targetBranchId;
  if (effectiveBranchId && businessDate && tenantDb.models.LedgerDay) {
    const closedDay = await tenantDb.models.LedgerDay.findOne({
      where: {
        branchId: effectiveBranchId,
        businessDate,
        status: 'CLOSED',
      },
    });
    if (closedDay) {
      const err = createError(
        `Ledger day ${businessDate} for this branch is closed. Cannot post new payments into a closed day.`,
        409
      );
      err.code = 'ledger_day_closed';
      throw err;
    }
  }

  let implicitRenewalPlanId = null;
  let targetPeriod = { startDate: null, endDate: null };
  let servicePurchase = null;
  let serviceQuote = null;
  const runTransaction = () => tenantDb.sequelize.transaction(async (tx) => {
    implicitRenewalPlanId = null;
    waivedJoiningMinor = await _assertPendingMembershipAmount(tenantDb, data, tx);
    // Never let a request occupy a scarce pool connection for the default
    // MySQL lock timeout while another payment owns the membership row.
    await tenantDb.sequelize.query('SET SESSION innodb_lock_wait_timeout = 1', { transaction: tx });
    if (data.paymentFor === 'SERVICE') {
      servicePurchase = await tenantDb.models.ServicePurchase.findByPk(data.referenceEntityId, { transaction: tx, lock: tx.LOCK.UPDATE });
      serviceQuote = await tenantDb.models.ServicePriceQuote.findOne({ where: { quoteId: data.quoteId, userId: data.userId, branchId: targetBranchId }, transaction: tx, lock: tx.LOCK.UPDATE });
      if (!servicePurchase || !serviceQuote || servicePurchase.userId !== data.userId || servicePurchase.quoteId !== data.quoteId) {
        throw createError('Service purchase not found', 404, 'service_purchase_not_found');
      }
      if (servicePurchase.paymentId) throw createError('This service purchase already has a payment.', 409, 'pending_payment_exists');
      if (serviceQuote.serviceId !== servicePurchase.serviceId || serviceQuote.optionId !== servicePurchase.optionId
        || toMinorUnits(serviceQuote.amount) !== toMinorUnits(servicePurchase.amount)
        || toMinorUnits(data.amount) !== toMinorUnits(serviceQuote.amount)) {
        throw createError('This quote expired or no longer matches the service price. Request a new quote.', 409, 'stale_quote');
      }
    }
    if (data.paymentFor === 'SERVICE') {
      const { invoice } = await require('./service-invoice.service').createServiceInvoice(
        tenantDb.models,
        { purchase: servicePurchase, quote: serviceQuote, payment: createdPayment, createdBy: staffUserId, createdByRole: resolvedRole },
        tx
      );
      await servicePurchase.update({
        paymentId: createdPayment.id,
        invoiceId: invoice.id,
        ...(createdPayment.status === PaymentStatus.COMPLETED ? { status: 'ACTIVE' } : {}),
      }, { transaction: tx });
      if (createdPayment.status === PaymentStatus.COMPLETED && tenantDb.models.ServicePurchaseEvent) {
        await tenantDb.models.ServicePurchaseEvent.create({
          purchaseId: servicePurchase.id, eventType: 'PURCHASE_ACTIVATED', quantity: 0,
          reason: 'Payment verified at creation', actorUserId: staffUserId, beforeBalance: servicePurchase.remainingSessions,
          afterBalance: servicePurchase.remainingSessions,
        }, { transaction: tx });
      }
      createdInvoice = invoice;
    } else if ((data.paymentFor || 'MEMBERSHIP') === 'MEMBERSHIP' && data.referenceEntityId) {
      // Serialize requests for one membership before checking its open payment.
      // This closes the race between two direct/staff submissions.
      const lockedSubscription = await MemberSubscription.findByPk(data.referenceEntityId, { transaction: tx, lock: tx.LOCK.UPDATE });
      const pending = await findExistingMembershipPayment(data.referenceEntityId, tx);
      if (pending && lockedSubscription) {
        const alreadyCollected = Boolean(pending.collectedAt || pending.collectedBy || pending.staffCollectedBy || pending.status === PaymentStatus.STAFF_COLLECTED);
        if (!alreadyCollected && pending.status === PaymentStatus.PENDING) {
          await _assertOpenMembershipPaymentAmount(tenantDb, lockedSubscription, data.amount, tx);
          const collectedAt = pending.collectedAt || new Date();
          const pendingPeriod = await require('./subscription.service').paymentPeriodFor(
            tenantDb.models, lockedSubscription, null, tx, data.startDate || null
          );
          await pending.update({
            method: data.method || pending.method,
            notes: data.notes || pending.notes,
            status: data.canVerify === true ? PaymentStatus.STAFF_COLLECTED : PaymentStatus.STAFF_COLLECTED,
            collectedAt,
            collectedBy: staffUserId,
            staffCollectedBy: staffUserId,
            businessDate,
            ...(data.startDate || !pending.periodStartDate ? {
              periodStartDate: pendingPeriod.startDate,
              periodEndDate: pendingPeriod.endDate,
            } : {}),
          }, { transaction: tx, fromPaymentServiceTransition: true });
          if (lockedSubscription.status === 'PENDING') {
            await _activateSubscription(tenantDb, data.referenceEntityId, tx, data.startDate || null, data.reason || null);
          }
          return { payment: pending, invoice: null, reused: true, needsVerify: data.canVerify === true };
        }
        const err = createError('An open payment already exists for this membership', 409, 'pending_payment_exists');
        err.details = { paymentId: pending.id };
        throw err;
      }
      const ended = lockedSubscription && lockedSubscription.endDate
        && String(lockedSubscription.endDate).slice(0, 10) < String(businessDate);
      if (lockedSubscription && ended && !['CANCELLED', 'REJECTED', 'FAILED'].includes(lockedSubscription.status)) {
        implicitRenewalPlanId = lockedSubscription.membershipPlanId;
      }
      const subscriptionService = require('./subscription.service');
      targetPeriod = lockedSubscription
        ? await subscriptionService.paymentPeriodFor(tenantDb.models, lockedSubscription, implicitRenewalPlanId, tx, data.startDate || null)
        : { startDate: null, endDate: null };
      // A completed membership payment also belongs to this billing request's
      // locked subscription.  Check it after the lock so a concurrent direct
      // submission cannot create a second completed row after the first one
      // commits.  Open pending payments are handled above and are reusable.
      const subscriptionEndDate = lockedSubscription?.endDate
        ? (lockedSubscription.endDate instanceof Date
          ? lockedSubscription.endDate.toISOString().slice(0, 10)
          : String(lockedSubscription.endDate).slice(0, 10))
        : null;
      const currentPeriod = lockedSubscription
        && !['EXPIRED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(lockedSubscription.status)
        && (!subscriptionEndDate || subscriptionEndDate >= String(businessDate));
      const completed = currentPeriod ? await Payment.findOne({
        where: {
          referenceEntityId: data.referenceEntityId,
          paymentFor: 'MEMBERSHIP',
          status: PaymentStatus.COMPLETED,
          ...(targetPeriod.startDate ? {
            [Op.or]: [
              // New rows carry their immutable period identity.  The end date
              // is retained for audit; the start date is the stable identity
              // when a freeze extends the same period's end date.
              { periodStartDate: targetPeriod.startDate },
              // Legacy rows have no period columns.  Their only safe fallback
              // is the business-date range of the period being paid.
              {
                periodStartDate: null,
                periodEndDate: null,
                businessDate: { [Op.between]: [targetPeriod.startDate, targetPeriod.endDate] },
              },
            ],
          } : {}),
          // A host renewal updates the subscription row before the new
          // period's payment is recorded.  Completed money from an earlier
          // period must not block that new period.
        },
        attributes: ['id'],
        order: [['createdAt', 'DESC']],
        transaction: tx,
        lock: tx.LOCK.UPDATE,
      }) : null;
      if (completed) {
        const err = createError('A verified payment already exists for this membership', 409, 'pending_payment_exists');
        err.details = { paymentId: completed.id };
        throw err;
      }
    }
    const createdPayment = await Payment.create(
      {
        userId: data.userId,
        paymentFor: data.paymentFor || 'MEMBERSHIP',
        referenceEntityId: data.referenceEntityId || null,
        branchId: targetBranchId || null,
        method: data.method,
        gatewayName: isTest ? 'TEST_GATEWAY' : (data.gatewayName || null),
        gatewayTransactionId: isTest
          ? `TEST-${Date.now()}`
          : (data.gatewayTransactionId || null),
        amount: data.amount,
        currency: data.currency || await require('./ledger.service').branchCurrency(tenantDb, targetBranchId, { transaction: tx }),
        status: autoComplete ? PaymentStatus.COMPLETED : PaymentStatus.STAFF_COLLECTED,
        paidAt,
        verifiedAt: autoComplete ? new Date() : null,
        verifiedBy: autoComplete ? staffUserId : null,
        collectedAt,
        staffCollectedBy: data.staffCollectedBy || staffUserId,
        collectedBy: data.staffCollectedBy || staffUserId,
        source: 'STAFF',
        shift: data.shift || 'DEFAULT',
        notes: data.notes || null,
        createdBy: staffUserId || null,
        createdByRole: resolvedRole,
        businessDate,
        periodStartDate: targetPeriod.startDate || null,
        periodEndDate: targetPeriod.endDate || null,
        idempotencyKey: data.idempotencyKey || null,
        pendingChangeJson: implicitRenewalPlanId
          ? JSON.stringify({ type: 'RENEW', planId: implicitRenewalPlanId })
          : null,
      },
      { transaction: tx }
    );

    let createdInvoice = null;

    if ((data.paymentFor || 'MEMBERSHIP') === 'MEMBERSHIP' && data.referenceEntityId) {
      const subscription = await MemberSubscription.findByPk(data.referenceEntityId, { transaction: tx });
      if (subscription) {
        const plan = await MembershipPlan.findByPk(subscription.membershipPlanId, { transaction: tx });
        if (plan) {
          createdInvoice = await _createInvoice(
            tenantDb.models,
            {
              userId: data.userId,
              payment: createdPayment,
              subscription,
              plan,
              createdBy: staffUserId,
              createdByRole: resolvedRole,
              branchId: data.branchId || subscription.branchId,
              waivedJoiningMinor,
            },
            tx
          );
        }
        // Collection grants membership access immediately. Verification only
        // changes the money lifecycle; it must not be the access gate.
        const ended = ['EXPIRED'].includes(subscription.status)
          || (subscription.endDate && String(subscription.endDate).slice(0, 10) < String(businessDate));
        // A renewal marker is applied by the post-transaction renewal path below.
        // Activating first would make datesOnApproval choose today and then
        // applyRenewal extend that newly-created period a second time.
        if ((autoComplete || createdPayment.collectedAt) && (subscription.status === 'PENDING' || ended) && !implicitRenewalPlanId) {
          await _activateSubscription(tenantDb, data.referenceEntityId, tx, data.startDate || null, data.reason || null);
        }
        if (implicitRenewalPlanId && createdPayment.collectedAt) {
          await require('./subscription.service').applyRenewal(
            tenantDb.models, data.referenceEntityId, implicitRenewalPlanId, null, tx
          );
          await createdPayment.update({ pendingChangeJson: null }, { transaction: tx });
        }
      }
    }

    return { payment: createdPayment, invoice: createdInvoice, reused: false, needsVerify: false };
  });
  let result;
  const releasePaymentSlot = await acquirePaymentSlot(tenantDb.organizationId || tenantDb.sequelize);
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        result = await runTransaction();
        break;
      } catch (err) {
      const lockTimeout = err?.parent?.code === 'ER_LOCK_WAIT_TIMEOUT'
        || err?.original?.code === 'ER_LOCK_WAIT_TIMEOUT'
        || err?.parent?.errno === 1205;
      if (lockTimeout) {
        const open = data.referenceEntityId
          ? await Payment.findOne({
            where: { referenceEntityId: data.referenceEntityId, paymentFor: 'MEMBERSHIP', status: [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED] },
            attributes: ['id'],
            order: [['createdAt', 'ASC']],
          })
          : null;
        if (open) {
          const duplicate = createError('An open payment already exists for this membership', 409, 'pending_payment_exists');
          duplicate.details = { paymentId: open.id };
          throw duplicate;
        }
      }
      const deadlock = err?.parent?.code === 'ER_LOCK_DEADLOCK' || err?.original?.code === 'ER_LOCK_DEADLOCK' || err?.message?.includes('Deadlock found');
        if ((!deadlock && !lockTimeout) || attempt >= 10) throw err;
        await new Promise((resolve) => setTimeout(resolve, attempt * 25 + Math.floor(Math.random() * 25)));
      }
    }
  } finally {
    releasePaymentSlot();
  }

  if (result.reused && result.needsVerify) {
    const change = require('./subscription.service').parsePendingChange(result.payment);
    if (change?.type === 'RENEW') {
      await require('./subscription.service').applyRenewal(tenantDb.models, result.payment.referenceEntityId, change.planId);
      await result.payment.update({ pendingChangeJson: null });
    }
    const verified = await verifyPayment(tenantDb, result.payment.id, staffUserId, data.notes);
    return { payment: verified, invoice: result.invoice, reused: true };
  }

  // Collection activates a renewal immediately. Clear the one-shot marker so
  // a later verification cannot extend the same period a second time.
  if (result.payment?.collectedAt) {
    const change = require('./subscription.service').parsePendingChange(result.payment);
    if (change?.type === 'RENEW') {
      await require('./subscription.service').applyRenewal(tenantDb.models, result.payment.referenceEntityId, change.planId);
      await result.payment.update({ pendingChangeJson: null });
    }
  }

  if (data.branchId) ledgerService.notifyLedgerUpdated(tenantDb.organizationId, data.branchId, businessDate);

  if (!result.reused && waivedJoiningMinor > 0) {
    await require('./audit.service').record(
      { tenantDb, userId: staffUserId, roleKey: resolvedRole, branchId: data.branchId },
      {
        action: 'payments.waive_joining_fee',
        targetType: 'Payment',
        targetId: result.payment.id,
        after: { waivedAmount: fromMinorUnits(waivedJoiningMinor), paymentAmount: fromMinorUnits(toMinorUnits(result.payment.amount)), reason: data.reason || 'Legacy client waiver' },
      }
    );
  }

  if (data.startDate) {
    await require('./audit.service').record(
      { tenantDb, userId: staffUserId, roleKey: resolvedRole, branchId: data.branchId },
      {
        action: 'subscriptions.set_start_date',
        targetType: 'MemberSubscription',
        targetId: data.referenceEntityId,
        after: { startDate: data.startDate, reason: data.reason || null },
      }
    );
  }

  if (!autoComplete) {
    // Notifications are post-commit side effects. They must never hold the
    // payment response open or consume a tenant-pool connection while a burst
    // of payment transactions is finishing.
    setImmediate(() => Promise.resolve().then(async () => {
      const { Tenant, User } = require('../models/platform');
      const notificationsService = require('./notifications.service');
      const tenant = await Tenant.findByPk(tenantDb.organizationId);

      const staffUser = await User.findByPk(staffUserId);
      const staffName = staffUser ? staffUser.fullName : 'Staff';

      const memberUser = await User.findByPk(data.userId);
      const memberName = memberUser ? memberUser.fullName : 'Member';

      const branch = await tenantDb.models.Branch.findByPk(data.branchId);
      const branchName = branch ? branch.branchName : 'Branch';

      const isUpgrade = data.notes && data.notes.startsWith('Upgrade to ');
      let actionText = 'add member';
      if (isUpgrade) actionText = 'upgrade';
      else if (data.notes && data.notes.toLowerCase().includes('renew')) actionText = 'renew';

      if (tenant && tenant.ownerUserId) {
        await notificationsService.createNotification({
          userId: tenant.ownerUserId,
          role: 'host',
          type: 'staff_action_pending',
          title: 'Pending Staff Action',
          message: `${staffName} requested to ${actionText} for ${memberName} at ${branchName} — needs your approval.`,
          deepLink: '/host/subscriptions',
          metadataJson: { subscriptionId: data.referenceEntityId, branchId: data.branchId },
        });
      }
    }).catch((notifErr) => {
      console.warn('[Notification Error] Failed to create staff action pending notification:', notifErr.message);
    }));
  }

  return { payment: result.payment, invoice: result.invoice, ...(result.reused ? { reused: true } : {}) };
};

// ── GET /payments ──────────────────────────────────────────────────────────────
// Read by no client (CMS, web, mobile): idempotency key is request-side only,
// print markers and the pending-change blob have no screen, updatedAt is unused.
const LIST_EXCLUDED_PAYMENT_COLUMNS = ['idempotencyKey', 'printedAt', 'printedBy', 'pendingChangeJson', 'expiresAt', 'updatedAt'];

const legacyPaymentStatus = (status) => {
  if (status === PaymentStatus.CANCELLED) return PaymentStatus.FAILED;
  if (status === PaymentStatus.STAFF_COLLECTED) return PaymentStatus.PENDING;
  return status;
};
const requestRecordFields = (payment) => {
  const marker = String(payment.notes || '').match(/^approval_request:([^|]+)/);
  if (!marker) return {};
  let requestedFor = null;
  const json = String(payment.notes || '').split('|').slice(1).join('|');
  try { requestedFor = JSON.parse(json).requestedFor || null; } catch (_) { /* legacy marker */ }
  return {
    isRequestRecord: true,
    requestId: marker[1],
    requestedFor: requestedFor ? { fullName: requestedFor } : null,
    requestedBy: payment.createdBy || payment.userId || null,
  };
};
const paymentCapabilities = (payment, permissions = {}) => {
  const raw = payment.paymentStatus || payment.status;
  const collected = !!(raw === PaymentStatus.STAFF_COLLECTED || payment.collectedBy || payment.staffCollectedBy || payment.collectedAt);
  const pending = raw === PaymentStatus.PENDING && !collected;
  const terminal = [PaymentStatus.COMPLETED, PaymentStatus.FAILED, PaymentStatus.CANCELLED, PaymentStatus.REFUNDED, PaymentStatus.EXPIRED].includes(raw);
  const subscriptionCancelled = ['CANCELLED', 'REJECTED', 'FAILED'].includes(String(permissions.subscriptionStatus || '').toUpperCase());
  return {
    ...requestRecordFields(payment),
    status: legacyPaymentStatus(raw),
    paymentStatus: raw,
    canRecordCollection: pending && !subscriptionCancelled && permissions.record !== false,
    canVerify: collected && !terminal && permissions.verify !== false,
    canReject: collected && !terminal && permissions.verify !== false,
  };
};

const withJoiningFeeWaiverContract = async (tenantDb, payment, permissions = {}) => {
  if (!payment || payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) return payment;
  const value = typeof payment.get === 'function' ? payment.get({ plain: true }) : payment;
  const family = await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId);
  const waiverRequests = require('./joining-fee-waiver-request.service');
  const [direct, request] = await Promise.all([
    waiverRequests.directAvailability(tenantDb, payment, permissions.waiveJoiningFee === true),
    waiverRequests.requestAvailability(tenantDb, payment, { canRecord: permissions.record === true, canWaive: permissions.waiveJoiningFee === true }),
  ]);
  return {
    ...value,
    ...(family ? { familyId: family.family.id, targetType: 'FAMILY' } : { targetType: 'PAYMENT' }),
    allowedActions: { waiveJoiningFee: direct, requestJoiningFeeWaiver: request },
  };
};

const listPayments = async (tenantDb, { userId, branchId, status, method, from, to, page, limit, offset, permissions = {}, genderScope = 'BOTH', pricingOptionId = null, durationUnit = null, durationValue = null, membershipType = null, audience = null }) => {
  const { Payment, Branch } = tenantDb.models;
  const where = {};

  const activeBranches = await Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] });
  const activeBranchIds = activeBranches.map((b) => b.id);
  if (activeBranchIds.length === 0) {
    return { count: 0, rows: [] };
  }

  if (userId) where.userId = userId;
  if (branchId) {
    if (!activeBranchIds.includes(branchId)) {
      return { count: 0, rows: [] };
    }
    where.branchId = branchId;
  } else {
    where.branchId = { [Op.in]: activeBranchIds };
  }
  if (status) where.status = status;
  if (method) where.method = method;
  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt[Op.gte] = new Date(from);
    if (to) where.createdAt[Op.lte] = new Date(to);
  }

  let snapshotRows = [];
  if (tenantDb.models.MembershipPricingSnapshot) {
    const snapshotWhere = {};
    if (pricingOptionId) snapshotWhere.pricingOptionId = pricingOptionId;
    if (durationUnit && durationUnit !== 'LEGACY') snapshotWhere.durationUnit = durationUnit;
    if (durationValue != null) snapshotWhere.durationValue = Number(durationValue);
    if (membershipType) snapshotWhere.membershipType = membershipType;
    if (audience) snapshotWhere.audience = audience;
    snapshotRows = await tenantDb.models.MembershipPricingSnapshot.findAll({ where: snapshotWhere, attributes: ['paymentId', 'pricingOptionId', 'durationUnit', 'durationValue', 'membershipType', 'audience'], raw: true }).catch(() => []);
  }
  const hasPricingFilter = Boolean(pricingOptionId || durationUnit || durationValue != null || membershipType || audience);
  if (hasPricingFilter) {
    if (durationUnit === 'LEGACY' && !pricingOptionId && durationValue == null && !membershipType && !audience) {
      const snapshotPaymentIds = (await tenantDb.models.MembershipPricingSnapshot.findAll({ attributes: ['paymentId'], raw: true }).catch(() => [])).map((row) => row.paymentId).filter(Boolean);
      if (snapshotPaymentIds.length) where.id = { [Op.notIn]: snapshotPaymentIds };
    } else {
      const ids = snapshotRows.map((row) => row.paymentId).filter(Boolean);
      // Existing plans were backfilled to EVERYONE; old payment rows have no snapshot,
      // so keep those legacy rows in the EVERYONE filter without rewriting them.
      if (audience === 'EVERYONE' && !pricingOptionId && !durationUnit && durationValue == null && !membershipType) {
        const allSnapshotIds = (await tenantDb.models.MembershipPricingSnapshot.findAll({ attributes: ['paymentId'], raw: true }).catch(() => [])).map((row) => row.paymentId).filter(Boolean);
        const legacyIds = (await Payment.findAll({ where: { ...where, id: allSnapshotIds.length ? { [Op.notIn]: allSnapshotIds } : undefined }, attributes: ['id'], raw: true })).map((row) => row.id);
        ids.push(...legacyIds);
      }
      if (!ids.length) return { payments: [], pagination: buildPagination(0, page, limit) };
      where.id = { [Op.in]: [...new Set(ids)] };
    }
  }

  const query = await Payment.findAndCountAll({
    where,
    // API-07: list rows leave out the columns no client reads. GET /payments/:id
    // (getPayment below) still returns the full record.
    attributes: { exclude: LIST_EXCLUDED_PAYMENT_COLUMNS },
    order: [['createdAt', 'DESC']],
  });
  let rows = query.rows;
  let count = query.count;
  if (branchId && genderScope !== 'BOTH') {
    const visibleIds = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, genderScope);
    const snapshotByPayment = new Map(snapshotRows.map((row) => [row.paymentId, row]));
    rows = rows.filter((payment) => {
      if (!visibleIds.has(payment.userId)) return false;
      const audience = snapshotByPayment.get(payment.id)?.audience || 'EVERYONE';
      return genderScope === 'FEMALE_ONLY' ? ['WOMEN', 'EVERYONE'].includes(audience) : ['MEN', 'EVERYONE'].includes(audience);
    });
    count = rows.length;
    rows = rows.slice(offset, offset + limit);
  }

  const { enrichAuditDetails } = require('../utils/audit.utils');
  const enrichedPayments = await enrichAuditDetails(tenantDb, rows);

  const subscriptions = tenantDb.models.MemberSubscription?.findAll ? await tenantDb.models.MemberSubscription.findAll({
    where: { id: [...new Set(enrichedPayments.map((p) => p.referenceEntityId).filter(Boolean))] },
    attributes: ['id', 'status'],
    raw: true,
  }) : [];
  const subscriptionStatus = new Map(subscriptions.map((s) => [s.id, s.status]));
  const snapshotMap = new Map(snapshotRows.map((row) => [row.paymentId, row]));
  const serializedPayments = await Promise.all(enrichedPayments.map(async (p) => {
    const snapshot = snapshotMap.get(p.id);
    const serialized = { ...p, optionId: snapshot?.pricingOptionId || null, durationLabel: snapshot ? require('./membership-pricing.service').durationLabel(snapshot) : 'LEGACY', membershipType: snapshot?.membershipType || null, audience: snapshot?.audience || 'EVERYONE', ...paymentCapabilities(p, { ...permissions, subscriptionStatus: subscriptionStatus.get(p.referenceEntityId) }) };
    return withJoiningFeeWaiverContract(tenantDb, serialized, permissions);
  }));
  const withServiceContext = await require('./service-catalog.service').servicePaymentContexts(tenantDb.models, serializedPayments);
  return { payments: withServiceContext, pagination: buildPagination(count, page, limit) };
};

// ── GET /payments/:id ─────────────────────────────────────────────────────────
const getPayment = async (tenantDb, paymentId, permissions = {}) => {
  const { Payment } = tenantDb.models;
  const payment = await Payment.findByPk(paymentId);
  if (!payment) throw createError('Payment not found', 404);
  if (payment.branchId && permissions.genderScope && permissions.genderScope !== 'BOTH') {
    const visibleIds = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, payment.branchId, permissions.genderScope);
    if (!visibleIds.has(payment.userId)) throw createError('Payment not found', 404);
  }

  const { enrichAuditDetails } = require('../utils/audit.utils');
  const [enriched] = await enrichAuditDetails(tenantDb, [payment]);
  let subscriptionStatus;
  if (enriched.referenceEntityId && tenantDb.models.MemberSubscription) {
    const subscription = await tenantDb.models.MemberSubscription.findByPk(enriched.referenceEntityId, { attributes: ['status'] });
    subscriptionStatus = subscription?.status;
  }
  const serialized = await withJoiningFeeWaiverContract(tenantDb,
    { ...enriched, ...paymentCapabilities(enriched, { ...permissions, subscriptionStatus }) }, permissions);
  const [withServiceContext] = await require('./service-catalog.service').servicePaymentContexts(tenantDb.models, [serialized]);
  return withServiceContext;
};

// ── POST /payments/:id/verify ──────────────────────────────────────────────────
/**
 * Tenant (GYM_HOST) gives final approval to a PENDING or STAFF_COLLECTED payment.
 * Activates the linked subscription and marks the invoice as PAID.
 */
/**
 * P5b item 4 (R-81): a payment is only approved or collected at a branch that
 * is open. Deleting a branch is refused while it has payments in progress, so
 * this is defence in depth (an admin path, an older client, a race). Rejecting
 * stays allowed, so the host can always clear a payment.
 */
const _paymentBranch = async (tenantDb, payment) => {
  const { Branch, MemberSubscription } = tenantDb.models;
  if (!Branch) return null;
  let branchId = payment.branchId;
  if (!branchId && payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId && MemberSubscription) {
    const sub = await MemberSubscription.findByPk(payment.referenceEntityId, { attributes: ['branchId'] });
    branchId = sub?.branchId || null;
  }
  return branchId ? Branch.findByPk(branchId) : null;
};

const _assertBranchTakesPayments = (branch) => {
  if (branch && branch.status !== 'ACTIVE') {
    throw createError('This branch is closed, so this payment cannot be approved. Reject it instead.', 409, 'branch_inactive');
  }
};

const verifyPayment = async (tenantDb, paymentId, verifiedByUserId, notes, waiveJoiningFee = false, auditContext = {}) => {
  const { Payment, Invoice, MemberSubscription, MembershipPlan } = tenantDb.models;

  const payment = await Payment.findByPk(paymentId);
  if (!payment) throw createError('Payment not found', 404);
  let verifiedServicePurchase = null;
  const requestedStartDate = auditContext.startDate || null;
  if (requestedStartDate && payment.paymentFor !== 'MEMBERSHIP') {
    throw createError('A start date can only be set when approving a membership payment', 422, 'start_date_not_allowed');
  }

  const branch = await _paymentBranch(tenantDb, payment);
  _assertBranchTakesPayments(branch);
  if (branch) {
    const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
    assertBranchNotBillingLocked(branch);
  }

  const verifiableStatuses = [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED];
  if (!verifiableStatuses.includes(payment.status)) {
    throw createError(`Payment is already ${payment.status.toLowerCase()}`, 409);
  }

  let waiverResult = null;
  if (waiveJoiningFee === true) {
    const family = payment.referenceEntityId
      ? await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId) : null;
    const waiverService = require('./joining-fee-waiver.service');
    waiverResult = family
      ? await waiverService.applyFamily(tenantDb, paymentId, verifiedByUserId, auditContext.reason, auditContext.actorRole || 'HOST', 'VERIFY', { waiverRequest: auditContext.waiverRequest || null })
      : await waiverService.apply(tenantDb, paymentId, verifiedByUserId, auditContext.reason, auditContext.actorRole || 'HOST', 'VERIFY', { waiverRequest: auditContext.waiverRequest || null });
    await payment.reload();
  }

  let finalAmountMinor = toMinorUnits(payment.amount);
  let finalAmount = fromMinorUnits(finalAmountMinor);
  let waivedJoiningMinor = 0;
  let membershipPrice = null;
  let membershipSubscription = null;
  let membershipPlan = null;
  let familyLifecycle = null;
  let familyLink = null;
  let familyMemberAddLifecycle = null;
  let familyMemberAdd = null;
  let familyRenewalLifecycle = null;
  let familyRenewal = null;
  let familyActivationCommitted = false;
  if (payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP') {
    membershipSubscription = await MemberSubscription.findByPk(payment.referenceEntityId);
    const wasCollected = Boolean(
      payment.collectedBy || payment.staffCollectedBy || payment.collectedAt
      || payment.status === PaymentStatus.STAFF_COLLECTED
    );
    if (membershipSubscription && ['CANCELLED', 'REJECTED', 'FAILED'].includes(membershipSubscription.status) && !wasCollected) {
      throw createError(
        `Payment cannot be verified because the membership is ${String(membershipSubscription.status).toLowerCase()}.`,
        409,
        'payment_not_verifiable'
      );
    }
    membershipPlan = membershipSubscription
      ? await MembershipPlan.findByPk(membershipSubscription.membershipPlanId)
      : null;
    // A few isolated unit tests intentionally stub only findByPk. Production
    // models always have findOne; the additive response fields may be omitted
    // from those narrow stubs without changing the verify mutation they test.
    if (membershipSubscription && membershipPlan && typeof MemberSubscription.findOne === 'function') {
      membershipPrice = await require('./subscription.service').priceFirstPayment(
        tenantDb.models,
        membershipPlan,
        membershipSubscription.userId,
        membershipSubscription.branchId,
        { waiveJoiningFee: waiveJoiningFee === true }
      );
    }
    familyLifecycle = require('./family-lifecycle.service');
    familyLink = await familyLifecycle.familyForSubscription(tenantDb.models, payment.referenceEntityId);
    familyMemberAddLifecycle = require('./family-members.service');
    familyMemberAdd = familyLink?.family.status === 'ACTIVE'
      ? await familyMemberAddLifecycle.pendingAddForPayment(tenantDb, payment.id)
      : null;
    familyRenewalLifecycle = require('./family-renewal.service');
    familyRenewal = familyLink ? await familyRenewalLifecycle.findPendingRenewal(tenantDb, payment) : null;
    if (familyLink && require('./subscription.service').parsePendingChange(payment) && !familyRenewal) {
      throw createError('Family lifecycle payments must use the family quote and renewal flow.', 409, 'family_quote_required');
    }
    if (familyLink && familyLink.family.status !== 'PENDING' && !familyMemberAdd && !familyRenewal) {
      throw createError('Family lifecycle payments must use the family quote and renewal flow.', 409, 'family_quote_required');
    }
  }
  // Validate the override before completing the payment or invoice. Activation
  // calls the same authority again when it writes the final dates.
  if (requestedStartDate) {
    if (!membershipSubscription) {
      throw createError('The membership for this payment was not found', 422, 'start_date_not_allowed');
    }
    await require('./subscription.service').datesOnApproval(
      tenantDb.models, membershipSubscription, null, requestedStartDate, auditContext.reason
    );
  }
  if (waiverResult) {
    waivedJoiningMinor = toMinorUnits(waiverResult.waivedAmount);
    finalAmountMinor = toMinorUnits(payment.amount);
  }

  const collectedAt = payment.collectedAt || new Date();
  const collectedBy = payment.collectedBy || payment.staffCollectedBy || verifiedByUserId;
  const updatePayload = {
    status: PaymentStatus.COMPLETED,
    amount: finalAmount,
    paidAt: new Date(),
    collectedAt,
    collectedBy,
    staffCollectedBy: payment.staffCollectedBy || (!payment.collectedBy ? verifiedByUserId : null),
    verifiedAt: new Date(),
    verifiedBy: verifiedByUserId,
    notes: notes || payment.notes,
  };
  if (!payment.businessDate) {
    const ledgerService = require('./ledger.service');
    const effectivePayment = {
      ...(payment.dataValues || payment),
      paidAt: payment.paidAt || updatePayload.paidAt,
    };
    const originalTime = ledgerService.getPaymentCollectionTime(effectivePayment);
    updatePayload.businessDate = await ledgerService.stampBusinessDate(tenantDb, payment.branchId, originalTime);
  }

  const targetBusinessDate = payment.businessDate || updatePayload.businessDate;
  if (payment.branchId && targetBusinessDate && tenantDb.models.LedgerDay) {
    const closedDay = await tenantDb.models.LedgerDay.findOne({
      where: {
        branchId: payment.branchId,
        businessDate: targetBusinessDate,
        status: 'CLOSED',
      },
    });
    if (closedDay) {
      const err = createError(
        `Ledger day ${targetBusinessDate} for this branch is closed. Cannot verify payment into a closed day.`,
        409
      );
      err.code = 'ledger_day_closed';
      throw err;
    }
  }

  if (payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId) {
    await require('./referral.service').transitionForPayment(tenantDb, payment, { action: 'CHECK', actorId: verifiedByUserId });
  }
  let serviceInvoiceHandled = false;
  let ordinaryInvoiceUpdates = null;
  const syncLockedAmount = (lockedPayment) => {
    finalAmountMinor = toMinorUnits(lockedPayment.amount);
    finalAmount = fromMinorUnits(finalAmountMinor);
    updatePayload.amount = finalAmount;
  };
  const shouldActivateFamily = familyLink && membershipSubscription && familyLink.family.status === 'PENDING';
  if (shouldActivateFamily || familyMemberAdd || familyRenewal) {
    await tenantDb.sequelize.transaction(async (transaction) => {
      const lockedPayment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!lockedPayment || !verifiableStatuses.includes(lockedPayment.status)) throw createError('Payment is no longer awaiting verification.', 409, 'payment_not_verifiable');
      syncLockedAmount(lockedPayment);
      await lockedPayment.update(updatePayload, { transaction, fromPaymentServiceTransition: true });
      const lockedValues = lockedPayment.get({ plain: true });
      if (typeof payment.set === 'function') payment.set(lockedValues);
      else Object.assign(payment, lockedValues);
      const invoiceWhere = familyMemberAdd
        ? { id: familyMemberAdd.snapshot.invoiceId, status: InvoiceStatus.ISSUED }
        : { referenceEntityId: payment.referenceEntityId, status: InvoiceStatus.ISSUED };
      const [invoicesUpdated] = await Invoice.update(
        { status: InvoiceStatus.PAID, paidAt: new Date(), totalAmount: finalAmount },
        { where: invoiceWhere, transaction }
      );
      if (invoicesUpdated === 0) throw createError('The family payment invoice was not found for verification.', 409, 'family_invoice_missing');
      if (familyMemberAdd) {
        const activated = await familyMemberAddLifecycle.activateAddPayment(tenantDb, payment, transaction);
        if (!activated) throw createError('Pending family member add was not found.', 409, 'family_member_add_missing');
      } else if (familyRenewal) {
        await familyRenewalLifecycle.applyVerifiedPayment(tenantDb, payment, transaction);
      } else {
        await familyLifecycle.activateGroup(tenantDb, payment.referenceEntityId, { transaction, activateSubscription: _activateSubscription, requestedStartDate, startDateReason: auditContext.reason });
      }
    });
    familyActivationCommitted = true;
  } else if (payment.paymentFor === 'SERVICE') {
    const transitionedPayment = await tenantDb.sequelize.transaction(async (transaction) => {
      const lockedPayment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!lockedPayment || ![PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED].includes(lockedPayment.status)) {
        throw createError('Payment is no longer awaiting verification.', 409, 'payment_not_verifiable');
      }
      syncLockedAmount(lockedPayment);
      const purchase = lockedPayment.referenceEntityId && tenantDb.models.ServicePurchase
        ? await tenantDb.models.ServicePurchase.findByPk(lockedPayment.referenceEntityId, { transaction, lock: transaction.LOCK.UPDATE })
        : null;
      if (!purchase || purchase.paymentId !== lockedPayment.id) throw createError('Service purchase not found', 404, 'service_purchase_not_found');
      if (purchase.status !== 'PENDING') throw createError('Service purchase is no longer awaiting payment verification.', 409, 'service_purchase_not_pending');
      await lockedPayment.update(updatePayload, { transaction, fromPaymentServiceTransition: true });
      const [invoicesUpdated] = await Invoice.update(
        { status: InvoiceStatus.PAID, paidAt: new Date(), totalAmount: finalAmount },
        { where: { referenceEntityId: purchase.id, invoiceType: 'SERVICE', status: InvoiceStatus.ISSUED }, transaction }
      );
      if (invoicesUpdated === 0) throw createError('The service invoice was not found for this payment.', 409, 'service_invoice_not_found');
      await purchase.update({ status: 'ACTIVE' }, { transaction });
      if (tenantDb.models.ServicePurchaseEvent) {
        await tenantDb.models.ServicePurchaseEvent.create({ purchaseId: purchase.id, eventType: 'PURCHASE_ACTIVATED', quantity: 0, reason: 'Payment verified', actorUserId: verifiedByUserId, beforeBalance: purchase.remainingSessions, afterBalance: purchase.remainingSessions }, { transaction });
      }
      verifiedServicePurchase = purchase;
      return lockedPayment;
    });
    const values = transitionedPayment?.get ? transitionedPayment.get({ plain: true }) : transitionedPayment;
    if (typeof payment.set === 'function') payment.set(values);
    else Object.assign(payment, values);
    serviceInvoiceHandled = true;
  } else {
    await tenantDb.sequelize.transaction(async (transaction) => {
      const lockedPayment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
      if (!lockedPayment || !verifiableStatuses.includes(lockedPayment.status)) throw createError('Payment is no longer awaiting verification.', 409, 'payment_not_verifiable');
      syncLockedAmount(lockedPayment);
      await lockedPayment.update(updatePayload, { transaction, fromPaymentServiceTransition: true });
      if (payment.referenceEntityId) {
        const [count] = await Invoice.update(
          { status: InvoiceStatus.PAID, paidAt: new Date(), totalAmount: finalAmount },
          { where: { referenceEntityId: payment.referenceEntityId, status: InvoiceStatus.ISSUED }, transaction }
        );
        ordinaryInvoiceUpdates = count;
      }
      const values = lockedPayment.get({ plain: true });
      if (typeof payment.set === 'function') payment.set(values);
      else Object.assign(payment, values);
    });
  }
  if (payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId) {
    await require('./referral.service').transitionForPayment(tenantDb, payment, { action: 'CONFIRM', actorId: verifiedByUserId });
  }

  const finalBusinessDate = payment.businessDate || updatePayload.businessDate;
  if (payment.branchId && finalBusinessDate) {
    require('./ledger.service').notifyLedgerUpdated(tenantDb.organizationId, payment.branchId, finalBusinessDate);
  }

  if (payment.referenceEntityId) {
    const [invoicesUpdated] = (familyActivationCommitted || serviceInvoiceHandled) ? [1] : ordinaryInvoiceUpdates !== null ? [ordinaryInvoiceUpdates] : await Invoice.update(
      { status: InvoiceStatus.PAID, paidAt: new Date(), totalAmount: finalAmount },
      { where: { referenceEntityId: payment.referenceEntityId, status: InvoiceStatus.ISSUED } }
    );

    // A verified payment with no matching ISSUED invoice to mark PAID used to
    // just stop here — the update matched zero rows and nothing was logged,
    // so the payment ended up verified with no invoice ever existing for it.
    // Every subscription created before invoices were consistently generated
    // on enrolment hits this. A completed payment should always have a paid
    // invoice behind it, so this creates the missing one rather than leaving
    // the gap: same _createInvoice() the direct-payment path already uses.
    if (invoicesUpdated === 0 && payment.paymentFor === 'MEMBERSHIP') {
      try {
        const subscription = await MemberSubscription.findByPk(payment.referenceEntityId);
        if (subscription) {
          const plan = await MembershipPlan.findByPk(subscription.membershipPlanId);
          if (plan) {
            await _createInvoice(tenantDb.models, {
              userId: payment.userId,
              payment,
              subscription,
              plan,
              createdBy: verifiedByUserId,
              createdByRole: 'HOST',
              branchId: payment.branchId || subscription.branchId,
              waivedJoiningMinor,
            });
          }
        }
      } catch (err) {
        console.warn('[payments] backfill invoice on verify failed:', err.message);
      }
    }

    if (payment.paymentFor === 'MEMBERSHIP') {
      const subscriptionService = require('./subscription.service');
      const change = subscriptionService.parsePendingChange(payment);
      const shouldActivate = membershipSubscription
        && (membershipSubscription.status === 'PENDING'
          || membershipSubscription.status === 'EXPIRED'
          || (membershipSubscription.endDate && String(membershipSubscription.endDate).slice(0, 10) < String(require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone || 'Asia/Karachi'))));
      // A renewal marker is applied exactly once below. Activation first would
      // alter the dates and make the renewal extend the new period again.
      if (shouldActivate && change?.type !== 'RENEW' && !familyActivationCommitted) {
        const familyLifecycle = require('./family-lifecycle.service');
        const familyLink = await familyLifecycle.familyForSubscription(tenantDb.models, payment.referenceEntityId);
        if (familyLink) {
          await tenantDb.sequelize.transaction(async (transaction) => familyLifecycle.activateGroup(
            tenantDb,
            payment.referenceEntityId,
            {
              transaction,
              activateSubscription: _activateSubscription,
              requestedStartDate,
              startDateReason: auditContext.reason,
            }
          ));
        } else {
          await _activateSubscription(tenantDb, payment.referenceEntityId, null, requestedStartDate, auditContext.reason);
        }
        await _applyGymGender(tenantDb, payment.referenceEntityId, auditContext.gymGender, verifiedByUserId, auditContext.actorRole, auditContext.req);
      } else if (auditContext.gymGender !== undefined) {
        await _applyGymGender(tenantDb, payment.referenceEntityId, auditContext.gymGender, verifiedByUserId, auditContext.actorRole, auditContext.req);
      }

      // FLOW-08: the change this payment paid for applies only now.
      if (change && change.type === 'UPGRADE') {
        await subscriptionService.applyUpgrade(tenantDb.models, payment.referenceEntityId, change.planId, null, change.pricingOptionId ? { pricingOptionId: change.pricingOptionId, membershipType: change.membershipType } : null);
      } else if (change && change.type === 'CHANGE_PLAN') {
        await subscriptionService.applyUpgrade(tenantDb.models, payment.referenceEntityId, change.planId, null, change.pricingOptionId ? { pricingOptionId: change.pricingOptionId, membershipType: change.membershipType } : null);
        await payment.update({ pendingChangeJson: null });
      } else if (change && change.type === 'RENEW') {
        await subscriptionService.applyRenewal(tenantDb.models, payment.referenceEntityId, change.planId);
        await payment.update({ pendingChangeJson: null });
      }
    }
  }

  // The waiver adjustment and its immutable audit entry were committed together
  // by joining-fee-waiver.service before the payment transition.

  if (requestedStartDate) {
    await require('./audit.service').record(
      {
        tenantDb,
        userId: verifiedByUserId,
        roleKey: auditContext.roleKey || auditContext.actorRole || null,
        branchId: payment.branchId,
        req: auditContext.req,
      },
      {
        action: 'subscriptions.set_start_date',
        targetType: 'MemberSubscription',
        targetId: payment.referenceEntityId,
        after: { startDate: requestedStartDate, reason: auditContext.reason || null },
      }
    );
  }

  if (familyMemberAdd) {
      const lines = familyMemberAdd.snapshot.lines || [];
      payment.setDataValue('price', lines.filter((line) => line.type === 'MEMBERSHIP').reduce((sum, line) => sum + Number(line.amount || 0), 0));
      payment.setDataValue('joiningFee', lines.filter((line) => line.type === 'JOINING_FEE').reduce((sum, line) => sum + Number(line.amount || 0), 0));
      payment.setDataValue('securityFee', lines.filter((line) => line.type === 'SECURITY_DEPOSIT').reduce((sum, line) => sum + Number(line.amount || 0), 0));
      payment.setDataValue('total', require('../utils/money.utils').toMajorUnitsNumber(finalAmountMinor));
      payment.setDataValue('isNewMember', false);
      payment.setDataValue('joiningFeeWaived', false);
  } else if (familyLink) {
      const familyPricing = familyLink.family.priceSnapshot?.pricing || {};
      const familyMembers = familyLink.family.priceSnapshot?.memberPrices || [];
      payment.setDataValue('price', familyPricing.subtotal ?? null);
      payment.setDataValue('joiningFee', familyMembers.reduce((sum, member) => sum + Number(member.joiningMinor || 0), 0) / 100);
      payment.setDataValue('securityFee', familyMembers.reduce((sum, member) => sum + Number(member.securityMinor || 0), 0) / 100);
      payment.setDataValue('total', require('../utils/money.utils').toMajorUnitsNumber(finalAmountMinor));
      payment.setDataValue('isNewMember', familyMembers.every((member) => member.isNewMember));
      payment.setDataValue('joiningFeeWaived', false);
  } else if (membershipPrice) {
      payment.setDataValue('price', require('../utils/money.utils').toMajorUnitsNumber(membershipPrice.subtotalMinor));
      payment.setDataValue('joiningFee', require('../utils/money.utils').toMajorUnitsNumber(membershipPrice.joiningMinor));
      payment.setDataValue('securityFee', require('../utils/money.utils').toMajorUnitsNumber(membershipPrice.securityMinor));
      payment.setDataValue('total', require('../utils/money.utils').toMajorUnitsNumber(finalAmountMinor));
      payment.setDataValue('isNewMember', membershipPrice.isNewMember);
      payment.setDataValue('joiningFeeWaived', waivedJoiningMinor > 0);
  }

  // Create unified in-app notifications
  try {
    const { Tenant, User } = require('../models/platform');
    const notificationsService = require('./notifications.service');
    const tenant = await Tenant.findByPk(tenantDb.organizationId);

    // Load helper objects to construct friendly notification texts
    const travelerUser = await User.findByPk(payment.userId);
    const memberName = travelerUser ? travelerUser.fullName : 'Member';

    let planName = payment.paymentFor === 'SERVICE' ? 'service' : 'Membership';
    let branchName = 'Branch';
    if (payment.paymentFor === 'SERVICE' && verifiedServicePurchase) {
      const snapshot = verifiedServicePurchase.snapshot || {};
      planName = snapshot.serviceName || snapshot.service?.name || 'service';
      const branch = await tenantDb.models.Branch.findByPk(verifiedServicePurchase.branchId);
      if (branch) branchName = branch.branchName;
    } else if (payment.referenceEntityId) {
      const subscription = await MemberSubscription.findByPk(payment.referenceEntityId);
      if (subscription) {
        const plan = await MembershipPlan.findByPk(subscription.membershipPlanId);
        if (plan) planName = plan.name;
        const branch = await tenantDb.models.Branch.findByPk(subscription.branchId || payment.branchId);
        if (branch) branchName = branch.branchName;
      }
    }

    const isUpgrade = payment.notes && payment.notes.startsWith('Upgrade to ');

    // 1. Recipient: Traveler
    await notificationsService.createNotification(payment.paymentFor === 'SERVICE'
      ? {
        userId: payment.userId,
        role: 'traveler',
        type: 'service_purchase_activated',
        title: 'Service Purchase Active',
        message: `Your purchase of ${planName} is now active.`,
        deepLink: `/me/services/${verifiedServicePurchase.id}`,
        metadataJson: {
          purchaseId: verifiedServicePurchase.id,
          serviceId: verifiedServicePurchase.serviceId,
          branchId: verifiedServicePurchase.branchId,
          optionId: verifiedServicePurchase.optionId,
          occurredAt: new Date().toISOString(),
        },
      }
      : {
      userId: payment.userId,
      role: 'traveler',
      type: isUpgrade ? 'subscription_upgrade_activated' : 'subscription_activated',
      title: isUpgrade ? 'Upgrade Active' : 'Subscription Activated',
      message: isUpgrade
        ? `Your upgrade to ${planName} is now active!`
        : `Your subscription to ${planName} is now active!`,
      deepLink: '/traveler/subscriptions',
      metadataJson: { subscriptionId: payment.referenceEntityId },
      });

    // 2. Recipient: Host (keep current notification)
    if (tenant && tenant.ownerUserId) {
      await notificationsService.createNotification({
        userId: tenant.ownerUserId,
        role: 'host',
        type: 'payment_update',
        title: 'Payment Verification Successful',
        message: `Payment of PKR ${finalAmount} has been successfully verified.`,
        deepLink: payment.paymentFor === 'SERVICE' && verifiedServicePurchase
          ? `/host/services/purchases/${verifiedServicePurchase.id}`
          : '/host/subscriptions',
        metadataJson: payment.paymentFor === 'SERVICE' && verifiedServicePurchase
          ? { purchaseId: verifiedServicePurchase.id, serviceId: verifiedServicePurchase.serviceId, branchId: verifiedServicePurchase.branchId }
          : { subscriptionId: payment.referenceEntityId },
      });
    }

    // 3. Recipient: Admin (Oversight/Audit)
    if (tenant) {
      const hostUser = await User.findByPk(tenant.ownerUserId);
      const hostName = hostUser ? hostUser.fullName : 'Host';
      const admins = await User.findAll({ where: { role: 'PLATFORM_ADMIN' } });
      for (const admin of admins) {
        await notificationsService.createNotification({
          userId: admin.id,
          role: 'admin',
          type: payment.paymentFor === 'SERVICE' ? 'service_purchase_activated' : 'subscription_verified_audit',
          title: payment.paymentFor === 'SERVICE' ? 'Service Purchase Activated' : 'Subscription Verified',
          message: payment.paymentFor === 'SERVICE'
            ? `Service purchase activated: ${memberName} → ${planName} at ${branchName} (Host: ${hostName}).`
            : `Subscription verified: ${memberName} → ${planName} at ${branchName} (Host: ${hostName}).`,
          deepLink: `/admin/organizations/${tenant.id}`,
          metadataJson: payment.paymentFor === 'SERVICE' && verifiedServicePurchase
            ? { purchaseId: verifiedServicePurchase.id, serviceId: verifiedServicePurchase.serviceId, branchId: verifiedServicePurchase.branchId, organizationId: tenant.id }
            : { subscriptionId: payment.referenceEntityId, organizationId: tenant.id },
        });
      }
    }

    // 4. Recipient: Staff (if this payment was recorded by staff)
    if (payment.createdBy && tenant && payment.createdBy !== tenant.ownerUserId) {
      let actionText = 'add member';
      if (isUpgrade) actionText = 'upgrade';
      else if (payment.notes && payment.notes.toLowerCase().includes('renew')) actionText = 'renew';

      await notificationsService.createNotification({
        userId: payment.createdBy,
        role: 'staff',
        type: 'staff_action_approved',
        title: 'Request Approved',
        message: `Your request to ${actionText} for ${memberName} was approved.`,
        deepLink: '/staff/dashboard',
        metadataJson: { subscriptionId: payment.referenceEntityId },
      });
    }
  } catch (notifErr) {
    console.warn('[Notification Error] Failed to create payment verification notifications:', notifErr.message);
  }

  return payment.reload();
};

// ── POST /payments/:id/action ──────────────────────────────────────────────────
/**
 * Unified action endpoint.
 *
 * Actions (permission already checked by the controller against the payment's
 * own branch — payments.record for collect/reject, payments.verify for verify):
 *  collect  → PENDING → STAFF_COLLECTED (step 1)
 *  verify   → (PENDING | STAFF_COLLECTED) → COMPLETED (step 2)
 *  reject   → (PENDING | STAFF_COLLECTED) → FAILED
 */
const verifyOrRejectPayment = async (tenantDb, paymentId, actorUserId, actorRole, {
  action, notes, rejectedReason, waiveJoiningFee, startDate, reason, shift, method, gymGender, waiverRequest = null, req, deferActivation = false,
}) => {
  const { Payment, Invoice } = tenantDb.models;

  const payment = await Payment.findByPk(paymentId);
  if (!payment) throw createError('Payment not found', 404);
  let serviceInvoiceHandled = false;
  let rejectedServicePurchase = null;

  // Keep invalid gender and a missing target ahead of every payment mutation,
  // including the first half of collectAndVerify.
  if (gymGender !== undefined && gymGender !== null && !['MALE', 'FEMALE'].includes(gymGender)) {
    throw createError('gymGender must be MALE, FEMALE, or null', 422, 'invalid_gender');
  }
  if (gymGender !== undefined && payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId) {
    const memberTarget = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId, { attributes: ['id'] });
    if (!memberTarget) throw createError('The membership for this payment was not found', 422, 'member_not_found');
  }

  // Validate a requested membership period before any collection transition.
  // In particular, collectAndVerify used to collect first and let verify reject
  // the date afterwards, leaving money in STAFF_COLLECTED on a refused request.
  const validateRequestedMembershipStart = async () => {
    if (!startDate || payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) return;
    const subscription = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId);
    if (!subscription) throw createError('The membership for this payment was not found', 422, 'start_date_not_allowed');
    await require('./subscription.service').datesOnApproval(
      tenantDb.models, subscription, null, startDate, reason
    );
  };

  if (action === 'recordCollection') action = 'collect';
  if (action === 'collectAndVerify') {
    await validateRequestedMembershipStart();
    await verifyOrRejectPayment(tenantDb, paymentId, actorUserId, actorRole, {
      action: 'collect', notes, waiveJoiningFee, startDate, reason, shift, method, gymGender, waiverRequest, req, deferActivation: true,
    });
    return verifyOrRejectPayment(tenantDb, paymentId, actorUserId, actorRole, {
      action: 'verify', notes, waiveJoiningFee: false, startDate, reason, gymGender, req,
    });
  }

  if (action === 'collect') {
    await validateRequestedMembershipStart();
    const branch = await _paymentBranch(tenantDb, payment);
    _assertBranchTakesPayments(branch);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
    if (payment.status !== PaymentStatus.PENDING) {
      const code = payment.status === PaymentStatus.STAFF_COLLECTED || payment.collectedAt || payment.collectedBy || payment.staffCollectedBy
        ? 'payment_already_collected'
        : undefined;
      throw createError(`Cannot collect a payment that is already ${payment.status.toLowerCase()}`, 409, code);
    }
    const collectionMethod = method || payment.method;
    const allowedCollectionMethods = Object.values(require('../constants/payment-status').PaymentMethod)
      .filter((method) => method !== 'TEST');
    if (!allowedCollectionMethods.includes(collectionMethod)) {
      throw createError(`Invalid collection method: ${collectionMethod}`, 422, 'validation_error');
    }
    const collectionTime = new Date();
    const effectiveBranchId = branch?.id || payment.branchId;
    const businessDate = effectiveBranchId
      ? await require('./ledger.service').stampBusinessDate(tenantDb, effectiveBranchId, collectionTime)
      : payment.businessDate;
    if (effectiveBranchId && businessDate && tenantDb.models.LedgerDay) {
      const closedDay = await tenantDb.models.LedgerDay.findOne({
        where: { branchId: effectiveBranchId, businessDate, status: 'CLOSED' },
      });
      if (closedDay) {
        const err = createError(
          `Ledger day ${businessDate} for this branch is closed. Cannot record a new collection into a closed day.`,
          409,
          'ledger_day_closed'
        );
        throw err;
      }
    }
    const requestedMethod = payment.method;
    let periodForCollection = null;
    if (payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP') {
      const periodSub = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId);
      if (periodSub) {
        const periodChange = require('./subscription.service').parsePendingChange(payment);
        const periodBusinessDate = businessDate;
        const periodEnded = periodSub.endDate && String(periodSub.endDate).slice(0, 10) < String(periodBusinessDate);
        const periodPlanId = periodChange?.type === 'RENEW' || (periodEnded && periodSub.status !== 'CANCELLED')
          ? (periodChange?.planId || periodSub.membershipPlanId)
          : null;
        periodForCollection = await require('./subscription.service').paymentPeriodFor(
          tenantDb.models, periodSub, periodPlanId, null, startDate || null
        );
      }
    }
    const collectedValues = {
      status: PaymentStatus.STAFF_COLLECTED,
      method: collectionMethod,
      staffCollectedBy: actorUserId,
      collectedBy: actorUserId,
      source: payment.source || 'STAFF',
      shift: shift || payment.shift || 'DEFAULT',
      collectedAt: collectionTime,
      businessDate,
      notes: notes || payment.notes,
      ...(startDate || !payment.periodStartDate ? {
        periodStartDate: periodForCollection?.startDate || null,
        periodEndDate: periodForCollection?.endDate || null,
      } : {}),
    };
    const collectedState = await tenantDb.sequelize.transaction(async (transaction) => {
      const lockedPayment = await Payment.findByPk(payment.id, { transaction, lock: transaction.LOCK.UPDATE });
      if (!lockedPayment || lockedPayment.status !== PaymentStatus.PENDING) {
        if (waiverRequest) {
          await require('./joining-fee-waiver-request.service').cancel(
            tenantDb, waiverRequest, actorUserId, 'COLLECTION_NO_LONGER_AWAITING', transaction,
          );
          return { paymentNotAwaitingCollection: true };
        }
        throw createError('Payment is no longer pending collection.', 409, 'payment_already_collected');
      }
      if (waiveJoiningFee === true) {
        const waiverResult = await require('./joining-fee-waiver.service').apply(
          tenantDb, lockedPayment.id, actorUserId, reason, actorRole, waiverRequest ? 'APPROVED_REQUEST' : 'COLLECT', {
            transaction, waiverRequest, collectionMethod, startDate,
          }
        );
        if (waiverResult?.waiverRequestCancelled) {
          return { waiverRequestCancelled: true, cancelReason: waiverResult.cancelReason };
        }
        await lockedPayment.reload({ transaction });
      }
      await lockedPayment.update(collectedValues, { transaction, fromCollectionTransition: true });
      return lockedPayment.get({ plain: true });
    });
    if (collectedState?.waiverRequestCancelled) {
      throw createError('The quote changed before collection. The waiver request was cancelled; review the updated quote and request a new waiver.', 409, 'waiver_request_quote_changed_at_collection');
    }
    if (collectedState?.paymentNotAwaitingCollection) {
      throw createError('This payment is not awaiting collection.', 409, 'payment_not_awaiting_collection');
    }
    if (typeof payment.set === 'function') payment.set(collectedState);
    else Object.assign(payment, collectedState);
    // A requested waiver was atomically recorded with the payment/invoice
    // adjustment before this status transition.
    if (payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP') {
      // Collection grants access; verification only changes the money state.
      const currentSubscription = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId);
      const subscriptionService = require('./subscription.service');
      const change = subscriptionService.parsePendingChange(payment);
      const sub = currentSubscription || await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId);
      const ended = sub?.endDate && String(sub.endDate).slice(0, 10) < String(businessDate);
      const appliesRenewal = change?.type === 'RENEW' || (ended && sub.status !== 'CANCELLED');
      const shouldActivate = currentSubscription
        && (currentSubscription.status === 'PENDING' || currentSubscription.status === 'EXPIRED'
          || (currentSubscription.endDate && String(currentSubscription.endDate).slice(0, 10) < String(businessDate)));
      // Renewal dates are applied exactly once below. Calling activation first
      // would make a member-created renewal start today and then extend again.
      if (shouldActivate && !appliesRenewal && !deferActivation) {
        await _activateSubscription(tenantDb, payment.referenceEntityId, null, startDate, reason);
        await _applyGymGender(tenantDb, payment.referenceEntityId, gymGender, actorUserId, actorRole, req);
      }
      if (!shouldActivate && gymGender !== undefined) await _applyGymGender(tenantDb, payment.referenceEntityId, gymGender, actorUserId, actorRole, req);
      if (appliesRenewal) {
        await subscriptionService.applyRenewal(tenantDb.models, payment.referenceEntityId, change?.planId || sub.membershipPlanId, change?.startDate || null, null, change?.reason || null, change?.durationUnit ? { durationUnit: change.durationUnit, durationValue: change.durationValue, pricingOptionId: change.pricingOptionId, membershipType: change.membershipType } : null);
        await payment.update({ pendingChangeJson: null });
      }
    }
    await require('./audit.service').record(
      { tenantDb, userId: actorUserId, roleKey: actorRole, branchId: effectiveBranchId },
      {
        action: 'payments.collect',
        targetType: 'Payment',
        targetId: payment.id,
        after: { requestedMethod, collectionMethod, collectedAt: collectionTime, businessDate },
      }
    );
    if (effectiveBranchId && businessDate) {
      require('./ledger.service').notifyLedgerUpdated(tenantDb.organizationId, effectiveBranchId, businessDate);
    }

  } else if (action === 'verify') {
    // Permission already checked by the controller (payments.verify on this
    // payment's own branch) — it needs the branch to resolve that, which is why
    // the check lives there instead of here.
    return verifyPayment(tenantDb, paymentId, actorUserId, notes, waiveJoiningFee, { actorRole, startDate, reason, gymGender, waiverRequest, req });

  } else if (action === 'reject') {
    const rejectableStatuses = [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED];
    if (!rejectableStatuses.includes(payment.status)) {
      throw createError(`Payment is already ${payment.status.toLowerCase()}`, 409);
    }
    if (payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP') {
      const sub = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId, { attributes: ['status'] });
      const wasCollected = Boolean(payment.collectedBy || payment.staffCollectedBy || payment.collectedAt || payment.status === PaymentStatus.STAFF_COLLECTED);
      if (sub && ['CANCELLED', 'REJECTED', 'FAILED'].includes(sub.status) && !wasCollected) {
        throw createError(`Payment cannot be rejected because the membership is ${String(sub.status).toLowerCase()}.`, 409, 'payment_not_verifiable');
      }
    }
    // Older store builds did not send a rejection reason. Keep that wire
    // contract working, but make the compatibility path explicit in the
    // domain audit trail so it can be found and retired later.
    const legacyRejectReason = !rejectedReason || !String(rejectedReason).trim();
    const effectiveRejectedReason = legacyRejectReason
      ? 'No reason given (legacy app)'
      : String(rejectedReason).trim();
    const rejectionValues = {
      status: PaymentStatus.FAILED,
      verifiedAt: new Date(),
      verifiedBy: actorUserId,
      rejectedReason: effectiveRejectedReason,
      notes: notes || payment.notes,
    };
    let releasedFamily = null;
    let releasedFamilyMemberAdd = null;
    const familyLifecycle = payment.referenceEntityId && payment.paymentFor === 'MEMBERSHIP' ? require('./family-lifecycle.service') : null;
    const familyLink = familyLifecycle && await familyLifecycle.familyForSubscription(tenantDb.models, payment.referenceEntityId);
    const familyMemberLifecycle = familyLink?.family.status === 'ACTIVE' ? require('./family-members.service') : null;
    const pendingFamilyMemberAdd = familyMemberLifecycle ? await familyMemberLifecycle.pendingAddForPayment(tenantDb, payment.id) : null;
    if (payment.paymentFor === 'SERVICE') {
      const transitionedPayment = await tenantDb.sequelize.transaction(async (transaction) => {
        const lockedPayment = await Payment.findByPk(paymentId, { transaction, lock: transaction.LOCK.UPDATE });
        if (!lockedPayment || !rejectableStatuses.includes(lockedPayment.status)) throw createError('Payment is no longer awaiting a decision.', 409, 'payment_not_verifiable');
        const purchase = lockedPayment.referenceEntityId && tenantDb.models.ServicePurchase
          ? await tenantDb.models.ServicePurchase.findByPk(lockedPayment.referenceEntityId, { transaction, lock: transaction.LOCK.UPDATE }) : null;
        if (!purchase || purchase.paymentId !== lockedPayment.id) throw createError('Service purchase not found', 404, 'service_purchase_not_found');
        if (purchase.status !== 'PENDING') throw createError('Service purchase is no longer awaiting payment verification.', 409, 'service_purchase_not_pending');
        await lockedPayment.update(rejectionValues, { transaction });
        await Invoice.update({ status: InvoiceStatus.CANCELLED }, { where: { referenceEntityId: purchase.id, invoiceType: 'SERVICE', status: InvoiceStatus.ISSUED }, transaction });
        await purchase.update({ status: 'FAILED' }, { transaction });
        if (tenantDb.models.ServicePurchaseEvent) {
          await tenantDb.models.ServicePurchaseEvent.create({ purchaseId: purchase.id, eventType: 'PAYMENT_REFUSED', quantity: 0, reason: effectiveRejectedReason, actorUserId, beforeBalance: purchase.remainingSessions, afterBalance: purchase.remainingSessions }, { transaction });
        }
        rejectedServicePurchase = purchase;
        return lockedPayment;
      });
      const values = transitionedPayment?.get ? transitionedPayment.get({ plain: true }) : transitionedPayment;
      if (typeof payment.set === 'function') payment.set(values);
      else Object.assign(payment, values);
      serviceInvoiceHandled = true;
    } else if (pendingFamilyMemberAdd) {
      await tenantDb.sequelize.transaction(async (transaction) => {
        await payment.update(rejectionValues, { transaction });
        releasedFamilyMemberAdd = await familyMemberLifecycle.releaseAddPayment(tenantDb, payment, 'MEMBER_ADD_PAYMENT_REJECTED', transaction);
        if (!releasedFamilyMemberAdd) throw createError('Pending family member add was not found during rejection.', 409, 'family_member_add_missing');
      });
    } else if (familyLink && Number(familyLink.member.slotNumber) === 1 && familyLink.family.status === 'PENDING') {
      await tenantDb.sequelize.transaction(async (transaction) => {
        await payment.update(rejectionValues, { transaction });
        if (Invoice) await Invoice.update({ status: InvoiceStatus.CANCELLED }, { where: { referenceEntityId: payment.referenceEntityId, status: 'ISSUED' }, transaction });
        releasedFamily = await familyLifecycle.releasePendingGroup(tenantDb, payment.referenceEntityId, { transaction, actorUserId, reason: effectiveRejectedReason, action: 'FAMILY_PAYMENT_REJECTED' });
      });
    } else await payment.update(rejectionValues);
    if (payment.paymentFor === 'MEMBERSHIP' && payment.referenceEntityId) {
      await require('./referral.service').transitionForPayment(tenantDb, payment, { action: 'RELEASE', actorId: actorUserId });
    }
    await require('./audit.service').record(
      { tenantDb, userId: actorUserId, roleKey: actorRole, branchId: payment.branchId },
      {
        action: 'payments.reject',
        targetType: 'Payment',
        targetId: payment.id,
        after: { rejectedReason: effectiveRejectedReason, legacyReason: legacyRejectReason },
      }
    );
    if (!releasedFamily && !releasedFamilyMemberAdd && payment.referenceEntityId && Invoice && !serviceInvoiceHandled) {
      await Invoice.update(
        { status: InvoiceStatus.CANCELLED },
        { where: { referenceEntityId: payment.referenceEntityId, status: 'ISSUED' } }
      );
    }

    try {
      // Tenant users live in the platform DB; subscriptions and plans live in
      // this organization's tenant DB. Mixing the registries here made the
      // rejection business action succeed but then throw while notifying.
      const { Tenant, User } = require('../models/platform');
      const { MemberSubscription, MembershipPlan } = tenantDb.models;
      const notificationsService = require('./notifications.service');
      const tenant = await Tenant.findByPk(tenantDb.organizationId);

      const travelerUser = await User.findByPk(payment.userId);
      const memberName = travelerUser ? travelerUser.fullName : 'Member';

      let planName = payment.paymentFor === 'SERVICE' ? 'service' : 'Membership';
      if (payment.paymentFor === 'SERVICE' && rejectedServicePurchase) {
        const snapshot = rejectedServicePurchase.snapshot || {};
        planName = snapshot.serviceName || snapshot.service?.name || 'service';
      } else if (payment.referenceEntityId) {
        const subscription = await MemberSubscription.findByPk(payment.referenceEntityId);
        if (subscription) {
          const plan = await MembershipPlan.findByPk(subscription.membershipPlanId);
          if (plan) planName = plan.name;
        }
      }

      const isUpgrade = payment.notes && payment.notes.startsWith('Upgrade to ');

      // 1. Recipient: Traveler
      await notificationsService.createNotification({
        userId: payment.userId,
        role: 'traveler',
        type: 'payment_rejected',
        title: 'Payment Verification Failed',
        message: `Your payment for ${planName} was not verified. Please review and resubmit.`,
        deepLink: rejectedServicePurchase ? `/me/services/${rejectedServicePurchase.id}` : '/traveler/subscriptions',
        metadataJson: rejectedServicePurchase
          ? { purchaseId: rejectedServicePurchase.id, serviceId: rejectedServicePurchase.serviceId, branchId: rejectedServicePurchase.branchId, paymentId: payment.id }
          : { subscriptionId: payment.referenceEntityId },
      });

      // 2. Recipient: Host (keep current notification)
      if (tenant && tenant.ownerUserId) {
        await notificationsService.createNotification({
          userId: tenant.ownerUserId,
          role: 'host',
          type: 'payment_update',
          title: 'Payment Verification Rejected',
          message: `Payment of PKR ${payment.amount} was rejected. Reason: ${effectiveRejectedReason}`,
          deepLink: rejectedServicePurchase ? `/host/services/purchases/${rejectedServicePurchase.id}` : '/host/subscriptions',
          metadataJson: rejectedServicePurchase
            ? { purchaseId: rejectedServicePurchase.id, serviceId: rejectedServicePurchase.serviceId, branchId: rejectedServicePurchase.branchId }
            : { subscriptionId: payment.referenceEntityId },
        });
      }

      if (tenant && payment.branchId && tenantDb.models.RoleAssignment) {
        const { RoleAssignment, RoleAssignmentBranch } = tenantDb.models;
        const assignments = await RoleAssignment.findAll({
          where: { status: 'ACTIVE', roleKey: ['ORG_ADMIN', 'MANAGER', 'BR_ADMIN', 'ORGANIZATION_ADMIN', 'BRANCH_MANAGER'] },
          include: RoleAssignmentBranch ? [{ model: RoleAssignmentBranch, as: 'branchLinks', required: false }] : [],
        });
        const recipientIds = assignments
          .filter((assignment) => assignment.userId && (
            ['ORG', 'ORGANIZATION'].includes(assignment.scopeType)
            || (assignment.branchLinks || []).some((link) => link.branchId === payment.branchId)
          ))
          .map((assignment) => assignment.userId)
          .filter((id, index, all) => all.indexOf(id) === index && id !== tenant.ownerUserId);
        for (const userId of recipientIds) {
          await notificationsService.createNotification({
            userId,
            role: 'staff',
            type: 'payment_update',
            title: 'Payment Verification Rejected',
            message: `Payment of PKR ${payment.amount} was rejected. Reason: ${effectiveRejectedReason}`,
            deepLink: rejectedServicePurchase ? `/host/services/purchases/${rejectedServicePurchase.id}` : '/host/subscriptions',
            metadataJson: rejectedServicePurchase
              ? { purchaseId: rejectedServicePurchase.id, serviceId: rejectedServicePurchase.serviceId, branchId: rejectedServicePurchase.branchId }
              : { subscriptionId: payment.referenceEntityId },
          });
        }
      }

      // 3. Recipient: Staff (if this payment was recorded by staff)
      if (payment.paymentFor !== 'SERVICE' && payment.createdBy && tenant && payment.createdBy !== tenant.ownerUserId) {
        let actionText = 'add member';
        if (isUpgrade) actionText = 'upgrade';
        else if (payment.notes && payment.notes.toLowerCase().includes('renew')) actionText = 'renew';

        await notificationsService.createNotification({
          userId: payment.createdBy,
          role: 'staff',
          type: 'staff_action_rejected',
          title: 'Request Rejected',
          message: `Your request to ${actionText} for ${memberName} was rejected.`,
          deepLink: '/staff/dashboard',
          metadataJson: { subscriptionId: payment.referenceEntityId },
        });
      }
    } catch (notifErr) {
      console.warn('[Notification Error] Failed to create payment rejection notifications:', notifErr.message);
    }

  } else {
    throw createError('action must be "collect", "verify", or "reject"', 400);
  }

  return payment.reload();
};

// ── POST /payments/:id/proof — upload proof image ─────────────────────────────
const uploadPaymentProof = async (tenantDb, paymentId, file, organizationId = tenantDb.organizationId) => {
  const { Payment } = tenantDb.models;

  const payment = await Payment.findByPk(paymentId);
  if (!payment) throw createError('Payment not found', 404);
  if (payment.status !== PaymentStatus.PENDING) {
    throw createError('Proof can only be uploaded for pending payments', 400);
  }

  // P9c (A): the file is stored (private store) before the row points at it.
  await require('./payment-proof.service').storeProof({ organizationId, payment, file });
  return payment.reload();
};

// ── POST /payments/collection-action — batch staff collection ─────────────────
/**
 * Staff marks multiple PENDING payments as STAFF_COLLECTED in one action.
 * The tenant (GYM_HOST) still needs to give final approval for each payment.
 */
const collectionAction = async (tenantDb, paymentIds, staffUserId, requestedMethod = null, options = {}) => {
  const { Payment, Branch, LedgerDay } = tenantDb.models;
  const method = requestedMethod || PaymentMethod.CASH;
  const allowedMethods = Object.values(PaymentMethod).filter((value) => value !== PaymentMethod.TEST);
  if (!allowedMethods.includes(method)) {
    throw createError(`Invalid collection method: ${method}`, 422, 'validation_error');
  }

  const collectionTime = new Date();
  const transaction = await tenantDb.sequelize.transaction();

  try {
    const payments = await Payment.findAll({
      where: { id: paymentIds, status: PaymentStatus.PENDING },
      // Stable lock ordering reduces deadlocks when overlapping batches run concurrently.
      order: [['id', 'ASC']],
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (options.waiveJoiningFee === true) {
      require('./joining-fee-waiver.service').validateReason(options.reason);
      if (payments.length !== new Set(paymentIds).size) {
        throw createError('Every payment in a waiver batch must still be pending.', 409, 'payment_already_collected');
      }
      for (const payment of payments) {
        const family = payment.referenceEntityId
          ? await require('./family-lifecycle.service').familyForSubscription(tenantDb.models, payment.referenceEntityId, transaction) : null;
        const waiverService = require('./joining-fee-waiver.service');
        if (family) await waiverService.applyFamily(tenantDb, payment.id, staffUserId, options.reason, 'HOST', 'COLLECT', { transaction });
        else await waiverService.apply(tenantDb, payment.id, staffUserId, options.reason, 'HOST', 'COLLECT', { transaction });
      }
    }
    const branchIds = [...new Set(payments.map((p) => p.branchId).filter(Boolean))];
    const branches = Branch ? await Branch.findAll({ where: { id: branchIds }, transaction }) : [];
    const branchById = new Map(branches.map((branch) => [branch.id, branch]));
    const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
    for (const branch of branches) assertBranchNotBillingLocked(branch);

    if (options.startDate) {
      for (const payment of payments) {
        if (payment.paymentFor !== 'MEMBERSHIP' || !payment.referenceEntityId) continue;
        const sub = await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId, { transaction });
        if (!sub) throw createError('The membership for this payment was not found', 422, 'start_date_not_allowed');
        await require('./subscription.service').datesOnApproval(
          tenantDb.models, sub, transaction, options.startDate, options.reason
        );
      }
    }

    const renewals = [];
    for (const payment of payments) {
      const branch = branchById.get(payment.branchId);
      const businessDate = await require('./ledger.service').stampBusinessDate(
        tenantDb,
        payment.branchId,
        collectionTime,
        { transaction }
      );
      if (LedgerDay) {
        const day = await LedgerDay.findOne({ where: { branchId: payment.branchId, businessDate }, transaction });
        if (day?.status === 'CLOSED') {
          throw createError(`Ledger day ${businessDate} for this branch is closed. Cannot record a new collection into a closed day.`, 409, 'ledger_day_closed');
        }
      }
      await payment.update({
        status: PaymentStatus.STAFF_COLLECTED,
        method,
        staffCollectedBy: staffUserId,
        collectedBy: staffUserId,
        source: 'STAFF',
        collectedAt: collectionTime,
        businessDate,
        ...(options.startDate ? {
          periodStartDate: options.startDate,
          periodEndDate: await (async () => {
            const sub = payment.referenceEntityId
              ? await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId, { transaction }) : null;
            const plan = sub ? await tenantDb.models.MembershipPlan.findByPk(sub.membershipPlanId, { transaction }) : null;
            return sub && plan ? require('./subscription.service').paymentPeriodFor(tenantDb.models, sub, plan.id, transaction, options.startDate).then((period) => period.endDate) : null;
          })(),
        } : {}),
      }, { transaction, fromCollectionTransition: true });
      const subscriptionService = require('./subscription.service');
      const change = subscriptionService.parsePendingChange(payment);
      const sub = payment.referenceEntityId ? await tenantDb.models.MemberSubscription.findByPk(payment.referenceEntityId, { transaction }) : null;
      const ended = sub?.endDate && String(sub.endDate).slice(0, 10) < String(businessDate);
      if (change?.type === 'RENEW' || (ended && sub.status !== 'CANCELLED')) {
        renewals.push({ id: payment.id, subscriptionId: payment.referenceEntityId, planId: change?.planId || sub.membershipPlanId });
      }
      if (branch) payment.setDataValue('businessDate', businessDate);
    }
    await transaction.commit();
    if (renewals.length) {
      const subscriptionService = require('./subscription.service');
      for (const renewal of renewals) {
        await subscriptionService.applyRenewal(tenantDb.models, renewal.subscriptionId, renewal.planId);
        await Payment.update({ pendingChangeJson: null }, { where: { id: renewal.id } });
      }
    }
    return { collected: payments.length };
  } catch (err) {
    await transaction.rollback().catch(() => {});
    throw err;
  }
};

// ── POST /payments/:id/fail (webhook / gateway callback) ──────────────────────
const markPaymentFailed = async (tenantDb, paymentId, businessName) => {
  const { Payment } = tenantDb.models;

  const payment = await Payment.findByPk(paymentId);
  if (!payment) throw createError('Payment not found', 404);
  if (payment.status !== PaymentStatus.PENDING) {
    throw createError(`Payment is already ${payment.status.toLowerCase()}`, 409);
  }

  await payment.update({ status: PaymentStatus.FAILED });

  try {
    const user = await User.findByPk(payment.userId, { attributes: ['id', 'email', 'fullName'] });
    if (user) {
      const formattedGymName = businessName || 'your gym';
      const formattedAmount = payment.amount;
      const formattedCurrency = payment.currency || 'PKR';

      // 1. In-app notification, WebSocket broadcast, and FCM push notification
      await notificationsService.createNotification({
        userId: user.id,
        role: 'traveler',
        type: 'warning',
        title: 'Payment Failed',
        message: `Your payment of ${formattedCurrency} ${formattedAmount} for ${formattedGymName} could not be processed.`,
        priority: 'high',
        metadataJson: {
          event: 'payment_failed',
          paymentId: payment.id,
          amount: formattedAmount,
          currency: formattedCurrency,
          businessName: formattedGymName,
        },
      }).catch((notifErr) => {
        console.warn('[Notification Error] Failed to create PAYMENT_FAILED notification:', notifErr.message);
      });

      // 2. Direct email delivery via SMTP
      await emailService.sendPaymentFailedEmail(
        user.email,
        user.fullName,
        formattedGymName,
        formattedAmount,
        formattedCurrency
      ).catch((mailErr) => {
        console.warn('[Email Error] Failed to send PAYMENT_FAILED email:', mailErr.message);
      });
    }
  } catch (err) {
    console.warn('[Notification] Failed to dispatch PAYMENT_FAILED notification:', err.message);
  }

  return payment.reload();
};

// ── GET /invoices ──────────────────────────────────────────────────────────────
const listInvoices = async (
  tenantDb,
  requestingUserId,
  isHost,
  { userId, branchId, branchIds = null, status, from, to, page, limit, offset, genderScope = 'BOTH', genderScopes = {} }
) => {
  const { Invoice } = tenantDb.models;
  const where = {};

  if (!isHost) {
    where.userId = requestingUserId;
  } else if (userId) {
    where.userId = userId;
  }

  // Scopes a branch-level team member (a Branch Admin, say) to their own
  // branch's invoices. Previously unfiltered: "host/manager see all" meant a
  // Branch Admin — who is a manager only of one branch — saw the whole
  // organization's billing. The full-organization view stays available by
  // simply omitting branchId, which is what an ORG-scoped caller does.
  if (branchId) where.branchId = branchId;
  else if (isHost && Array.isArray(branchIds)) where.branchId = { [Op.in]: branchIds };

  if (status) where.status = status;

  if (from || to) {
    where.createdAt = {};
    if (from) where.createdAt[Op.gte] = new Date(`${from}T00:00:00.000Z`);
    if (to) where.createdAt[Op.lte] = new Date(`${to}T23:59:59.999Z`);
  }

  const query = await Invoice.findAndCountAll({
    where,
    order: [['createdAt', 'DESC']],
  });
  let rows = query.rows;
  let count = query.count;
  if (branchId && genderScope !== 'BOTH') {
    const visibleIds = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branchId, genderScope);
    rows = rows.filter((invoice) => visibleIds.has(invoice.userId));
    count = rows.length;
    rows = rows.slice(offset, offset + limit);
  } else if (isHost && Array.isArray(branchIds)) {
    const visibleByBranch = new Map();
    for (const branch of new Set(rows.map((row) => row.branchId))) {
      const scope = genderScopes[branch] || 'BOTH';
      if (scope !== 'BOTH') {
        visibleByBranch.set(branch, await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, branch, scope));
      }
    }
    const scopedRows = [];
    for (const row of rows) {
      const visibleIds = visibleByBranch.get(row.branchId);
      if (!visibleIds || visibleIds.has(row.userId)) scopedRows.push(row);
    }
    rows = scopedRows;
    count = rows.length;
    rows = rows.slice(offset, offset + limit);
  }

  const { enrichAuditDetails } = require('../utils/audit.utils');
  const enrichedInvoices = await enrichAuditDetails(tenantDb, rows);

  return { invoices: await attachInvoicePricingLines(tenantDb, enrichedInvoices), pagination: buildPagination(count, page, limit) };
};

const attachInvoicePricingLines = async (tenantDb, invoices) => {
  const list = (Array.isArray(invoices) ? invoices : [invoices]).filter(Boolean);
  if (!list.length) return Array.isArray(invoices) ? [] : null;
  const lines = tenantDb.models.InvoiceLine?.findAll
    ? await tenantDb.models.InvoiceLine.findAll({ where: { invoiceId: { [Op.in]: list.map((invoice) => invoice.id) } }, order: [['createdAt', 'ASC']] }).catch(() => [])
    : [];
  const byInvoice = new Map();
  for (const line of lines) {
    const values = byInvoice.get(line.invoiceId) || [];
    values.push(typeof line.toJSON === 'function' ? line.toJSON() : line);
    byInvoice.set(line.invoiceId, values);
  }
  const shaped = list.map((invoice) => {
    const value = typeof invoice.toJSON === 'function' ? invoice.toJSON() : { ...invoice };
    value.lines = byInvoice.get(invoice.id) || [];
    value.taxLine = value.lines.find((line) => line.type === 'TAX') || null;
    return value;
  });
  return Array.isArray(invoices) ? shaped : shaped[0];
};

// ── GET /invoices/:id ──────────────────────────────────────────────────────────
const getInvoice = async (tenantDb, invoiceId, requestingUserId, isHost, genderScope = 'BOTH') => {
  const { Invoice } = tenantDb.models;
  const where = { id: invoiceId };
  if (!isHost) where.userId = requestingUserId;

  const invoice = await Invoice.findOne({ where });
  if (!invoice) throw createError('Invoice not found', 404);
  if (invoice.branchId && genderScope !== 'BOTH') {
    const visibleIds = await require('./member-gender-scope.service').visibleMemberIdsForBranch(tenantDb, invoice.branchId, genderScope);
    if (!visibleIds.has(invoice.userId)) throw createError('Invoice not found', 404);
  }

  const { enrichAuditDetails } = require('../utils/audit.utils');
  const [enriched] = await enrichAuditDetails(tenantDb, [invoice]);
  // Legacy invoice totals remain intact; no tax is synthesized when no line exists.
  return attachInvoicePricingLines(tenantDb, enriched);
};

module.exports = {
  recordPayment, listPayments, getPayment, paymentCapabilities, withJoiningFeeWaiverContract, verifyPayment, verifyOrRejectPayment,
  uploadPaymentProof, collectionAction, markPaymentFailed,
  listInvoices, getInvoice,
  memberPaymentExpiresAt, isMemberPaymentExpiryEnabled, expireStalePendingPayments,
};
