const { createError } = require('../utils/response.utils');

const changeSessions = async (tenantDb, purchaseId, { quantity = 1, reason = null, actorUserId = null }, mode) => {
  if (!Number.isInteger(quantity) || quantity <= 0) {
    throw createError('quantity must be a positive integer', 422, 'invalid_session_quantity');
  }
  if (reason != null && (typeof reason !== 'string' || reason.trim().length > 500)) {
    throw createError('reason must be 500 characters or fewer', 422, 'invalid_session_reason');
  }
  const { ServicePurchase, ServicePurchaseEvent } = tenantDb.models;
  return tenantDb.sequelize.transaction(async (transaction) => {
    const purchase = await ServicePurchase.findByPk(purchaseId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!purchase) throw createError('Service purchase not found', 404, 'service_purchase_not_found');
    if (purchase.status !== 'ACTIVE') throw createError('Service purchase is not active', 409, 'service_purchase_not_active');
    if (purchase.remainingSessions == null) throw createError('This service does not use session balances', 409, 'sessions_not_applicable');

    const before = Number(purchase.remainingSessions);
    if (!Number.isInteger(before) || before < 0) throw createError('Service session balance is invalid', 409, 'invalid_session_balance');
    const events = await ServicePurchaseEvent.findAll({
      where: { purchaseId: purchase.id, eventType: ['SESSION_USED', 'SESSION_RESTORED'] },
      attributes: ['eventType', 'quantity'], transaction,
    });
    const used = events.reduce((sum, event) => sum + (event.eventType === 'SESSION_USED' ? Number(event.quantity) : -Number(event.quantity)), 0);
    let after;
    if (mode === 'USE') {
      if (quantity > before) throw createError('Not enough sessions remain', 409, 'insufficient_sessions');
      after = before - quantity;
    } else {
      if (quantity > used) throw createError('Cannot restore more sessions than were used', 409, 'restore_exceeds_used_sessions');
      after = before + quantity;
    }

    await purchase.update({ remainingSessions: after }, { transaction });
    await ServicePurchaseEvent.create({
      purchaseId: purchase.id,
      eventType: mode === 'USE' ? 'SESSION_USED' : 'SESSION_RESTORED',
      quantity,
      reason: reason?.trim() || null,
      actorUserId,
      beforeBalance: before,
      afterBalance: after,
    }, { transaction });
    const netUsed = used + (mode === 'USE' ? quantity : -quantity);
    return {
      purchaseId: purchase.id,
      status: purchase.status,
      remainingSessions: after,
      allowedActions: {
        use: {
          allowed: after > 0,
          reasonCode: after > 0 ? null : 'insufficient_sessions',
        },
        restore: {
          allowed: netUsed > 0,
          reasonCode: netUsed > 0 ? null : 'restore_exceeds_used_sessions',
        },
      },
    };
  });
};

module.exports = {
  useSessions: (tenantDb, purchaseId, input) => changeSessions(tenantDb, purchaseId, input, 'USE'),
  restoreSessions: (tenantDb, purchaseId, input) => changeSessions(tenantDb, purchaseId, input, 'RESTORE'),
};
