jest.mock('../../src/models/platform', () => ({ User: { findAll: jest.fn() } }));

const serviceCatalog = require('../../src/services/service-catalog.service');
const { User } = require('../../src/models/platform');

describe('NEW-433 trainer name and staff purchase reads', () => {
  beforeEach(() => jest.clearAllMocks());

  test('trainer names expose first name and last initial only', async () => {
    const models = {
      Trainer: { findAll: jest.fn().mockResolvedValue([{ id: 'trainer-1', userId: 'user-1' }]) },
    };
    User.findAll.mockResolvedValue([{ id: 'user-1', fullName: 'Alice Marie Khan' }]);

    await expect(serviceCatalog.trainerNamesFor(models, ['trainer-1'])).resolves.toEqual(new Map([['trainer-1', 'Alice K.']]));
    expect(User.findAll.mock.calls[0][0].attributes).toEqual(['id', 'fullName']);
  });

  test('purchase queue filters the selected branch and visible members before pagination and adds latest payment status', async () => {
    const purchase = {
      id: 'purchase-1', userId: 'member-in', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1', trainerId: 'trainer-1',
      status: 'PENDING', amount: '20.00', currency: 'PKR', remainingSessions: 3, snapshot: { service: { name: 'Training' }, option: { label: 'Three sessions' } },
      paymentId: 'payment-1', invoiceId: 'invoice-1', quoteId: 'quote-1',
      toJSON: () => ({ id: 'purchase-1', userId: 'member-in', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1', trainerId: 'trainer-1', status: 'PENDING', amount: '20.00', currency: 'PKR', remainingSessions: 3, paymentId: 'payment-1', invoiceId: 'invoice-1', quoteId: 'quote-1' }),
    };
    const models = {
      ServicePurchase: { findAndCountAll: jest.fn().mockResolvedValue({ count: 1, rows: [purchase] }) },
      Payment: { findAll: jest.fn().mockResolvedValue([{ id: 'payment-1', referenceEntityId: 'purchase-1', status: 'PENDING', amount: '20.00', method: 'CASH' }]) },
      Invoice: { findAll: jest.fn().mockResolvedValue([{ id: 'invoice-1', referenceEntityId: 'purchase-1', invoiceNo: 'INV-1', status: 'ISSUED' }]) },
      InvoiceLine: { findAll: jest.fn().mockResolvedValue([{ id: 'line-1', invoiceId: 'invoice-1', type: 'SERVICE', description: 'Training', quantity: '1', unitAmount: '20.00', amount: '20.00', currency: 'PKR' }]) },
      Trainer: { findAll: jest.fn().mockResolvedValue([{ id: 'trainer-1', userId: 'user-1' }]) },
    };
    User.findAll.mockResolvedValue([{ id: 'user-1', fullName: 'Alice Khan' }, { id: 'member-in', fullName: 'Morgan Member' }]);

    const result = await serviceCatalog.listStaffPurchases(models, {
      branchId: 'branch-1', visibleUserIds: new Set(['member-in', 'member-unset']), page: 1, limit: 20,
    });

    expect(models.ServicePurchase.findAndCountAll.mock.calls[0][0].where).toMatchObject({ branchId: 'branch-1', userId: { [require('sequelize').Op.in]: ['member-in', 'member-unset'] } });
    expect(result.purchases[0]).toMatchObject({
      id: 'purchase-1', quoteId: 'quote-1', paymentId: 'payment-1', memberId: 'member-in', memberName: 'Morgan Member',
      serviceName: 'Training', optionName: 'Three sessions', trainerId: 'trainer-1', trainerName: 'Alice K.', paymentStatus: 'PENDING',
      payment: { id: 'payment-1', status: 'PENDING', amount: '20.00', method: 'CASH' },
      invoice: { id: 'invoice-1', invoiceNo: 'INV-1', status: 'ISSUED', lines: [{ id: 'line-1', type: 'SERVICE', currency: 'PKR' }] },
    });
  });

  test('purchase detail includes payment, invoice lines, member identity, and session event history', async () => {
    const models = {
      Payment: { findByPk: jest.fn().mockResolvedValue({ id: 'payment-1', status: 'PENDING', amount: '20.00', currency: 'PKR', method: 'CASH' }) },
      Invoice: { findByPk: jest.fn().mockResolvedValue({ id: 'invoice-1', invoiceNo: 'INV-1', invoiceType: 'SERVICE', status: 'ISSUED', subtotal: '20.00', totalAmount: '20.00', currency: 'PKR' }) },
      InvoiceLine: { findAll: jest.fn().mockResolvedValue([{ id: 'line-1', type: 'SERVICE', description: 'Training', quantity: '1', unitAmount: '20.00', amount: '20.00', currency: 'PKR' }]) },
      ServicePurchaseEvent: { findAll: jest.fn().mockResolvedValue([{ id: 'event-1', eventType: 'SESSION_USED', quantity: 1, actorUserId: 'staff-1', beforeBalance: 3, afterBalance: 2, createdAt: new Date() }]) },
    };
    User.findAll.mockResolvedValue([{ id: 'member-1', fullName: 'Morgan Member' }]);
    const result = await serviceCatalog.getStaffPurchase(models, {
      id: 'purchase-1', userId: 'member-1', branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1',
      quoteId: 'quote-1', paymentId: 'payment-1', invoiceId: 'invoice-1', status: 'ACTIVE', amount: '20.00', currency: 'PKR',
      snapshot: { service: { name: 'Training' }, option: { label: 'Three sessions' } },
    });
    expect(result.purchase).toMatchObject({ memberId: 'member-1', memberName: 'Morgan Member', quoteId: 'quote-1', paymentId: 'payment-1' });
    expect(result.payment).toMatchObject({ id: 'payment-1', status: 'PENDING', method: 'CASH' });
    expect(result.invoice.lines).toMatchObject([{ id: 'line-1', type: 'SERVICE', currency: 'PKR' }]);
    expect(result.sessionEvents).toMatchObject([{ id: 'event-1', eventType: 'SESSION_USED', beforeBalance: 3, afterBalance: 2 }]);
  });

  test('an out-of-scope member filter returns an empty page without querying purchases', async () => {
    const models = { ServicePurchase: { findAndCountAll: jest.fn() } };
    await expect(serviceCatalog.listStaffPurchases(models, {
      branchId: 'branch-1', memberId: 'member-out', visibleUserIds: new Set(['member-in']),
    })).resolves.toEqual({ purchases: [], pagination: { page: 1, limit: 20, total: 0 } });
    expect(models.ServicePurchase.findAndCountAll).not.toHaveBeenCalled();
  });
});
