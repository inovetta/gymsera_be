jest.mock('../../src/services/invoice-sequence.service', () => ({ getNextInvoiceNumber: jest.fn() }));
const { getNextInvoiceNumber } = require('../../src/services/invoice-sequence.service');
const { createServiceInvoice } = require('../../src/services/service-invoice.service');

const setup = () => {
  const invoice = { id: 'invoice-1' };
  const models = {
    Invoice: { sequelize: {}, create: jest.fn().mockResolvedValue(invoice) },
    InvoiceLine: { bulkCreate: jest.fn().mockResolvedValue([]) },
  };
  return { invoice, models };
};

test('service invoice persists the quoted service, discount, and actual tax lines', async () => {
  const { invoice, models } = setup();
  getNextInvoiceNumber.mockResolvedValue('INV-SVC-1');
  const quote = {
    quoteId: 'quote-1', amount: '95.00', currency: 'PKR', lines: [
      { type: 'SERVICE', description: 'Training package', quantity: 1, unitAmount: 100, amount: 100 },
      { type: 'DISCOUNT', description: 'Discount', quantity: 1, unitAmount: -10, amount: -10 },
      { type: 'TAX', description: 'Tax', quantity: 1, unitAmount: 5, amount: 5 },
    ],
  };
  const result = await createServiceInvoice(models, {
    purchase: { id: 'purchase-1', userId: 'member-1', branchId: 'branch-1' },
    quote,
    payment: { amount: '95.00', status: 'STAFF_COLLECTED', businessDate: '2026-12-17' },
  }, {});
  expect(result.invoice).toBe(invoice);
  expect(models.Invoice.create).toHaveBeenCalledWith(expect.objectContaining({
    invoiceType: 'SERVICE', referenceEntityId: 'purchase-1', subtotal: '100.00', discountAmount: '10.00', taxAmount: '5.00', totalAmount: '95.00',
  }), { transaction: {} });
  expect(models.InvoiceLine.bulkCreate).toHaveBeenCalledWith(expect.arrayContaining([
    expect.objectContaining({ type: 'SERVICE', amount: 100, currency: 'PKR', snapshot: expect.objectContaining({ quoteId: 'quote-1' }) }),
    expect.objectContaining({ type: 'DISCOUNT', amount: -10 }),
    expect.objectContaining({ type: 'TAX', amount: 5 }),
  ]), { transaction: {} });
});

test('service invoice does not invent a tax line when quote taxLine is null', async () => {
  const { models } = setup();
  getNextInvoiceNumber.mockResolvedValue('INV-SVC-2');
  await createServiceInvoice(models, {
    purchase: { id: 'purchase-1', userId: 'member-1', branchId: 'branch-1' },
    quote: { quoteId: 'quote-2', amount: '100.00', currency: 'PKR', taxLine: null, lines: [{ type: 'SERVICE', description: 'Locker', quantity: 1, unitAmount: 100, amount: 100 }] },
    payment: { amount: '100.00', status: 'COMPLETED', businessDate: '2026-12-17' },
  }, {});
  expect(models.Invoice.create).toHaveBeenCalledWith(expect.objectContaining({ taxAmount: '0.00', totalAmount: '100.00' }), { transaction: {} });
  expect(models.InvoiceLine.bulkCreate).toHaveBeenCalledWith([expect.objectContaining({ type: 'SERVICE' })], { transaction: {} });
});
