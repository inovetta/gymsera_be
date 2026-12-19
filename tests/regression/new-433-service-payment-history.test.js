jest.mock('../../src/models/platform', () => ({
  User: {},
  UserGymMembership: { findAll: jest.fn() },
  Tenant: { findOne: jest.fn() },
  SavedGym: {},
  GymListing: {},
  City: {},
  Area: {},
}));
jest.mock('../../src/database/TenantDbManager', () => ({ getConnection: jest.fn() }));

const { UserGymMembership, Tenant } = require('../../src/models/platform');
const TenantDbManager = require('../../src/database/TenantDbManager');
const meService = require('../../src/services/me.service');
const { daysFromToday } = require('../harness/dates');

const modelRow = (values) => ({ ...values, toJSON() { return { ...values }; } });

describe('NEW-433 SERVICE member payment history', () => {
  let payment;
  let membershipPayment;
  let models;

  beforeEach(() => {
    jest.clearAllMocks();
    payment = modelRow({
      id: 'payment-service', userId: 'member-1', paymentFor: 'SERVICE', referenceEntityId: 'purchase-1',
      amount: '125.00', status: 'COMPLETED', createdAt: new Date('2026-12-17T08:00:00Z'),
    });
    membershipPayment = modelRow({
      id: 'payment-membership', userId: 'member-1', paymentFor: 'MEMBERSHIP', referenceEntityId: 'subscription-1',
      amount: '300.00', status: 'COMPLETED', createdAt: new Date('2026-12-16T08:00:00Z'),
    });
    models = {
      Payment: { findAll: jest.fn().mockResolvedValue([payment, membershipPayment]) },
      MemberSubscription: { findAll: jest.fn().mockResolvedValue([]) },
      MembershipPlan: {},
      Branch: {},
      ServicePurchase: {
        findAll: jest.fn().mockResolvedValue([{
          id: 'purchase-1', userId: 'member-1', paymentId: 'payment-service', invoiceId: 'invoice-1',
          branchId: 'branch-1', serviceId: 'service-1', optionId: 'option-1', amount: '125.00', currency: 'PKR',
          status: 'ACTIVE', periodStart: null, periodEnd: daysFromToday(30), remainingSessions: 2,
          snapshot: { serviceName: 'Personal Training', optionName: 'Five sessions', manualConcessionReason: 'private note' },
        }]),
      },
      Invoice: {
        findAll: jest.fn().mockResolvedValue([{
          id: 'invoice-1', userId: 'member-1', referenceEntityId: 'purchase-1', invoiceNo: 'INV-1',
          invoiceType: 'SERVICE', status: 'PAID', subtotal: '125.00', discountAmount: '0.00', taxAmount: '0.00',
          totalAmount: '125.00', dueDate: daysFromToday(-1), paidAt: '2026-12-17T08:00:00.000Z',
        }]),
      },
      InvoiceLine: {
        findAll: jest.fn().mockResolvedValue([{
          id: 'line-1', invoiceId: 'invoice-1', type: 'SERVICE', description: 'Personal Training', quantity: '1',
          unitAmount: '125.00', amount: '125.00', currency: 'PKR', snapshot: { internal: 'do not serialize' },
        }]),
      },
    };
    UserGymMembership.findAll.mockResolvedValue([{ organizationId: 'tenant-1' }]);
    Tenant.findOne.mockResolvedValue({ id: 'tenant-1', connectionStringEncrypted: 'encrypted-test-value' });
    TenantDbManager.getConnection.mockResolvedValue({ models });
  });

  test('GET /me/payments adds caller-owned service purchase and invoice lines only to SERVICE rows', async () => {
    const result = await meService.getMyPaymentRequests('member-1', { page: 1, limit: 20, offset: 0 });

    expect(result.total).toBe(2);
    expect(result.payments[0]).toMatchObject({
      id: 'payment-service',
      servicePurchase: {
        id: 'purchase-1', status: 'ACTIVE', serviceName: 'Personal Training', optionName: 'Five sessions',
      },
      invoice: {
        id: 'invoice-1', invoiceType: 'SERVICE', currency: 'PKR',
        lines: [{ id: 'line-1', type: 'SERVICE', currency: 'PKR' }],
      },
    });
    expect(result.payments[0].servicePurchase.snapshot).toBeUndefined();
    expect(result.payments[0].invoice.lines[0].snapshot).toBeUndefined();
    expect(result.payments[1]).toEqual(membershipPayment);
    expect(models.ServicePurchase.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: ['purchase-1'], userId: 'member-1' },
    }));
    expect(models.Invoice.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: ['invoice-1'], userId: 'member-1', invoiceType: 'SERVICE' },
    }));
  });

  test('GET /me/account-statement carries service purchase and invoice context', async () => {
    const result = await meService.getMyAccountStatement('member-1', { page: 1, limit: 20, offset: 0 });

    expect(result.payments[0].servicePurchase.id).toBe('purchase-1');
    expect(result.payments[0].invoice.lines[0].description).toBe('Personal Training');
  });

  test('does not attach a cross-member or mismatched purchase to a payment', async () => {
    models.ServicePurchase.findAll.mockResolvedValueOnce([]);

    const result = await meService.getMyPaymentRequests('member-1', { page: 1, limit: 20, offset: 0 });

    expect(result.payments[0]).toEqual(payment);
    expect(models.Invoice.findAll).not.toHaveBeenCalled();
  });
});
