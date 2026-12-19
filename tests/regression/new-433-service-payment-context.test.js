const { resolveServicePaymentContext } = require('../../src/services/service-payment-context.service');
const { servicePaymentContexts } = require('../../src/services/service-catalog.service');
const { daysFromToday } = require('../harness/dates');

const purchase = { id: 'purchase-1', userId: 'member-1', branchId: 'branch-a', serviceId: 'service-1', optionId: 'option-1', quoteId: 'quote-1', amount: '2500.00' };
const quote = { quoteId: 'quote-1', userId: 'member-1', branchId: 'branch-a', serviceId: 'service-1', optionId: 'option-1', amount: '2500.00' };
const models = (purchaseRow = purchase, quoteRow = quote) => ({
  ServicePurchase: { findByPk: jest.fn().mockResolvedValue(purchaseRow) },
  ServicePriceQuote: { findOne: jest.fn().mockResolvedValue(quoteRow) },
});

test('member can bind a SERVICE payment only to their own purchase and its quote', async () => {
  const tenantModels = models();
  await expect(resolveServicePaymentContext({
    models: tenantModels, actorUserId: 'member-1', userId: 'member-1', purchaseId: 'purchase-1', quoteId: 'quote-1', branchId: 'branch-a', amount: 2500,
  })).resolves.toMatchObject({ branchId: 'branch-a', userId: 'member-1' });
  expect(tenantModels.ServicePriceQuote.findOne).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ userId: 'member-1', branchId: 'branch-a', quoteId: 'quote-1' }),
  }));
});

test('member cannot pay another member service purchase, even when their branch matches', async () => {
  const tenantModels = models();
  await expect(resolveServicePaymentContext({
    models: tenantModels, actorUserId: 'member-2', userId: 'member-2', purchaseId: 'purchase-1', quoteId: 'quote-1', branchId: 'branch-a', amount: 2500,
  })).rejects.toMatchObject({ statusCode: 404, code: 'service_purchase_not_found' });
  expect(tenantModels.ServicePriceQuote.findOne).not.toHaveBeenCalled();
});

test('staff cannot bind a payment to a different member than the purchase owner', async () => {
  const tenantModels = models();
  await expect(resolveServicePaymentContext({
    models: tenantModels, actorUserId: 'staff-1', userId: 'member-2', purchaseId: 'purchase-1', quoteId: 'quote-1', branchId: 'branch-a', amount: 2500, allowStaff: true,
  })).rejects.toMatchObject({ statusCode: 404, code: 'service_purchase_not_found' });
  expect(tenantModels.ServicePriceQuote.findOne).not.toHaveBeenCalled();
});

test('member cannot pay a service purchase across branches', async () => {
  const tenantModels = models();
  await expect(resolveServicePaymentContext({
    models: tenantModels, actorUserId: 'member-1', userId: 'member-1', purchaseId: 'purchase-1', quoteId: 'quote-1', branchId: 'branch-b', amount: 2500,
  })).rejects.toMatchObject({ statusCode: 403, code: 'permission_denied' });
  expect(tenantModels.ServicePriceQuote.findOne).not.toHaveBeenCalled();
});

test('an authorized staff payment may target a different member but remains bound to that member quote', async () => {
  const tenantModels = models();
  await expect(resolveServicePaymentContext({
    models: tenantModels, actorUserId: 'staff-1', userId: 'member-1', purchaseId: 'purchase-1', quoteId: 'quote-1', branchId: 'branch-a', amount: 2500, allowStaff: true,
  })).resolves.toMatchObject({ branchId: 'branch-a', userId: 'member-1' });
  expect(tenantModels.ServicePriceQuote.findOne).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ userId: 'member-1', branchId: 'branch-a', quoteId: 'quote-1' }),
  }));
});

test('staff SERVICE payment context includes its owned purchase and invoice lines', async () => {
  const models = {
    ServicePurchase: { findAll: jest.fn().mockResolvedValue([{
      id: 'purchase-1', userId: 'member-1', branchId: 'branch-a', serviceId: 'service-1', optionId: 'option-1',
      trainerId: null, quoteId: 'quote-1', paymentId: 'payment-1', invoiceId: 'invoice-1', status: 'ACTIVE',
      amount: '2500.00', currency: 'PKR', periodStart: daysFromToday(0), periodEnd: daysFromToday(30), remainingSessions: null,
      snapshot: { service: { name: 'Strength Coaching' }, option: { label: 'Monthly' } },
    }]) },
    Invoice: { findAll: jest.fn().mockResolvedValue([{
      id: 'invoice-1', userId: 'member-1', branchId: 'branch-a', referenceEntityId: 'purchase-1',
      invoiceNo: 'INV-1', invoiceType: 'SERVICE', status: 'PAID', subtotal: '2500.00', discountAmount: '0.00',
      taxAmount: '0.00', totalAmount: '2500.00', dueDate: null, paidAt: null, currency: 'PKR',
    }]) },
    InvoiceLine: { findAll: jest.fn().mockResolvedValue([{
      id: 'line-1', invoiceId: 'invoice-1', type: 'SERVICE', description: 'Strength Coaching · Monthly',
      quantity: '1.00', unitAmount: '2500.00', amount: '2500.00', currency: 'PKR',
    }]) },
  };
  const [result] = await servicePaymentContexts(models, [{
    id: 'payment-1', userId: 'member-1', branchId: 'branch-a', paymentFor: 'SERVICE',
    referenceEntityId: 'purchase-1', status: 'VERIFIED',
  }]);

  expect(result.servicePurchase).toMatchObject({
    id: 'purchase-1', serviceName: 'Strength Coaching', optionName: 'Monthly', status: 'ACTIVE',
  });
  expect(result.invoice).toMatchObject({ id: 'invoice-1', invoiceNo: 'INV-1', invoiceType: 'SERVICE' });
  expect(result.invoice.lines).toEqual([expect.objectContaining({ id: 'line-1', amount: '2500.00' })]);
});

test('staff SERVICE payment context does not expose a purchase linked to another member or branch', async () => {
  const mismatched = {
    id: 'purchase-1', userId: 'member-2', branchId: 'branch-b', serviceId: 'service-1', optionId: 'option-1',
    trainerId: null, paymentId: 'payment-1', invoiceId: null, status: 'ACTIVE', amount: '2500.00',
    currency: 'PKR', periodStart: null, periodEnd: null, remainingSessions: null, snapshot: {},
  };
  const models = { ServicePurchase: { findAll: jest.fn().mockResolvedValue([mismatched]) } };
  const [result] = await servicePaymentContexts(models, [{
    id: 'payment-1', userId: 'member-1', branchId: 'branch-a', paymentFor: 'SERVICE', referenceEntityId: 'purchase-1',
  }]);
  expect(result).toMatchObject({ servicePurchase: null, invoice: null });
});
