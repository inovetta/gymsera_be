jest.mock('../../src/models/platform', () => ({
  Tenant: { findByPk: jest.fn() },
  User: { findByPk: jest.fn() },
  UserGymMembership: { update: jest.fn() },
}));
jest.mock('../../src/services/notifications.service', () => ({
  createNotification: jest.fn(),
}));
jest.mock('../../src/services/audit.service', () => ({
  record: jest.fn().mockResolvedValue(null),
}));

const { Tenant, User } = require('../../src/models/platform');
const notifications = require('../../src/services/notifications.service');
const paymentService = require('../../src/services/payment.service');

const build = ({ notificationFailure = false } = {}) => {
  const payment = {
    id: 'payment-1',
    status: 'PENDING',
    userId: 'member-1',
    referenceEntityId: 'subscription-1',
    branchId: 'branch-1',
    createdBy: 'staff-1',
    amount: '100.00',
    notes: null,
    update: jest.fn(async (values) => Object.assign(payment, values)),
    reload: jest.fn(async () => payment),
    get: jest.fn(() => ({ ...payment })),
  };
  const MemberSubscription = { findByPk: jest.fn().mockResolvedValue({ membershipPlanId: 'plan-1' }) };
  const MembershipPlan = { findByPk: jest.fn().mockResolvedValue({ name: 'Standard' }) };

  Tenant.findByPk.mockResolvedValue({ id: 'tenant-1', ownerUserId: 'owner-1' });
  User.findByPk.mockImplementation(async (id) => ({ id, fullName: id === 'member-1' ? 'Member' : 'Staff' }));
  notifications.createNotification.mockImplementation(
    notificationFailure ? jest.fn().mockRejectedValue(new Error('notification store unavailable')) : jest.fn().mockResolvedValue({ id: 'notification-1' })
  );

  return {
    tenantDb: {
      organizationId: 'tenant-1',
      sequelize: { transaction: jest.fn(async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })) },
      models: {
        Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
        Invoice: { update: jest.fn().mockResolvedValue([1]) },
        MemberSubscription,
        MembershipPlan,
      },
    },
    payment,
    MemberSubscription,
    MembershipPlan,
  };
};

describe('NEW-423 payment action notifications', () => {
  beforeEach(() => jest.clearAllMocks());

  test('rejection uses tenant subscription models and creates notifications', async () => {
    const { tenantDb, payment, MemberSubscription, MembershipPlan } = build();

    await expect(paymentService.verifyOrRejectPayment(
      tenantDb,
      payment.id,
      'owner-1',
      'GYM_HOST',
      { action: 'reject', rejectedReason: 'Proof is not readable' },
    )).resolves.toBe(payment);

    expect(MemberSubscription.findByPk).toHaveBeenCalledWith('subscription-1');
    expect(MembershipPlan.findByPk).toHaveBeenCalledWith('plan-1');
    expect(notifications.createNotification).toHaveBeenCalled();
    expect(payment.status).toBe('FAILED');
  });

  test('notification failure never fails or rolls back rejection', async () => {
    const { tenantDb, payment } = build({ notificationFailure: true });

    await expect(paymentService.verifyOrRejectPayment(
      tenantDb,
      payment.id,
      'owner-1',
      'GYM_HOST',
      { action: 'reject', rejectedReason: 'Not paid' },
    )).resolves.toBe(payment);

    expect(payment.status).toBe('FAILED');
    expect(payment.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'FAILED' }));
  });

  test('collection records the real method and current branch business day', async () => {
    const payment = {
      id: 'payment-2',
      status: 'PENDING',
      method: 'ONLINE',
      branchId: 'branch-1',
      paymentFor: 'OTHER',
      source: 'STAFF',
      update: jest.fn(async (values) => Object.assign(payment, values)),
      reload: jest.fn(async () => payment),
      get: jest.fn(() => ({ ...payment })),
    };
    const tenantDb = {
      organizationId: 'tenant-1',
      sequelize: { transaction: jest.fn(async (callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })) },
      models: {
        Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
        Branch: { findByPk: jest.fn().mockResolvedValue({ id: 'branch-1', status: 'ACTIVE', timezone: 'Asia/Karachi' }) },
        LedgerDay: { findOne: jest.fn().mockResolvedValue(null) },
      },
    };

    await expect(paymentService.verifyOrRejectPayment(
      tenantDb,
      payment.id,
      'collector-1',
      'BRANCH_MANAGER',
      { action: 'collect', method: 'BANK_TRANSFER' },
    )).resolves.toBe(payment);

    expect(payment.method).toBe('BANK_TRANSFER');
    expect(payment.collectedAt).toBeInstanceOf(Date);
    expect(payment.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  test('collection refuses a closed current business day before changing the payment', async () => {
    const payment = {
      id: 'payment-3', status: 'PENDING', method: 'CASH', branchId: 'branch-1', paymentFor: 'OTHER',
      update: jest.fn(), reload: jest.fn(),
    };
    const tenantDb = {
      organizationId: 'tenant-1',
      models: {
        Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
        Branch: { findByPk: jest.fn().mockResolvedValue({ id: 'branch-1', status: 'ACTIVE', timezone: 'Asia/Karachi' }) },
        LedgerDay: { findOne: jest.fn().mockResolvedValue({ id: 'closed-day', status: 'CLOSED' }) },
      },
    };

    await expect(paymentService.verifyOrRejectPayment(
      tenantDb, payment.id, 'collector-1', 'BRANCH_MANAGER', { action: 'collect', method: 'CASH' },
    )).rejects.toMatchObject({ statusCode: 409, code: 'ledger_day_closed' });
    expect(payment.update).not.toHaveBeenCalled();
  });

  test('verification refuses payments whose membership is cancelled, rejected, or failed', async () => {
    for (const status of ['CANCELLED', 'REJECTED', 'FAILED']) {
      const payment = {
        id: `payment-${status}`,
        status: 'PENDING',
        paymentFor: 'MEMBERSHIP',
        referenceEntityId: 'subscription-1',
        branchId: null,
        update: jest.fn(),
      };
      const tenantDb = {
        models: {
          Payment: { findByPk: jest.fn().mockResolvedValue(payment) },
          MemberSubscription: { findByPk: jest.fn().mockResolvedValue({ status, membershipPlanId: 'plan-1' }) },
        },
      };

      await expect(paymentService.verifyPayment(tenantDb, payment.id, 'owner-1'))
        .rejects.toMatchObject({ statusCode: 409, code: 'payment_not_verifiable' });
      expect(payment.update).not.toHaveBeenCalled();
    }
  });
});

describe('NEW-423 hotfix capability semantics', () => {
  test('flags only collected money for verification and respects subscription lifecycle', () => {
    const pending = { status: 'PENDING', createdByRole: 'STAFF' };
    expect(paymentService.paymentCapabilities(pending, { record: true, verify: true })).toMatchObject({
      canRecordCollection: true, canVerify: false, canReject: false,
    });
    expect(paymentService.paymentCapabilities({ ...pending, collectedAt: new Date() }, { record: false, verify: true })).toMatchObject({
      canRecordCollection: false, canVerify: true, canReject: true,
    });
    expect(paymentService.paymentCapabilities({ ...pending, collectedAt: new Date() }, { record: true, verify: true, subscriptionStatus: 'CANCELLED' })).toMatchObject({
      canRecordCollection: false, canVerify: true, canReject: true,
    });
  });
});
