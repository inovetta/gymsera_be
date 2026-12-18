const serviceSessions = require('../../src/services/service-session.service');
const { isKnownPermission } = require('../../src/constants/permissions');

const build = ({ remainingSessions = 5, events = [] } = {}) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const purchase = {
    id: 'purchase-1', status: 'ACTIVE', remainingSessions,
    update: jest.fn(async function update(values) { Object.assign(this, values); }),
  };
  const ServicePurchaseEvent = {
    findAll: jest.fn().mockResolvedValue(events),
    create: jest.fn().mockImplementation(async (event) => event),
  };
  const tenantDb = {
    sequelize: { transaction: jest.fn((callback) => callback(transaction)) },
    models: {
      ServicePurchase: { findByPk: jest.fn().mockResolvedValue(purchase) },
      ServicePurchaseEvent,
    },
  };
  return { tenantDb, purchase, ServicePurchaseEvent, transaction };
};

describe('NEW-433 service session balances', () => {
  test('uses a registered branch permission key', () => {
    expect(isKnownPermission('services.sessions.manage')).toBe(true);
  });

  test('use decrements under a purchase lock and appends actor/reason/before/after audit', async () => {
    const state = build();

    await expect(serviceSessions.useSessions(state.tenantDb, 'purchase-1', {
      quantity: 2, reason: 'Attended session', actorUserId: 'staff-1',
    })).resolves.toEqual({
      purchaseId: 'purchase-1', status: 'ACTIVE', remainingSessions: 3,
      allowedActions: {
        use: { allowed: true, reasonCode: null },
        restore: { allowed: true, reasonCode: null },
      },
    });

    expect(state.tenantDb.models.ServicePurchase.findByPk).toHaveBeenCalledWith('purchase-1', {
      transaction: state.transaction, lock: 'UPDATE',
    });
    expect(state.ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'SESSION_USED', quantity: 2, actorUserId: 'staff-1', reason: 'Attended session',
      beforeBalance: 5, afterBalance: 3,
    }), { transaction: state.transaction });
  });

  test('rejects overdraw and refuses restoration beyond net prior uses', async () => {
    const state = build({ events: [
      { eventType: 'SESSION_USED', quantity: 3 },
      { eventType: 'SESSION_RESTORED', quantity: 1 },
    ] });

    await expect(serviceSessions.useSessions(state.tenantDb, 'purchase-1', { quantity: 6 })).rejects.toMatchObject({ code: 'insufficient_sessions' });
    await expect(serviceSessions.restoreSessions(state.tenantDb, 'purchase-1', { quantity: 3 })).rejects.toMatchObject({ code: 'restore_exceeds_used_sessions' });
    expect(state.purchase.update).not.toHaveBeenCalled();
    expect(state.ServicePurchaseEvent.create).not.toHaveBeenCalled();
  });

  test('restore credits the balance and appends an immutable restore event', async () => {
    const state = build({ remainingSessions: 2, events: [{ eventType: 'SESSION_USED', quantity: 2 }] });

    await expect(serviceSessions.restoreSessions(state.tenantDb, 'purchase-1', {
      quantity: 1, reason: 'Incorrectly consumed', actorUserId: 'manager-1',
    })).resolves.toEqual({
      purchaseId: 'purchase-1', status: 'ACTIVE', remainingSessions: 3,
      allowedActions: {
        use: { allowed: true, reasonCode: null },
        restore: { allowed: true, reasonCode: null },
      },
    });
    expect(state.ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'SESSION_RESTORED', beforeBalance: 2, afterBalance: 3,
    }), { transaction: state.transaction });
  });

  test('returns reason codes when no sessions can be used or restored', async () => {
    const exhausted = build({ remainingSessions: 1 });
    const useResult = await serviceSessions.useSessions(exhausted.tenantDb, 'purchase-1', { quantity: 1 });
    expect(useResult.allowedActions.use).toEqual({ allowed: false, reasonCode: 'insufficient_sessions' });

    const fullyRestored = build({ remainingSessions: 5, events: [{ eventType: 'SESSION_USED', quantity: 1 }] });
    const restoreResult = await serviceSessions.restoreSessions(fullyRestored.tenantDb, 'purchase-1', { quantity: 1 });
    expect(restoreResult.allowedActions.restore).toEqual({ allowed: false, reasonCode: 'restore_exceeds_used_sessions' });
  });
});
