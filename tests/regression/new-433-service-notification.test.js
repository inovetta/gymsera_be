const { notifyPendingPurchase, pendingNoticeKey } = require('../../src/services/service-notification.service');
const { Tenant } = require('../../src/models/platform');

describe('NEW-433 pending service purchase notification', () => {
  const purchase = {
    id: 'purchase-1', userId: 'member-1', branchId: 'branch-1', serviceId: 'service-1',
    amount: '125.00', currency: 'PKR', remainingSessions: 4, snapshot: { service: { name: 'Training' } },
  };

  test('claims an idempotent event before notifying the member with the exact deep link and fields', async () => {
    const ServicePurchaseEvent = { create: jest.fn().mockResolvedValue({}) };
    const notify = jest.fn().mockResolvedValue({});
    const tenantDb = { models: { ServicePurchaseEvent } };
    await expect(notifyPendingPurchase(tenantDb, purchase, { paymentId: 'payment-1', notify })).resolves.toEqual({ skipped: false });
    expect(ServicePurchaseEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      purchaseId: purchase.id, eventType: 'PENDING_NOTICE_SENT', idempotencyKey: 'service-pending:purchase-1',
    }));
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: purchase.userId, type: 'service_purchase_pending', deepLink: '/me/services/purchase-1',
      metadataJson: expect.objectContaining({
        event: 'service_purchase_pending', purchaseId: purchase.id, serviceId: purchase.serviceId,
        branchId: purchase.branchId, amount: purchase.amount, currency: purchase.currency, paymentId: 'payment-1',
      }),
    }));
    expect(pendingNoticeKey(purchase)).toBe('service-pending:purchase-1');
  });

  test('does not duplicate a notification after the purchase notice key was claimed', async () => {
    const duplicate = new Error('duplicate key');
    duplicate.name = 'SequelizeUniqueConstraintError';
    const notify = jest.fn();
    await expect(notifyPendingPurchase({ models: { ServicePurchaseEvent: { create: jest.fn().mockRejectedValue(duplicate) } } }, purchase, { notify }))
      .resolves.toEqual({ skipped: true, reason: 'already_notified' });
    expect(notify).not.toHaveBeenCalled();
  });

  test('notifies the host owner about option changes using the narrow host service detail link', async () => {
    Tenant.findByPk = jest.fn().mockResolvedValue({ ownerUserId: 'owner-1' });
    const notify = jest.fn().mockResolvedValue({});
    const tenantDb = { organizationId: 'org-1' };
    const { notifyServiceOptionChanged } = require('../../src/services/service-notification.service');
    await expect(notifyServiceOptionChanged(tenantDb, {
      serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1',
      changedFields: ['status', 'price', 'status'], actorId: 'staff-1', notify,
    })).resolves.toEqual({ skipped: false });
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'owner-1', type: 'service_option_changed', deepLink: '/host/services/service-1',
      metadataJson: expect.objectContaining({
        event: 'service_option_changed', serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1',
        changedFields: ['price', 'status'], actorId: 'staff-1',
      }),
    }));
  });
});
