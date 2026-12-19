const notifications = require('./notifications.service');

const pendingNoticeKey = (purchase) => `service-pending:${purchase.id}`;

const notifyPendingPurchase = async (tenantDb, purchase, { paymentId = null, notify = notifications.createNotification } = {}) => {
  const { ServicePurchaseEvent } = tenantDb.models;
  if (!purchase || !ServicePurchaseEvent) return { skipped: true };
  try {
    await ServicePurchaseEvent.create({
      purchaseId: purchase.id,
      eventType: 'PENDING_NOTICE_SENT',
      quantity: 0,
      reason: 'Pending service purchase notice claimed',
      actorUserId: null,
      beforeBalance: purchase.remainingSessions,
      afterBalance: purchase.remainingSessions,
      idempotencyKey: pendingNoticeKey(purchase),
    });
  } catch (err) {
    if (err.name === 'SequelizeUniqueConstraintError' || err.original?.code === 'ER_DUP_ENTRY') return { skipped: true, reason: 'already_notified' };
    throw err;
  }
  const snapshot = purchase.snapshot || {};
  const serviceName = snapshot.service?.name || snapshot.serviceName || 'service';
  await notify({
    userId: purchase.userId,
    role: 'traveler',
    type: 'service_purchase_pending',
    title: 'Service purchase awaiting payment',
    message: `Your purchase of ${serviceName} is awaiting payment.`,
    deepLink: `/me/services/${purchase.id}`,
    metadataJson: {
      event: 'service_purchase_pending', purchaseId: purchase.id, serviceId: purchase.serviceId,
      branchId: purchase.branchId, amount: purchase.amount, currency: purchase.currency,
      paymentId: paymentId || null, occurredAt: new Date().toISOString(),
    },
  });
  return { skipped: false };
};

const notifyServiceOptionChanged = async (tenantDb, { serviceId, optionId, branchId, changedFields, actorId, notify = notifications.createNotification } = {}) => {
  const { Tenant } = require('../models/platform');
  const tenant = await Tenant.findByPk(tenantDb.organizationId, { attributes: ['ownerUserId'] });
  if (!tenant?.ownerUserId) return { skipped: true, reason: 'no_tenant_owner' };
  await notify({
    userId: tenant.ownerUserId,
    role: 'host',
    type: 'service_option_changed',
    title: 'Service option changed',
    message: 'A service pricing option was changed.',
    deepLink: `/host/services/${serviceId}`,
    metadataJson: {
      event: 'service_option_changed', serviceId, optionId, branchId,
      changedFields: [...new Set(changedFields || [])].sort(), actorId: actorId || null,
      occurredAt: new Date().toISOString(),
    },
  });
  return { skipped: false };
};

module.exports = { pendingNoticeKey, notifyPendingPurchase, notifyServiceOptionChanged };
