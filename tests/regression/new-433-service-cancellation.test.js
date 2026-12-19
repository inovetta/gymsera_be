const serviceCatalog = require('../../src/services/service-catalog.service');
const { isKnownPermission } = require('../../src/constants/permissions');
const { daysFromToday } = require('../harness/dates');

const build = ({ status = 'ACTIVE', remainingSessions = 3 } = {}) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const purchase = {
    id: 'purchase-1', userId: 'member-1', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1',
    trainerId: null, status, amount: '100.00', currency: 'PKR', periodStart: daysFromToday(-2), periodEnd: daysFromToday(-1),
    remainingSessions,
    update: jest.fn(async function update(values) { Object.assign(this, values); }),
  };
  const ServicePurchaseEvent = { create: jest.fn(async (event) => event) };
  const tenantDb = {
    sequelize: { transaction: jest.fn((callback) => callback(transaction)) },
    models: {
      ServicePurchase: { findByPk: jest.fn().mockResolvedValue(purchase) },
      ServicePurchaseEvent,
      Payment: { findOne: jest.fn().mockResolvedValue(null) },
      Trainer: { findAll: jest.fn().mockResolvedValue([]) },
    },
  };
  return { tenantDb, purchase, ServicePurchaseEvent, transaction };
};

describe('NEW-433 service cancellation', () => {
  test('uses the registered direct permission', () => {
    expect(isKnownPermission('services.cancel')).toBe(true);
  });

  test('cancels an active entitlement under lock and appends an actor and reason event', async () => {
    const state = build();
    await expect(serviceCatalog.cancelPurchase(state.tenantDb, 'purchase-1', 'staff-1', 'Member requested cancellation'))
      .resolves.toMatchObject({ purchase: { id: 'purchase-1', status: 'CANCELLED' }, reason: 'Member requested cancellation' });
    expect(state.tenantDb.models.ServicePurchase.findByPk).toHaveBeenCalledWith('purchase-1', {
      transaction: state.transaction, lock: 'UPDATE',
    });
    expect(state.purchase.update).toHaveBeenCalledWith({ status: 'CANCELLED' }, { transaction: state.transaction });
    expect(state.ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      eventType: 'PURCHASE_CANCELLED', actorUserId: 'staff-1', reason: 'Member requested cancellation',
      beforeBalance: 3, afterBalance: 0,
    }), { transaction: state.transaction });
  });

  test('does not cancel terminal purchases or accept a missing reason', async () => {
    const terminal = build({ status: 'EXPIRED' });
    await expect(serviceCatalog.cancelPurchase(terminal.tenantDb, 'purchase-1', 'staff-1', 'No longer needed'))
      .rejects.toMatchObject({ code: 'service_purchase_not_cancellable', statusCode: 409 });
    expect(terminal.purchase.update).not.toHaveBeenCalled();
    expect(terminal.ServicePurchaseEvent.create).not.toHaveBeenCalled();

    const active = build();
    await expect(serviceCatalog.cancelPurchase(active.tenantDb, 'purchase-1', 'staff-1', ' '))
      .rejects.toMatchObject({ code: 'validation_failed', statusCode: 422 });
    expect(active.purchase.update).not.toHaveBeenCalled();
  });

  test('requires unresolved collected payments to follow the payment decision path first', async () => {
    const state = build({ status: 'PENDING' });
    state.tenantDb.models.Payment.findOne.mockResolvedValue({ status: 'STAFF_COLLECTED' });
    await expect(serviceCatalog.cancelPurchase(state.tenantDb, 'purchase-1', 'staff-1', 'Sale withdrawn'))
      .rejects.toMatchObject({ code: 'service_payment_decision_required', statusCode: 409 });
    expect(state.purchase.update).not.toHaveBeenCalled();
    expect(state.ServicePurchaseEvent.create).not.toHaveBeenCalled();
  });
});
