jest.mock('../../src/models/platform', () => ({
  User: { findAll: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../src/services/audit.service', () => ({ record: jest.fn().mockResolvedValue(null) }));

const ledgerService = require('../../src/services/ledger.service');
const audit = require('../../src/services/audit.service');

describe('NEW-433 SERVICE payments in the ledger', () => {
  beforeEach(() => jest.clearAllMocks());

  test('an unverified collected SERVICE payment blocks day close', async () => {
    const payment = { id: 'payment-1', amount: '125.00' };
    const day = { id: 'day-1', branchId: 'branch-1', businessDate: '2026-12-17', status: 'OPEN' };
    const Payment = { findAll: jest.fn().mockResolvedValue([payment]) };
    const LedgerDay = { findByPk: jest.fn().mockResolvedValue(day), update: jest.fn() };
    const tenantDb = { models: { Payment, LedgerDay } };

    await expect(ledgerService.closeDay({ tenantDb, userId: 'owner-1' }, { ledgerDayId: day.id })).rejects.toMatchObject({
      code: 'unverified_payments_block_close',
      details: { count: 1, totalAmount: 125, paymentIds: [payment.id] },
    });
    expect(Payment.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ branchId: day.branchId, businessDate: day.businessDate }),
    }));
    expect(LedgerDay.update).not.toHaveBeenCalled();
  });

  test('verified SERVICE revenue is included in the immutable day-close totals', async () => {
    const payment = {
      id: 'payment-1', paymentFor: 'SERVICE', referenceEntityId: 'purchase-1', userId: 'member-1',
      amount: '125.00', method: 'CARD', status: 'COMPLETED', businessDate: '2026-12-17',
      branchId: 'branch-1', verifiedBy: 'owner-1', toJSON() { return { ...this }; },
    };
    const day = {
      id: 'day-1', branchId: 'branch-1', businessDate: '2026-12-17', status: 'OPEN',
      reload: jest.fn(async function reload() { return this; }),
    };
    const Payment = { findAll: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([payment]) };
    const LedgerDay = { findByPk: jest.fn().mockResolvedValue(day), update: jest.fn().mockResolvedValue([1]) };
    const MemberSubscription = { findAll: jest.fn().mockResolvedValue([]) };
    const tenantDb = { models: { Payment, LedgerDay, MemberSubscription } };

    await ledgerService.closeDay({ tenantDb, organizationId: 'tenant-1', userId: 'owner-1' }, { ledgerDayId: day.id });

    expect(Payment.findAll).toHaveBeenCalledTimes(2);
    expect(Payment.findAll.mock.calls[1][0].attributes).toContain('paymentFor');
    expect(LedgerDay.update).toHaveBeenCalledWith(expect.objectContaining({
      closedExpectedTotal: 125,
      closedVerifiedTotal: 125,
    }), { where: { id: day.id, status: 'OPEN' } });
    expect(audit.record).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'ledger.close' }));
  });
});
