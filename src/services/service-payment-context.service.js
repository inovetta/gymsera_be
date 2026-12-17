const { toMinorUnits } = require('../utils/money.utils');
const { createError } = require('../utils/response.utils');
const { assertAtBranch } = require('../utils/branchAccess.utils');

const resolveServicePaymentContext = async ({ models, actorUserId, userId, purchaseId, quoteId, branchId, amount, allowStaff = false }) => {
  if (!actorUserId || !userId || (!allowStaff && actorUserId !== userId) || !purchaseId || !quoteId) {
    throw createError('Service purchase not found', 404, 'service_purchase_not_found');
  }
  const purchase = await models.ServicePurchase.findByPk(purchaseId);
  if (!purchase || purchase.userId !== userId || purchase.quoteId !== quoteId) {
    throw createError('Service purchase not found', 404, 'service_purchase_not_found');
  }
  assertAtBranch(branchId, purchase.branchId, 'That service purchase');
  const quote = await models.ServicePriceQuote.findOne({
    where: {
      quoteId: purchase.quoteId,
      userId,
      branchId: purchase.branchId,
      serviceId: purchase.serviceId,
      optionId: purchase.optionId,
    },
  });
  if (!quote || toMinorUnits(quote.amount) !== toMinorUnits(purchase.amount)) {
    throw createError('This quote expired or no longer matches the service price. Request a new quote.', 409, 'stale_quote');
  }
  if (amount === undefined || toMinorUnits(amount) !== toMinorUnits(quote.amount)) {
    throw createError('Payment amount does not match the quoted amount.', 409, 'quote_amount_mismatch');
  }
  return { purchase, quote, branchId: purchase.branchId, userId: purchase.userId };
};

module.exports = { resolveServicePaymentContext };
