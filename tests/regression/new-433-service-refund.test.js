jest.mock('../../src/models/platform', () => ({
  UserGymMembership: { update: jest.fn() },
  PayoutAccount: { PROVIDERS: { BANK_TRANSFER: 'BANK_TRANSFER' } },
  Tenant: {},
  User: {},
}));
jest.mock('../../src/services/ledger.service', () => ({
  todayBusinessDate: jest.fn().mockResolvedValue('2026-12-17'),
  getOrCreateLedgerDay: jest.fn().mockResolvedValue({ id: 'ledger-day-1' }),
}));

const { refundPaymentInTransaction } = require('../../src/services/commands/payment.commands');

const makeContext = (amount = null) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' }, afterCommit: jest.fn() };
  const payment = {
    id: 'payment-1', paymentFor: 'SERVICE', referenceEntityId: 'purchase-1', branchId: 'branch-1',
    status: 'COMPLETED', amount: '125.00', currency: 'PKR', notes: null,
    update: jest.fn(async function update(values) { Object.assign(this, values); }),
  };
  const ServicePurchase = { update: jest.fn().mockResolvedValue([1]) };
  const tenantDb = {
    models: {
      Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
      LedgerAdjustment: {
        findAll: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockResolvedValue({ id: 'reversal-1' }),
      },
      ServicePurchase,
    },
  };
  return {
    transaction,
    payment,
    ServicePurchase,
    ctx: { tenantDb, branchId: 'branch-1', userId: 'staff-1', requestedBy: 'staff-1' },
    payload: { paymentId: payment.id, amount, reason: 'Service refunded by staff' },
    tx: transaction,
  };
};

describe('NEW-433 SERVICE refunds through PAY-07', () => {
  test('a full refund cancels only the service purchase linked to that payment', async () => {
    const state = makeContext();

    await refundPaymentInTransaction(state.ctx, state.payload, state.tx);

    expect(state.payment.status).toBe('REFUNDED');
    expect(state.ServicePurchase.update).toHaveBeenCalledWith(
      { status: 'CANCELLED' },
      { where: { id: 'purchase-1', paymentId: 'payment-1', status: 'ACTIVE' }, transaction: state.tx }
    );
  });

  test('a partial refund leaves the service purchase active', async () => {
    const state = makeContext('25.00');

    await refundPaymentInTransaction(state.ctx, state.payload, state.tx);

    expect(state.payment.status).toBe('COMPLETED');
    expect(state.ServicePurchase.update).not.toHaveBeenCalled();
  });
});
