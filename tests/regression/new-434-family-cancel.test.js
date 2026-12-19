jest.mock('../../src/services/subscription.service', () => ({
  staffCancel: jest.fn(async (_tenantDb, subscriptionId, options) => {
    const tx = { LOCK: { UPDATE: 'UPDATE' } };
    await options.withinTransaction(tx);
    return { id: subscriptionId, status: 'CANCELLED' };
  }),
}));
jest.mock('../../src/services/family-notifications.service', () => ({ notifyFamilyEvent: jest.fn(async () => {}) }));
jest.mock('../../src/models/platform', () => ({
  ...jest.requireActual('../../src/models/platform'),
  UserGymMembership: { update: jest.fn(async () => [2]) },
}));

const familyCancel = require('../../src/services/family-cancel.service');
const subscriptionService = require('../../src/services/subscription.service');
const familyNotifications = require('../../src/services/family-notifications.service');
const { UserGymMembership } = require('../../src/models/platform');

const setup = () => {
  const family = { id: 'family-1', primaryUserId: 'payer-1', branchId: 'branch-1', status: 'ACTIVE', update: jest.fn(async function update(fields) { Object.assign(this, fields); }) };
  const members = [
    { id: 'family-member-1', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 1, userId: 'payer-1', memberSubscriptionId: 'sub-1', state: 'ACTIVE', update: jest.fn(async function update(fields) { Object.assign(this, fields); }) },
    { id: 'family-member-2', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 2, userId: 'member-2', memberSubscriptionId: 'sub-2', state: 'ACTIVE', update: jest.fn(async function update(fields) { Object.assign(this, fields); }) },
  ];
  const subscriptions = members.map((member) => ({ id: member.memberSubscriptionId, branchId: family.branchId, status: 'ACTIVE', update: jest.fn(async function update(fields) { Object.assign(this, fields); }) }));
  const pendingPayment = { status: 'PENDING', notes: 'Original note', update: jest.fn(async function update(fields) { Object.assign(this, fields); }) };
  const models = {
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMember: { findAll: jest.fn(async () => members) },
    MemberSubscription: { findAll: jest.fn(async () => subscriptions), findByPk: jest.fn(async () => ({ id: 'sub-1', branchId: family.branchId, userId: 'payer-1', status: 'ACTIVE' })) },
    Payment: { findAll: jest.fn(async () => [pendingPayment]) },
    Invoice: { update: jest.fn(async () => [1]) },
    MembershipFreeze: { update: jest.fn(async () => [0]) },
    MembershipReminder: { update: jest.fn(async () => [1]) },
    FamilyInvitation: { update: jest.fn(async () => [0]) },
    FamilyRosterEvent: { create: jest.fn(async (data) => data) },
  };
  return { tenantDb: { models }, family, members, subscriptions, pendingPayment };
};

describe('NEW-434 family cancellation', () => {
  beforeEach(() => jest.clearAllMocks());

  test('cancels primary and linked memberships in the ordinary cancellation transaction without refunding collected payments', async () => {
    const ctx = setup();
    const result = await familyCancel.cancel(ctx.tenantDb, 'family-1', { actorUserId: 'staff-1', reason: 'Family moved away from this branch.' });
    expect(subscriptionService.staffCancel).toHaveBeenCalledWith(ctx.tenantDb, 'sub-1', expect.objectContaining({ voidReason: 'Family moved away from this branch.' }));
    const tx = expect.objectContaining({});
    expect(ctx.subscriptions[1].update).toHaveBeenCalledWith({ status: 'CANCELLED', cancelledAt: expect.any(Date) }, tx);
    expect(ctx.members.every((member) => member.state === 'REMOVED')).toBe(true);
    expect(ctx.family).toMatchObject({ status: 'CANCELLED', updatedBy: 'staff-1' });
    expect(ctx.tenantDb.models.Payment.findAll).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: 'PENDING' }), lock: 'UPDATE' }));
    expect(ctx.pendingPayment).toMatchObject({ status: 'CANCELLED', notes: 'Original note\nFamily cancellation: Family moved away from this branch.' });
    expect(ctx.tenantDb.models.FamilyRosterEvent.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'FAMILY_CANCELLED', actorUserId: 'staff-1' }), expect.anything());
    expect(UserGymMembership.update).toHaveBeenCalledWith({ status: 'CANCELLED' }, { where: { subscriptionId: { [require('sequelize').Op.in]: ['sub-1', 'sub-2'] } } });
    expect(result).toMatchObject({ familyId: 'family-1', state: 'CANCELLED' });
    expect(familyNotifications.notifyFamilyEvent).toHaveBeenCalledWith(ctx.tenantDb, 'family-1', 'family_cancelled', { memberUserIds: ['payer-1', 'member-2'] });
  });

  test('requires a meaningful cancellation reason', async () => {
    const ctx = setup();
    await expect(familyCancel.cancel(ctx.tenantDb, 'family-1', { reason: 'short' })).rejects.toMatchObject({ code: 'validation_failed', statusCode: 422 });
    expect(subscriptionService.staffCancel).not.toHaveBeenCalled();
  });

  test('payer cancellation hides a family from a caller who is not the primary', async () => {
    const ctx = setup();
    const req = { tenantDb: ctx.tenantDb, user: { id: 'outsider' } };
    await expect(familyCancel.cancelAsPayer(req, 'family-1', 'Family moved away from this branch.')).rejects.toMatchObject({ code: 'family_not_found', statusCode: 404 });
    expect(subscriptionService.staffCancel).not.toHaveBeenCalled();
  });

  test('existing subscriptions.cancel action accepts exact family context for request and approval tiers', async () => {
    const ctx = setup();
    const commands = require('../../src/services/commands');
    const command = commands.get('subscriptions.cancel');
    const actionCtx = { branchId: 'branch-1', tenantDb: ctx.tenantDb, userId: 'staff-1', grants: {} };
    const payload = { subscriptionId: 'sub-1', familySubscriptionId: 'family-1', reason: 'Family moved away from this branch.' };
    await command.validate(actionCtx, payload);
    await expect(command.execute(actionCtx, payload)).resolves.toMatchObject({ familyId: 'family-1', state: 'CANCELLED' });
    expect(subscriptionService.staffCancel).toHaveBeenCalledWith(ctx.tenantDb, 'sub-1', expect.objectContaining({ voidReason: payload.reason }));
  });
});
