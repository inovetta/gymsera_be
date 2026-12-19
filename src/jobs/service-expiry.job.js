const { Op } = require('sequelize');
const { computeBusinessDate } = require('../services/ledger.service');
const notifications = require('../services/notifications.service');
const { EXPIRING_SOON_DAYS } = require('../utils/membership-status.utils');

const notificationKey = (purchase) => `service-expiring:${purchase.id}:${String(purchase.periodEnd).slice(0, 10)}`;

const runServiceExpiry = async (tenantDb, { now = new Date(), warningDays = EXPIRING_SOON_DAYS, notify = notifications.createNotification } = {}) => {
  const { Branch, ServicePurchase, ServicePurchaseEvent } = tenantDb.models;
  if (!Branch || !ServicePurchase || !ServicePurchaseEvent) return { expired: 0, warned: 0 };
  const branches = await Branch.findAll({ attributes: ['id', 'timezone'] });
  let expired = 0;
  let warned = 0;

  for (const branch of branches) {
    const today = computeBusinessDate(now, branch.timezone || 'Asia/Karachi');
    const warningDate = computeBusinessDate(new Date(now.getTime() + warningDays * 86400000), branch.timezone || 'Asia/Karachi');
    const overdue = await ServicePurchase.findAll({
      where: { branchId: branch.id, status: 'ACTIVE', periodEnd: { [Op.lt]: today } },
      attributes: ['id'],
    });

    for (const candidate of overdue) {
      const didExpire = await tenantDb.sequelize.transaction(async (transaction) => {
        const purchase = await ServicePurchase.findByPk(candidate.id, { transaction, lock: transaction.LOCK.UPDATE });
        if (!purchase || purchase.status !== 'ACTIVE' || !purchase.periodEnd || String(purchase.periodEnd).slice(0, 10) >= today) return false;
        await purchase.update({ status: 'EXPIRED' }, { transaction });
        await ServicePurchaseEvent.create({
          purchaseId: purchase.id, eventType: 'PURCHASE_EXPIRED', quantity: 0,
          reason: `Service period ended on ${String(purchase.periodEnd).slice(0, 10)}`,
          actorUserId: null, beforeBalance: purchase.remainingSessions, afterBalance: purchase.remainingSessions,
          idempotencyKey: `service-expired:${purchase.id}:${String(purchase.periodEnd).slice(0, 10)}`,
        }, { transaction });
        return true;
      });
      if (didExpire) expired += 1;
    }

    const expiring = await ServicePurchase.findAll({
      where: { branchId: branch.id, status: 'ACTIVE', periodEnd: { [Op.between]: [today, warningDate] } },
    });
    for (const purchase of expiring) {
      const endDate = String(purchase.periodEnd).slice(0, 10);
      try {
        await ServicePurchaseEvent.create({
          purchaseId: purchase.id, eventType: 'EXPIRY_WARNING_SENT', quantity: 0,
          reason: `Service expires on ${endDate}`, actorUserId: null,
          beforeBalance: purchase.remainingSessions, afterBalance: purchase.remainingSessions,
          idempotencyKey: notificationKey(purchase),
        });
      } catch (err) {
        if (err.name === 'SequelizeUniqueConstraintError' || err.original?.code === 'ER_DUP_ENTRY') continue;
        throw err;
      }
      const snapshot = purchase.snapshot || {};
      const serviceName = snapshot.service?.name || snapshot.serviceName || 'service';
      const daysRemaining = Math.max(0, Math.ceil((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000));
      await notify({
        userId: purchase.userId,
        role: 'traveler',
        type: 'service_expiring',
        title: 'Service expiring soon',
        message: `Your ${serviceName} service purchase expires on ${endDate}.`,
        deepLink: `/me/services/${purchase.id}`,
        metadataJson: {
          event: 'service_expiring', purchaseId: purchase.id, serviceId: purchase.serviceId, serviceName,
          branchId: purchase.branchId, expiresAt: endDate, daysRemaining, occurredAt: now.toISOString(),
        },
      });
      warned += 1;
    }
  }
  return { expired, warned };
};

module.exports = { notificationKey, runServiceExpiry };
