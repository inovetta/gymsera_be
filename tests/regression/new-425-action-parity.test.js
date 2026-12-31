const { Op } = require('sequelize');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { datesOnApproval } = require('../../src/services/subscription.service');
const { allowedActionsFor } = require('../../src/services/subscription-action.service');

describe('NEW-425 action parity', () => {
  test('accepts a back-dated pending membership start within 30 days and keeps the plan period', async () => {
    const today = computeBusinessDate(new Date(), 'Asia/Karachi');
    const requested = addDays(today, -1);
    const models = {
      MembershipPlan: { findByPk: jest.fn().mockResolvedValue({ durationType: 'MONTHLY', durationValue: 1 }) },
      Branch: { findByPk: jest.fn().mockResolvedValue({ timezone: 'Asia/Karachi' }) },
      MemberSubscription: {
        findByPk: jest.fn(),
        findOne: jest.fn().mockResolvedValue(null),
      },
    };
    const result = await datesOnApproval(models, { id: 'pending', userId: 'member', branchId: 'branch', status: 'PENDING', createdByRole: 'MEMBER', membershipPlanId: 'plan' }, null, requested, 'Member arrived yesterday and cash was collected today');
    expect(result.startDate).toBe(requested);
    expect(result.endDate).toBe(addPlanDuration(requested, 'MONTHLY', 1));
    expect(models.MemberSubscription.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { [Op.ne]: 'pending' } }) }));
  });

  test('describes all caller actions without removing legacy flags', async () => {
    const actions = await allowedActionsFor({
      tenantDb: { models: {} },
      subscription: { id: 's', branchId: 'b', status: 'PENDING' },
      payment: { status: 'STAFF_COLLECTED', collectedBy: 'collector' },
      permissions: { record: true, verify: true, cancel: true, waiveJoiningFee: true, setStartDate: true, activateWithoutPayment: true },
      today: '2026-12-08',
    });
    expect(actions).toEqual(expect.objectContaining({
      recordCollection: { allowed: false, reason: 'already_collected' },
      collectAndVerify: { allowed: false, reason: 'already_collected' },
      verify: { allowed: true },
      reject: { allowed: true },
      activateWithoutPayment: { allowed: true },
      cancel: { allowed: true },
      waiveJoiningFee: { allowed: false, reason: 'already_collected' },
      setStartDate: { allowed: true, minStartDate: '2026-11-08', maxStartDate: '2026-12-08' },
    }));
  });

  test('waiveJoiningFee is allowed for a pending family or individual with a positive joining line and permission', async () => {
    const makeTenant = ({ joiningFee = 20, family = false } = {}) => ({ models: {
      MembershipPlan: { findByPk: jest.fn().mockResolvedValue({ joiningFee, price: 100, securityFee: 10 }) },
      MembershipPricingSnapshot: { findOne: jest.fn().mockResolvedValue({ membershipType: family ? 'FAMILY' : 'INDIVIDUAL', lines: [{ type: 'JOINING_FEE', amount: 20 }] }) },
      Branch: { findByPk: jest.fn().mockResolvedValue({ timezone: 'Asia/Karachi' }) },
      FamilyMember: { findOne: jest.fn().mockResolvedValue(family ? { id: 'fm', familySubscriptionId: 'f' } : null) },
      FamilySubscription: { findOne: jest.fn().mockResolvedValue(family ? { id: 'f', status: 'PENDING' } : null) },
    } });
    const subscription = { id: 'sub', branchId: 'branch', status: 'PENDING', membershipPlanId: 'plan', userId: 'user' };
    const payment = { id: 'pay', paymentFor: 'MEMBERSHIP', method: 'CASH', status: 'PENDING', amount: 130, source: 'STAFF' };
    const permissions = { record: true, waiveJoiningFee: true };
    const allowed = await allowedActionsFor({ tenantDb: makeTenant(), subscription, payment, permissions });
    expect(allowed.waiveJoiningFee).toEqual({ allowed: true });
    const family = await allowedActionsFor({ tenantDb: makeTenant({ family: true }), subscription, payment, permissions });
    expect(family.waiveJoiningFee).toEqual({ allowed: true });
    expect(family.requestJoiningFeeWaiver).toEqual({ allowed: false, reasonCode: 'direct_waiver_available' });
    const noFee = await allowedActionsFor({ tenantDb: makeTenant({ joiningFee: 0 }), subscription, payment, permissions });
    expect(noFee.waiveJoiningFee).toEqual({ allowed: false, reason: 'joining_fee_not_owed' });
    const noPermission = await allowedActionsFor({ tenantDb: makeTenant(), subscription, payment, permissions: {} });
    expect(noPermission.waiveJoiningFee).toEqual({ allowed: false, reason: 'permission_denied' });
    const cancelled = await allowedActionsFor({ tenantDb: makeTenant(), subscription: { ...subscription, status: 'CANCELLED' }, payment, permissions });
    expect(cancelled.waiveJoiningFee).toEqual({ allowed: false, reason: 'invalid_state' });
    const collected = await allowedActionsFor({ tenantDb: makeTenant(), subscription, payment: { ...payment, status: 'STAFF_COLLECTED' }, permissions });
    expect(collected.waiveJoiningFee).toEqual({ allowed: false, reason: 'already_collected' });
    for (const onlinePayment of [
      { ...payment, method: 'ONLINE' },
      { ...payment, method: 'CARD' },
      { ...payment, method: 'CASH', provider: 'STRIPE' },
      { ...payment, method: 'CASH', gatewayName: 'Stripe Checkout' },
      { ...payment, method: 'CASH', providerReference: 'gateway-ref' },
      { ...payment, method: 'CASH', gatewayTransactionId: 'session-ref' },
      { ...payment, method: 'CASH', providerStatus: 'OPEN' },
      { ...payment, method: 'CASH', source: 'PROVIDER' },
      { ...payment, method: 'UNKNOWN_METHOD' },
      { ...payment, method: 'CASH', source: 'UNKNOWN_SOURCE' },
    ]) {
      const online = await allowedActionsFor({ tenantDb: makeTenant(), subscription, payment: onlinePayment, permissions });
      expect(online.waiveJoiningFee).toEqual({ allowed: false, reason: 'joining_fee_waiver_not_allowed_online' });
    }
    for (const offlineMethod of ['CASH', 'BANK_TRANSFER']) {
      const offline = await allowedActionsFor({ tenantDb: makeTenant(), subscription, payment: { ...payment, method: offlineMethod, providerStatus: 'CANCELLED' }, permissions });
      expect(offline.waiveJoiningFee).toEqual({ allowed: true });
    }
  });
});
