const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const { InvoiceStatus } = require('../constants/payment-status');
const { getNextInvoiceNumber } = require('./invoice-sequence.service');
const { createError } = require('../utils/response.utils');

const createServiceInvoice = async (models, { purchase, quote, payment, createdBy, createdByRole }, transaction) => {
  const lines = Array.isArray(quote.lines) ? quote.lines : JSON.parse(quote.lines || '[]');
  const serviceMinor = lines.filter((line) => line.type === 'SERVICE').reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
  const discountMinor = lines.filter((line) => line.type === 'DISCOUNT').reduce((sum, line) => sum + Math.abs(toMinorUnits(line.amount)), 0);
  const taxMinor = lines.filter((line) => line.type === 'TAX').reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
  const totalMinor = lines.reduce((sum, line) => sum + toMinorUnits(line.amount), 0);
  if (totalMinor !== toMinorUnits(quote.amount) || totalMinor !== toMinorUnits(payment.amount)) {
    throw createError('Payment amount does not match the quoted amount.', 409, 'quote_amount_mismatch');
  }
  if (!lines.some((line) => line.type === 'SERVICE') || lines.some((line) => !['SERVICE', 'DISCOUNT', 'TAX'].includes(line.type))) {
    throw createError('Service invoice quote contains an unsupported line.', 409, 'stale_quote');
  }
  const invoiceNo = await getNextInvoiceNumber(models.Invoice.sequelize, purchase.branchId, transaction);
  const invoice = await models.Invoice.create({
    userId: purchase.userId,
    invoiceNo,
    invoiceType: 'SERVICE',
    referenceEntityId: purchase.id,
    branchId: purchase.branchId,
    subtotal: fromMinorUnits(serviceMinor),
    discountAmount: fromMinorUnits(discountMinor),
    taxAmount: fromMinorUnits(taxMinor),
    totalAmount: fromMinorUnits(totalMinor),
    dueDate: payment.businessDate,
    paidAt: payment.status === 'COMPLETED' ? new Date() : null,
    status: payment.status === 'COMPLETED' ? InvoiceStatus.PAID : InvoiceStatus.ISSUED,
    createdBy: createdBy || payment.createdBy || null,
    createdByRole: createdByRole || payment.createdByRole || null,
  }, { transaction });
  const invoiceLines = await models.InvoiceLine.bulkCreate(lines.map((line) => ({
    invoiceId: invoice.id,
    type: line.type,
    description: line.description,
    quantity: line.quantity || 1,
    unitAmount: line.unitAmount,
    amount: line.amount,
    currency: quote.currency,
    snapshot: { quoteId: quote.quoteId, purchaseId: purchase.id, ...(line.snapshot ? { details: line.snapshot } : {}) },
  })), { transaction });
  return { invoice, invoiceLines };
};

module.exports = { createServiceInvoice };
