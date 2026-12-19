jest.mock('../../src/models/platform', () => ({
  Tenant: { findByPk: jest.fn().mockResolvedValue({ id: 'tenant-1', ownerUserId: 'owner-1' }) },
  User: {
    findByPk: jest.fn(async (id) => ({ id, fullName: id === 'member-1' ? 'Member' : 'Host' })),
    findAll: jest.fn().mockResolvedValue([]),
  },
  UserGymMembership: { update: jest.fn() },
}));
jest.mock('../../src/services/notifications.service', () => ({ createNotification: jest.fn().mockResolvedValue({ id: 'notification-1' }) }));
jest.mock('../../src/services/audit.service', () => ({ record: jest.fn().mockResolvedValue(null) }));

const paymentService = require('../../src/services/payment.service');
const notifications = require('../../src/services/notifications.service');

const transaction = { LOCK: { UPDATE: 'UPDATE' } };

const serviceRows = () => {
  const payment = {
    id: 'payment-1',
    paymentFor: 'SERVICE',
    referenceEntityId: 'purchase-1',
    userId: 'member-1',
    branchId: 'branch-1',
    amount: '125.00',
    currency: 'PKR',
    method: 'CARD',
    status: 'STAFF_COLLECTED',
    businessDate: '2026-12-17',
    collectedAt: new Date('2026-12-17T08:00:00Z'),
    collectedBy: 'staff-1',
    update: jest.fn(async function update(values) { Object.assign(this, values); return this; }),
    reload: jest.fn(async function reload() { return this; }),
  };
  const purchase = {
    id: 'purchase-1',
    userId: 'member-1',
    branchId: 'branch-1',
    serviceId: 'service-1',
    optionId: 'option-1',
    paymentId: payment.id,
    status: 'PENDING',
    snapshot: { serviceName: 'Personal Training' },
    update: jest.fn(async function update(values) { Object.assign(this, values); return this; }),
  };
  return { payment, purchase };
};

const buildTenant = ({ payment, purchase }) => ({
  organizationId: 'tenant-1',
  sequelize: { transaction: jest.fn((callback) => callback(transaction)) },
  models: {
    Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
    ServicePurchase: { findByPk: jest.fn().mockResolvedValue(purchase) },
    Invoice: { update: jest.fn().mockResolvedValue([1]) },
    ServicePurchaseEvent: { create: jest.fn().mockResolvedValue({}) },
    Branch: { findByPk: jest.fn().mockResolvedValue({ id: 'branch-1', branchName: 'Central', status: 'ACTIVE' }) },
    LedgerDay: { findOne: jest.fn().mockResolvedValue(null) },
    RoleAssignment: { findAll: jest.fn().mockResolvedValue([]) },
  },
});

describe('NEW-433 SERVICE payment verification', () => {
  beforeEach(() => jest.clearAllMocks());

  test('verification atomically completes payment, pays service invoice and activates the purchase', async () => {
    const rows = serviceRows();
    const tenantDb = buildTenant(rows);

    await expect(paymentService.verifyPayment(tenantDb, rows.payment.id, 'owner-1', null)).resolves.toMatchObject({ status: 'COMPLETED' });

    expect(tenantDb.sequelize.transaction).toHaveBeenCalledTimes(1);
    expect(rows.payment.status).toBe('COMPLETED');
    expect(rows.purchase.status).toBe('ACTIVE');
    expect(tenantDb.models.ServicePurchaseEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ purchaseId: rows.purchase.id, eventType: 'PURCHASE_ACTIVATED', reason: 'Payment verified' }),
      expect.objectContaining({ transaction })
    );
    expect(tenantDb.models.Invoice.update).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'PAID', totalAmount: '125.00' }),
      expect.objectContaining({
        where: { referenceEntityId: rows.purchase.id, invoiceType: 'SERVICE', status: 'ISSUED' },
        transaction,
      })
    );
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      type: 'service_purchase_activated',
      deepLink: `/me/services/${rows.purchase.id}`,
    }));
  });

  test('rejection fails the purchase and cancels its invoice without activating the service', async () => {
    const rows = serviceRows();
    const tenantDb = buildTenant(rows);

    await expect(paymentService.verifyOrRejectPayment(tenantDb, rows.payment.id, 'owner-1', 'GYM_HOST', {
      action: 'reject', rejectedReason: 'Payment proof does not match',
    })).resolves.toMatchObject({ status: 'FAILED' });

    expect(rows.payment.status).toBe('FAILED');
    expect(rows.purchase.status).toBe('FAILED');
    expect(tenantDb.models.ServicePurchaseEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({ purchaseId: rows.purchase.id, eventType: 'PAYMENT_REFUSED', reason: 'Payment proof does not match' }),
      expect.objectContaining({ transaction })
    );
    expect(tenantDb.models.Invoice.update).toHaveBeenCalledWith(
      { status: 'CANCELLED' },
      expect.objectContaining({
        where: { referenceEntityId: rows.purchase.id, invoiceType: 'SERVICE', status: 'ISSUED' },
        transaction,
      })
    );
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      type: 'payment_rejected',
      deepLink: `/me/services/${rows.purchase.id}`,
    }));
  });
});
