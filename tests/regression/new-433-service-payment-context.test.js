const { resolveServicePaymentContext } = require('../../src/services/service-payment-context.service');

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
