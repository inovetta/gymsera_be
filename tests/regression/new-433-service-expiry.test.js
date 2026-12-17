const { runServiceExpiry } = require('../../src/jobs/service-expiry.job');
const { daysFromToday } = require('../harness/dates');

const transaction = { LOCK: { UPDATE: 'UPDATE' } };

describe('NEW-433 service expiry job', () => {
  test('expires overdue purchases and sends one warning within the branch-local window', async () => {
    const today = daysFromToday(0);
    const yesterday = daysFromToday(-1);
    const inTwoDays = daysFromToday(2);
    const now = new Date(`${today}T12:00:00.000Z`);
    const overduePurchase = {
      id: 'purchase-expired', userId: 'member-1', branchId: 'branch-1', serviceId: 'service-1',
      periodEnd: yesterday, remainingSessions: 2, status: 'ACTIVE',
      update: jest.fn(async function update(values) { Object.assign(this, values); }),
    };
    const warningPurchase = {
      id: 'purchase-warning', userId: 'member-2', branchId: 'branch-1', serviceId: 'service-1',
      periodEnd: inTwoDays, remainingSessions: 1, snapshot: { service: { name: 'Training' } },
    };
    const ServicePurchase = {
      findAll: jest.fn()
        .mockResolvedValueOnce([{ id: overduePurchase.id }])
        .mockResolvedValueOnce([warningPurchase]),
      findByPk: jest.fn().mockResolvedValue(overduePurchase),
    };
    const ServicePurchaseEvent = { create: jest.fn().mockResolvedValue({}) };
    const notify = jest.fn().mockResolvedValue({ id: 'notification-1' });
    const tenantDb = {
      models: { Branch: { findAll: jest.fn().mockResolvedValue([{ id: 'branch-1', timezone: 'UTC' }]) }, ServicePurchase, ServicePurchaseEvent },
      sequelize: { transaction: jest.fn((callback) => callback(transaction)) },
    };

    await expect(runServiceExpiry(tenantDb, { now, notify })).resolves.toEqual({ expired: 1, warned: 1 });
    expect(overduePurchase.status).toBe('EXPIRED');
    expect(ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({ purchaseId: overduePurchase.id, eventType: 'PURCHASE_EXPIRED' }), { transaction });
    expect(ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({ purchaseId: warningPurchase.id, eventType: 'EXPIRY_WARNING_SENT', idempotencyKey: expect.stringContaining(warningPurchase.id) }));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'member-2', type: 'service_expiring', deepLink: `/me/services/${warningPurchase.id}`,
      metadataJson: expect.objectContaining({
        event: 'service_expiring', purchaseId: warningPurchase.id, serviceName: 'Training',
        branchId: 'branch-1', expiresAt: inTwoDays, daysRemaining: 2,
      }),
    }));
  });

  test('a unique expiry-warning event prevents duplicate notifications on rerun', async () => {
    const today = daysFromToday(0);
    const inTwoDays = daysFromToday(2);
    const warningPurchase = { id: 'purchase-warning', userId: 'member-2', branchId: 'branch-1', serviceId: 'service-1', periodEnd: inTwoDays, remainingSessions: 1 };
    const duplicate = Object.assign(new Error('duplicate'), { name: 'SequelizeUniqueConstraintError' });
    const tenantDb = {
      models: {
        Branch: { findAll: jest.fn().mockResolvedValue([{ id: 'branch-1', timezone: 'UTC' }]) },
        ServicePurchase: {
          findAll: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([warningPurchase]),
        },
        ServicePurchaseEvent: { create: jest.fn().mockRejectedValue(duplicate) },
      },
      sequelize: { transaction: jest.fn() },
    };
    const notify = jest.fn();
    await expect(runServiceExpiry(tenantDb, { now: new Date(`${today}T12:00:00.000Z`), notify })).resolves.toEqual({ expired: 0, warned: 0 });
    expect(notify).not.toHaveBeenCalled();
  });
});
