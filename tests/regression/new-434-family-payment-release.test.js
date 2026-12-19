jest.mock('../../src/models/platform', () => ({
  User: { findByPk: jest.fn(async (id) => ({ id, fullName: 'Family User', email: 'family@example.test' })) },
  Tenant: { findByPk: jest.fn(async () => ({ ownerUserId: 'owner-1' })) },
  UserGymMembership: { update: jest.fn(async () => [2]) },
}));
jest.mock('../../src/services/audit.service', () => ({ record: jest.fn(async () => ({})) }));
jest.mock('../../src/services/notifications.service', () => ({ createNotification: jest.fn(async () => ({})) }));
jest.mock('../../src/services/email.service', () => ({ sendPaymentRejectedEmail: jest.fn(async () => true) }));
jest.mock('../../src/services/ledger.service', () => ({
  todayBusinessDate: jest.fn(async () => '2026-12-18'),
  getOrCreateLedgerDay: jest.fn(async () => ({ id: 'ledger-day-1' })),
}));
jest.mock('../../src/services/commands/index', () => ({ register: jest.fn() }));

const paymentService = require('../../src/services/payment.service');
const familyLifecycle = require('../../src/services/family-lifecycle.service');
const { UserGymMembership } = require('../../src/models/platform');
const { refundPaymentInTransaction } = require('../../src/services/commands/payment.commands');

const transaction = { LOCK: { UPDATE: 'UPDATE' }, afterCommit: (callback) => callback() };

describe('NEW-434 family payment rejection and expiry release', () => {
  afterEach(() => jest.restoreAllMocks());

  test('rejects the primary payment and releases the family group in the same transaction', async () => {
    const payment = {
      id: 'payment-1', paymentFor: 'MEMBERSHIP', referenceEntityId: 'subscription-1', branchId: 'branch-1',
      status: 'PENDING', userId: 'payer-1', amount: '100.00', update: jest.fn(async (values) => Object.assign(payment, values)),
      reload: jest.fn(async () => payment),
    };
    const tenantDb = { organizationId: 'tenant-1', sequelize: { transaction: jest.fn(async (callback) => callback(transaction)) }, models: {
      Payment: { findByPk: jest.fn(async () => payment) },
      Invoice: { update: jest.fn(async () => [1]) },
      MemberSubscription: { findByPk: jest.fn(async () => ({ status: 'PENDING', membershipPlanId: 'plan-1' })) },
      MembershipPlan: { findByPk: jest.fn(async () => ({ name: 'Family Plan' })) },
    } };
    jest.spyOn(familyLifecycle, 'familyForSubscription').mockResolvedValue({ member: { slotNumber: 1 }, family: { status: 'PENDING' } });
    const release = jest.spyOn(familyLifecycle, 'releasePendingGroup').mockResolvedValue({ family: { id: 'family-1' }, subscriptionIds: ['sub-1', 'sub-2'] });

    await paymentService.verifyOrRejectPayment(tenantDb, payment.id, 'owner-1', 'GYM_HOST', { action: 'reject', rejectedReason: 'Payment proof is invalid.' });
    expect(payment.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED' }), { transaction });
    expect(tenantDb.models.Invoice.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'CANCELLED' }), expect.objectContaining({ transaction }));
    expect(release).toHaveBeenCalledWith(tenantDb, 'subscription-1', expect.objectContaining({ transaction, actorUserId: 'owner-1', action: 'FAMILY_PAYMENT_REJECTED' }));
  });

  test('expires the primary payment with the full family and syncs all member indexes', async () => {
    const payment = { id: 'payment-2', paymentFor: 'MEMBERSHIP', referenceEntityId: 'subscription-1', branchId: 'branch-1', status: 'PENDING', createdBy: 'staff-1' };
    const tenantDb = { sequelize: { transaction: jest.fn(async (callback) => callback(transaction)) }, models: {
      Payment: {
        findAll: jest.fn(async () => [payment]),
        findOne: jest.fn(async () => payment),
        update: jest.fn(async () => [1]),
      },
      Invoice: { update: jest.fn(async () => [1]) },
    } };
    jest.spyOn(familyLifecycle, 'familyForSubscription').mockResolvedValue({ member: { slotNumber: 1 }, family: { id: 'family-1', status: 'PENDING', primaryUserId: 'payer-1' } });
    const release = jest.spyOn(familyLifecycle, 'releasePendingGroup').mockResolvedValue({ family: { id: 'family-1' }, subscriptionIds: ['sub-1', 'sub-2'] });

    await expect(paymentService.expireStalePendingPayments(tenantDb, { now: new Date(), batchSize: 10 })).resolves.toEqual({ expired: 1, membershipsCancelled: 2 });
    expect(release).toHaveBeenCalledWith(tenantDb, 'subscription-1', expect.objectContaining({ transaction, actorUserId: 'staff-1', action: 'FAMILY_PAYMENT_EXPIRED' }));
    expect(tenantDb.models.Payment.update).toHaveBeenCalledWith({ status: 'EXPIRED' }, expect.objectContaining({ transaction }));
    expect(UserGymMembership.update).toHaveBeenCalledWith({ status: 'CANCELLED' }, { where: { subscriptionId: expect.any(Object) } });
  });

  test('full refund of the primary uses the existing refund transaction to cancel all linked subscriptions', async () => {
    const payment = {
      id: 'payment-3', paymentFor: 'MEMBERSHIP', referenceEntityId: 'subscription-1', branchId: 'branch-1',
      status: 'COMPLETED', amount: '100.00', currency: 'PKR', notes: null,
      update: jest.fn(async (values) => Object.assign(payment, values)),
    };
    const adjustment = { id: 'refund-ledger-entry' };
    const ctx = { userId: 'owner-1', tenantDb: { models: {
      Payment: { findByPk: jest.fn(async () => payment) },
      LedgerAdjustment: { findAll: jest.fn(async () => []), create: jest.fn(async () => adjustment) },
      MemberSubscription: { update: jest.fn(async () => [1]) },
    } } };
    const cancelGroup = jest.spyOn(familyLifecycle, 'cancelRefundedGroup').mockResolvedValue({ family: { id: 'family-1' }, subscriptionIds: ['sub-1', 'sub-2'] });
    jest.spyOn(familyLifecycle, 'familyForSubscription').mockResolvedValue({ member: { slotNumber: 1 }, family: { id: 'family-1', status: 'ACTIVE' } });

    await expect(refundPaymentInTransaction(ctx, { paymentId: payment.id, reason: 'Approved full family refund.' }, transaction)).resolves.toMatchObject({
      isFullRefund: true, status: 'REFUNDED', remainingRefundable: '0.00',
    });
    expect(cancelGroup).toHaveBeenCalledWith(ctx.tenantDb, 'subscription-1', expect.objectContaining({ transaction, actorUserId: 'owner-1' }));
    expect(ctx.tenantDb.models.MemberSubscription.update).not.toHaveBeenCalled();
    expect(UserGymMembership.update).toHaveBeenCalledWith({ status: 'CANCELLED' }, { where: { subscriptionId: expect.any(Object) } });
  });
});
