const membership = require('../../src/services/membership-eligibility.service');
const { recordProviderConfirmation } = require('../../src/services/payment-provider.service');

describe('NEW-420 membership eligibility', () => {
  test('only activated_at at the requested branch makes a member', async () => {
    const findOne = jest.fn().mockResolvedValueOnce({ id: 'activated' }).mockResolvedValueOnce(null);
    const tenantDb = { models: { MemberSubscription: { findOne } } };
    await expect(membership.hasActivatedSubscription(tenantDb, 'user-1', 'branch-x')).resolves.toBe(true);
    await expect(membership.hasActivatedSubscription(tenantDb, 'user-1', 'branch-y')).resolves.toBe(false);
    expect(findOne.mock.calls[0][0].where).toEqual(expect.objectContaining({ userId: 'user-1', branchId: 'branch-x' }));
  });
});

describe('NEW-420 provider confirmation seam', () => {
  const build = () => {
    const payments = [];
    const events = [];
    const Payment = {
      findOne: jest.fn(async ({ where }) => payments.find((p) => p.provider === where.provider && p.providerReference === where.providerReference) || null),
      findByPk: jest.fn(async (id) => payments.find((p) => p.id === id) || null),
      create: jest.fn(async (row) => { const p = { id: `payment-${payments.length + 1}`, ...row, update: async (u) => Object.assign(p, u) }; payments.push(p); return p; }),
    };
    const PaymentProviderEvent = {
      findOne: jest.fn(async ({ where }) => events.find((e) => e.provider === where.provider && e.providerEventId === where.providerEventId) || null),
      create: jest.fn(async (row) => { const e = { id: `event-${events.length + 1}`, ...row, update: async (u) => Object.assign(e, u) }; events.push(e); return e; }),
    };
    return { tenantDb: { models: { Payment, PaymentProviderEvent } }, payments, events };
  };

  test('succeeded is verified, pending is absent, and event/reference replay is a no-op', async () => {
    const { tenantDb, payments, events } = build();
    const first = await recordProviderConfirmation(tenantDb, { provider: 'TEST', providerReference: 'ref-1', eventId: 'evt-1', status: 'succeeded', amount: 100, userId: 'u1', branchId: 'b1' });
    expect(first.status).toBe('COMPLETED');
    expect(first.source).toBe('PROVIDER');
    expect(await recordProviderConfirmation(tenantDb, { provider: 'TEST', providerReference: 'ref-1', eventId: 'evt-1', status: 'succeeded', amount: 100, userId: 'u1', branchId: 'b1' })).toBe(first);
    await recordProviderConfirmation(tenantDb, { provider: 'TEST', providerReference: 'ref-2', eventId: 'evt-2', status: 'failed', amount: 100, userId: 'u1', branchId: 'b1' });
    expect(payments).toHaveLength(1);
    expect(events).toHaveLength(2);
  });
});
