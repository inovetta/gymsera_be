jest.mock('../../src/models/platform', () => ({ User: { findByPk: jest.fn(async () => ({ id: 'member-2', fullName: 'Member Two' })) } }));

const familyMembers = require('../../src/services/family-members.service');
const makeReq = ({ state = 'ACTIVE', status = 'ACTIVE', slotNumber = 2 } = {}) => {
  const transaction = { LOCK: { UPDATE: 'UPDATE' } };
  const family = { id: 'family-1', branchId: 'branch-1', status: 'ACTIVE', paymentId: 'payment-1', invoiceId: 'invoice-1' };
  const member = {
    id: 'family-member-2', familySubscriptionId: family.id, branchId: family.branchId, slotNumber,
    userId: 'member-2', relationship: 'SIBLING', state, memberSubscriptionId: 'subscription-2',
    update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options.transaction; }),
  };
  const subscription = {
    id: 'subscription-2', userId: 'member-2', branchId: family.branchId, status, startDate: 'start', endDate: 'end',
    update: jest.fn(async function update(values, options) { Object.assign(this, values); this.transaction = options.transaction; }),
  };
  const events = [];
  const models = {
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMember: { findOne: jest.fn(async () => member) },
    MemberSubscription: { findOne: jest.fn(async () => subscription) },
    FamilyRosterEvent: {
      findOne: jest.fn(async () => events[events.length - 1] || null),
      create: jest.fn(async (data, options) => { const event = { ...data, options }; events.push(event); return event; }),
    },
    Payment: { update: jest.fn() }, Invoice: { update: jest.fn() },
  };
  return {
    user: { id: 'staff-1' }, grants: { has: (key) => key !== 'members.pii.view' },
    tenantDb: { models, sequelize: { transaction: (fn) => fn(transaction) } },
    family, member, subscription, events, transaction,
  };
};

describe('NEW-434 active family member removal', () => {
  test('previews removal without changing the family payment or implying a refund', async () => {
    const req = makeReq({ grants: { has: () => true } });
    const result = await familyMembers.previewRemove(req, 'family-1', 'family-member-2');
    expect(result).toMatchObject({
      member: { familyMemberId: 'family-member-2', slotNumber: 2, displayName: null, status: 'ACTIVE' },
      period: { startDate: 'start', endDate: 'end' }, amountDelta: 0,
      refundPolicy: { automaticRefund: false, path: 'existing_staff_refund_path', paymentId: 'payment-1' },
    });
    expect(result.lines).toEqual([]);
  });

  test('cancels only the selected member subscription atomically and replays the same key', async () => {
    const req = makeReq();
    const input = { reason: 'Member requested removal from the family plan.', idempotencyKey: 'remove-member-2-001' };
    const first = await familyMembers.removeMember(req, 'family-1', 'family-member-2', input);
    expect(first).toMatchObject({ state: 'REMOVED', paymentId: 'payment-1', invoiceId: 'invoice-1' });
    expect(req.subscription.update).toHaveBeenCalledWith({ status: 'CANCELLED', cancelledAt: expect.any(Date), qrCode: null }, { transaction: req.transaction });
    expect(req.member.update).toHaveBeenCalledWith({ state: 'REMOVED', removedAt: expect.any(Date), updatedBy: 'staff-1' }, { transaction: req.transaction });
    expect(req.events[0].priceImpactSnapshot).toMatchObject({ amountDelta: 0, idempotencyKey: input.idempotencyKey });
    expect(req.tenantDb.models.Payment.update).not.toHaveBeenCalled();
    expect(req.tenantDb.models.Invoice.update).not.toHaveBeenCalled();

    const replay = await familyMembers.removeMember(req, 'family-1', 'family-member-2', input);
    expect(replay).toMatchObject({ state: 'REMOVED', familyMemberId: 'family-member-2', paymentId: 'payment-1' });
    expect(req.subscription.update).toHaveBeenCalledTimes(1);
  });

  test('blocks primary removal, inactive subscriptions and short reasons', async () => {
    const primary = makeReq({ slotNumber: 1 });
    await expect(familyMembers.removeMember(primary, 'family-1', 'family-member-2', { reason: 'Remove primary member.', idempotencyKey: 'remove-primary-001' })).rejects.toMatchObject({ statusCode: 409, code: 'primary_member' });
    const inactive = makeReq({ status: 'FROZEN' });
    await expect(familyMembers.previewRemove(inactive, 'family-1', 'family-member-2')).rejects.toMatchObject({ statusCode: 409, code: 'member_not_active' });
    const shortReason = makeReq();
    await expect(familyMembers.removeMember(shortReason, 'family-1', 'family-member-2', { reason: 'short', idempotencyKey: 'remove-member-2-001' })).rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
  });
});
