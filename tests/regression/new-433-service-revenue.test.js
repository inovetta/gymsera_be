const reportsService = require('../../src/services/reports.service');

describe('NEW-433 service revenue report', () => {
  test('groups completed SERVICE money, subtracts branch-day reversals, and separates unverified/unclassified rows', async () => {
    const paymentRows = [
      { id: 'payment-1', referenceEntityId: 'purchase-1', branchId: 'branch-1', amount: '100.00', currency: 'PKR', status: 'COMPLETED', businessDate: '2027-01-02' },
      { id: 'payment-2', referenceEntityId: 'purchase-2', branchId: 'branch-1', amount: '50.00', currency: 'PKR', status: 'REFUNDED', businessDate: '2027-01-04' },
      { id: 'payment-3', referenceEntityId: 'purchase-3', branchId: 'branch-1', amount: '20.00', currency: 'PKR', status: 'STAFF_COLLECTED', businessDate: '2027-01-03' },
      { id: 'payment-4', referenceEntityId: 'missing-purchase', branchId: 'branch-1', amount: '15.00', currency: 'PKR', status: 'COMPLETED', businessDate: '2027-01-02' },
    ];
    const tenantDb = { models: {
      Branch: { findByPk: jest.fn().mockResolvedValue({ id: 'branch-1', currency: 'PKR' }) },
      Payment: { findAll: jest.fn(async ({ where }) => (where.id ? [{ id: 'payment-2', referenceEntityId: 'purchase-2' }] : paymentRows)) },
      ServicePurchase: { findAll: jest.fn().mockResolvedValue([
        { id: 'purchase-1', serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1', snapshot: { service: { name: 'Training' }, option: { label: 'Five sessions' } } },
        { id: 'purchase-2', serviceId: 'service-2', optionId: 'option-2', branchId: 'branch-1', snapshot: { service: { name: 'Locker' }, option: { label: 'Monthly' } } },
      ]) },
      LedgerAdjustment: { findAll: jest.fn().mockResolvedValue([{ relatedPaymentId: 'payment-2', amount: '20.00' }]) },
      LedgerDay: {},
    } };

    await expect(reportsService.serviceRevenueReport(tenantDb, {
      branchId: 'branch-1', from: '2027-01-01', to: '2027-01-05', groupBy: 'service',
    })).resolves.toMatchObject({
      from: '2027-01-01', to: '2027-01-05', branchId: 'branch-1', currency: 'PKR',
      totals: { revenue: 145, paymentCount: 3, purchaseCount: 2 },
      rows: [
        { serviceId: 'service-1', serviceName: 'Training', revenue: 100, paymentCount: 1, purchaseCount: 1 },
        { serviceId: 'service-2', serviceName: 'Locker', revenue: 30, paymentCount: 1, purchaseCount: 1 },
      ],
      unclassified: { revenue: 15, paymentCount: 1 },
      unverified: { paymentCount: 1, amount: 20 },
    });
    expect(tenantDb.models.Payment.findAll.mock.calls[0][0].where).toMatchObject({ paymentFor: 'SERVICE', branchId: 'branch-1' });
    expect(tenantDb.models.LedgerAdjustment.findAll.mock.calls[0][0].include[0].where).toMatchObject({ branchId: 'branch-1' });
  });

  test('rejects an invalid date range or grouping key', async () => {
    await expect(reportsService.serviceRevenueReport({ models: {} }, { branchId: 'branch-1', from: '2027-02-30', to: '2027-03-01' }))
      .rejects.toMatchObject({ code: 'validation_failed' });
    await expect(reportsService.serviceRevenueReport({ models: {} }, { branchId: 'branch-1', from: '2027-01-01', to: '2027-01-02', groupBy: 'member' }))
      .rejects.toMatchObject({ code: 'validation_failed' });
  });
});
