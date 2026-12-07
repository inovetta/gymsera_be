const crypto = require('crypto');
const { PaymentStatus } = require('../constants/payment-status');

/** Internal provider seam only. No webhook or provider SDK belongs here. */
const recordProviderConfirmation = async (tenantDb, {
  provider, providerReference, eventId, status, amount, method = 'ONLINE', currency = 'PKR',
  paymentId = null, userId = null, branchId = null, referenceEntityId = null, payload = null,
}) => {
  if (!provider || !providerReference || !eventId) throw new Error('provider, providerReference and eventId are required');
  const { Payment, PaymentProviderEvent } = tenantDb.models;
  const existingEvent = await PaymentProviderEvent.findOne({ where: { provider, providerEventId: eventId } });
  if (existingEvent) return existingEvent.paymentId ? Payment.findByPk(existingEvent.paymentId) : existingEvent;
  const existingPayment = await Payment.findOne({ where: { provider, providerReference } });
  if (existingPayment) {
    if (existingEvent && !existingEvent.paymentId) await existingEvent.update({ paymentId: existingPayment.id, outcome: 'REPLAY' });
    return existingPayment;
  }

  const normalized = String(status || '').toLowerCase();
  let payment = null;
  if (normalized === 'succeeded') {
    payment = paymentId ? await Payment.findByPk(paymentId) : null;
    if (!payment) {
      if (!userId || !branchId || amount == null) throw new Error('succeeded provider confirmation needs paymentId or userId, branchId and amount');
      const subscription = referenceEntityId
        ? await tenantDb.models.MemberSubscription.findByPk(referenceEntityId, { attributes: ['startDate', 'endDate'] })
        : null;
      payment = await Payment.create({ userId, branchId, referenceEntityId, paymentFor: 'MEMBERSHIP', method, currency, amount, status: PaymentStatus.COMPLETED, source: 'PROVIDER', provider, providerReference, providerStatus: status, paidAt: new Date(), verifiedAt: new Date(), periodStartDate: subscription?.startDate || null, periodEndDate: subscription?.endDate || null });
    } else {
      await payment.update({ status: PaymentStatus.COMPLETED, source: 'PROVIDER', provider, providerReference, providerStatus: status, paidAt: payment.paidAt || new Date(), verifiedAt: payment.verifiedAt || new Date() });
    }
  }
  const event = await PaymentProviderEvent.create({ provider, providerEventId: eventId, paymentId: payment?.id || null, status, payloadHash: payload ? crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') : null, outcome: payment ? 'VERIFIED' : 'IGNORED' });
  return payment || event;
};

module.exports = { recordProviderConfirmation };
