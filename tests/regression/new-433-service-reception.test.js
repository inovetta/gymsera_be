jest.mock('../../src/services/service-catalog.service', () => ({
  quote: jest.fn().mockResolvedValue({ quoteId: 'quote-1', total: '250.00', currency: 'PKR' }),
  createPurchase: jest.fn().mockResolvedValue({ purchase: { id: 'purchase-1' }, payment: null, invoice: null }),
  purchaseOutput: jest.fn((row) => row && row.toJSON()),
  purchaseOutputWithTrainer: jest.fn().mockResolvedValue({ id: 'purchase-1' }),
}));
jest.mock('../../src/utils/branchAccess.utils', () => ({ hasBranchAccess: jest.fn(), hasDirectBranchAccess: jest.fn() }));
jest.mock('../../src/services/access.service', () => ({ resolve: jest.fn().mockResolvedValue({ genderScope: 'BOTH' }) }));
jest.mock('../../src/services/member-gender-scope.service', () => ({ assertInScope: jest.fn().mockResolvedValue(true) }));
jest.mock('../../src/services/payment.service', () => ({ recordPayment: jest.fn().mockResolvedValue({
  payment: { id: 'payment-1', paymentFor: 'SERVICE', status: 'STAFF_COLLECTED' },
  invoice: { id: 'invoice-1', invoiceType: 'SERVICE' },
}) }));
jest.mock('../../src/services/service-notification.service', () => ({
  notifyPendingPurchase: jest.fn().mockResolvedValue({ skipped: false }),
}));

const controller = require('../../src/controllers/service-catalog.controller');
const serviceCatalog = require('../../src/services/service-catalog.service');
const { hasBranchAccess, hasDirectBranchAccess } = require('../../src/utils/branchAccess.utils');
const payments = require('../../src/services/payment.service');
const serviceNotifications = require('../../src/services/service-notification.service');

const setup = () => {
  const purchase = { id: 'purchase-1', status: 'PENDING', toJSON: () => ({ id: 'purchase-1', status: 'PENDING' }) };
  const req = {
    body: { memberId: 'member-1', serviceId: 'service-1', optionId: 'option-1', quantity: 2, method: 'CASH', idempotencyKey: 'sale-key' },
    user: { id: 'staff-1', role: 'STAFF', organizationId: 'tenant-1' },
    tenantDb: {
      organizationId: 'tenant-1',
      models: {
        AdditionalService: { findByPk: jest.fn().mockResolvedValue({ id: 'service-1', branchId: 'branch-1' }) },
        ServicePurchase: { findByPk: jest.fn().mockResolvedValue(purchase) },
        Invoice: { findOne: jest.fn() },
        InvoiceLine: { findAll: jest.fn().mockResolvedValue([]) },
      },
    },
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return { req, res, next };
};

describe('NEW-433 reception service sale', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    hasBranchAccess.mockResolvedValue(true);
    hasDirectBranchAccess.mockResolvedValue(true);
  });

  test('quotes, creates the member purchase, and records payment through the SERVICE path', async () => {
    const { req, res, next } = setup();
    await controller.receptionSale(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(hasDirectBranchAccess).toHaveBeenCalledWith(req, 'branch-1', 'services.sell');
    expect(hasDirectBranchAccess).toHaveBeenCalledWith(req, 'branch-1', 'payments.record');
    expect(serviceCatalog.quote).toHaveBeenCalledWith(req.tenantDb.models, expect.objectContaining({
      userId: 'member-1', serviceId: 'service-1', optionId: 'option-1', branchId: 'branch-1', quantity: 2, allowPrivate: true,
    }));
    expect(serviceCatalog.createPurchase).toHaveBeenCalledWith(req.tenantDb, expect.objectContaining({ userId: 'member-1', actorUserId: 'staff-1' }));
    expect(payments.recordPayment).toHaveBeenCalledWith(req.tenantDb, 'staff-1', 'STAFF', expect.objectContaining({
      userId: 'member-1', paymentFor: 'SERVICE', referenceEntityId: 'purchase-1', quoteId: 'quote-1', method: 'CASH',
    }), true);
    expect(serviceNotifications.notifyPendingPurchase).toHaveBeenCalledWith(req.tenantDb, expect.any(Object), { paymentId: 'payment-1' });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  test('rejects reception sale when staff lacks services.sell before creating a quote', async () => {
    const { req, res, next } = setup();
    hasDirectBranchAccess.mockResolvedValue(false);
    await controller.receptionSale(req, res, next);

    expect(res.json).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403, code: 'permission_denied' }));
    expect(serviceCatalog.quote).not.toHaveBeenCalled();
    expect(payments.recordPayment).not.toHaveBeenCalled();
  });
});
