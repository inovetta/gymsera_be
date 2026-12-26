jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: jest.fn(async (_models, plan, userId) => {
  if (plan.audience === 'WOMEN' && userId === 'member-2') {
    const error = new Error('Audience mismatch'); error.statusCode = 403; error.code = 'plan_audience_mismatch'; throw error;
  }
}) }));
jest.mock('../../src/services/member-gender-scope.service', () => ({ assertInScope: jest.fn(async () => {}) }));
jest.mock('../../src/services/family-purchase.service', () => ({
  calculateFamilyBaseMinor: jest.fn(() => 10000),
  splitMinorUnits: jest.fn((total, count) => { const share = Math.floor(total / count); return Array.from({ length: count }, (_, index) => share + (index < total - share * count ? 1 : 0)); }),
}));
jest.mock('../../src/services/membership-pricing.service', () => ({ calculateQuote: jest.fn(() => ({ total: 100, lines: [{ type: 'MEMBERSHIP', description: 'Family rate', quantity: 1, unitAmount: 100, amount: 100 }] })) }));
const { gymDateFromToday } = require('../helpers/gym-today');
const mockDateOffset = (days) => gymDateFromToday(days, 'Asia/Karachi');

const fs = require('fs');
const renewal = require('../../src/services/family-renewal.service');

const row = (value) => ({ ...value, get: () => ({ ...value }) });
const makeReq = ({ audience = 'EVERYONE' } = {}) => {
  const family = { id: 'family-1', status: 'ACTIVE', branchId: 'branch-1', familyPlanId: 'family-plan-1', primaryUserId: 'payer-1' };
  const familyPlan = { id: 'family-plan-1', pricingOptionId: 'option-1', capacity: 3, minMembers: 2, maxMembers: 3, status: 'ACTIVE', updatedAt: new Date() };
  const option = row({ id: 'option-1', membershipPlanId: 'plan-1', membershipType: 'FAMILY', status: 'ACTIVE', durationUnit: 'MONTH', durationValue: 1, price: 100, maxDiscountAmount: null, updatedAt: new Date() });
  const plan = { id: 'plan-1', audience, status: 'ACTIVE', isDeactivated: false, updatedAt: new Date() };
  const members = [
    { id: 'family-member-1', slotNumber: 1, userId: 'payer-1', memberSubscriptionId: 'subscription-1', state: 'ACTIVE' },
    { id: 'family-member-2', slotNumber: 2, userId: 'member-2', memberSubscriptionId: 'subscription-2', state: 'ACTIVE' },
  ];
  const subscriptions = members.map((member, index) => ({ id: member.memberSubscriptionId, userId: member.userId, branchId: 'branch-1', membershipPlanId: 'plan-1', status: 'ACTIVE', endDate: mockDateOffset(31), gymGender: index === 0 ? 'MALE' : 'FEMALE' }));
  const models = {
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMembershipPlan: { findOne: jest.fn(async () => familyPlan) },
    MembershipPricingOption: { findOne: jest.fn(async () => option) },
    MembershipPlan: { findOne: jest.fn(async () => plan) },
    FamilyMember: { findAll: jest.fn(async () => members) },
    MemberSubscription: { findAll: jest.fn(async () => subscriptions) },
    Branch: { findOne: jest.fn(async () => ({ timezone: 'Asia/Karachi', currency: 'PKR' })) },
    MembershipPricingDiscountRule: { findAll: jest.fn(async () => []) },
    MembershipPriceQuote: { create: jest.fn(async (data) => data) },
  };
  return { tenantDb: { models }, user: { id: 'staff-1' } };
};

describe('NEW-434 family renewal quote', () => {
  beforeEach(() => jest.clearAllMocks());
  test('registers the staff quote route with its strict request body key allow-list', () => {
    const source = fs.readFileSync(require.resolve('../../src/routes/host-families.routes'), 'utf8');
    expect(source).toMatch(/router\.post\(['"]\/families\/:familyId\/renew-quote['"]/);
    expect(source).toMatch(/validate\.allowBody\(\[['"]pricingOptionId['"]\]\)/);
    expect(source).toMatch(/grants\.has\(['"]subscriptions\.create['"]\)/);
    expect(source).toMatch(/router\.post\(['"]\/families\/:familyId\/renew['"]/);
    expect(source).toMatch(/validate\.allowBody\(\[['"]quoteId['"], ['"]idempotencyKey['"]\]\)/);
    const actionSource = fs.readFileSync(require.resolve('../../src/services/commands/subscription.commands'), 'utf8');
    expect(actionSource).toContain('validateActionRequest(ctx, payload, sub)');
    expect(actionSource).toContain('createPendingPayment(');
  });

  test('quotes one FAMILY price and records every linked member and period in the server snapshot', async () => {
    const req = makeReq();
    const result = await renewal.quote(req, 'family-1', { pricingOptionId: 'option-1' });
    expect(result).toMatchObject({ familyId: 'family-1', membershipType: 'FAMILY', memberCount: 2, total: 100, currency: 'PKR' });
    const saved = req.tenantDb.models.MembershipPriceQuote.create.mock.calls[0][0];
    expect(saved.pricingSnapshot.operation).toBe('FAMILY_RENEW');
    expect(saved.pricingSnapshot.roster).toHaveLength(2);
    const expectedStart = mockDateOffset(31);
    expect(saved.pricingSnapshot.periods['family-member-1']).toEqual({ startDate: expectedStart, endDate: require('../../src/utils/business-date.utils').addPlanDuration(expectedStart, 'MONTHLY', 1) });
  });

  test('rechecks the plan audience for every member before saving a quote', async () => {
    const req = makeReq({ audience: 'WOMEN' });
    await expect(renewal.quote(req, 'family-1', { pricingOptionId: 'option-1' })).rejects.toMatchObject({ code: 'plan_audience_mismatch' });
    expect(req.tenantDb.models.MembershipPriceQuote.create).not.toHaveBeenCalled();
  });

  test('renews each family member against that member current gender, including unknown gender', async () => {
    const req = makeReq({ audience: 'WOMEN' });
    const audience = require('../../src/services/membership-audience.service').assertAudience;
    audience.mockImplementation(async (_models, _plan, userId) => {
      // The payer and other member have distinct account-vs-tenant values. A
      // same-plan family renewal permits unknown effective gender, but a known
      // mismatch still rejects the whole family quote.
      if (userId === 'payer-1') return true; // account FEMALE, stale tenant MALE
      return true; // account gender unknown; stale tenant FEMALE is ignored
    });
    try {
      await expect(renewal.quote(req, 'family-1', { pricingOptionId: 'option-1' })).resolves.toMatchObject({ memberCount: 2 });
    } finally {
      audience.mockImplementation(async (_models, plan, userId) => {
        if (plan.audience === 'WOMEN' && userId === 'member-2') {
          const error = new Error('Audience mismatch'); error.statusCode = 403; error.code = 'plan_audience_mismatch'; throw error;
        }
      });
    }
    expect(audience).toHaveBeenCalledTimes(2);
    for (const [, plan, userId, options] of audience.mock.calls) {
      expect(plan.audience).toBe('WOMEN');
      expect(['payer-1', 'member-2']).toContain(userId);
      expect(options).toEqual(expect.objectContaining({ allowSamePlanRenewal: true, currentPlanId: 'plan-1' }));
    }
  });
});
