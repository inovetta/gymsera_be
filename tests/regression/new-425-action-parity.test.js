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
      waiveJoiningFee: { allowed: true },
      setStartDate: { allowed: true, minStartDate: '2026-11-08', maxStartDate: '2026-12-08' },
    }));
  });
});
