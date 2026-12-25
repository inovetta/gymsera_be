const permissions = require('../../src/constants/permissions');
const referral = require('../../src/services/referral.service');
const router = require('../../src/routes/referrals.routes');

describe('NEW-435 referral contract and access inventory', () => {
  test('registers the three referral permissions with staff tiers and desk attach', () => {
    expect(permissions.getPermission('referrals.view').tiers).toEqual(['F', 'F', 'F', 'F', 'V', 'x', 'x']);
    expect(permissions.getPermission('referrals.manage').tiers).toEqual(['D', 'D', 'D', 'x', 'x', 'x', 'x']);
    expect(permissions.getPermission('referrals.attach').tiers).toEqual(['D', 'D', 'D', 'D', 'D', 'x', 'x']);
    expect(permissions.isKnownPermission('referrals.attach')).toBe(true);
  });

  test('normalizes email only until phone ownership verification is available', () => {
    expect(referral.normalizeContact({ email: ' Friend@Example.COM ' })).toEqual({ type: 'EMAIL', value: 'friend@example.com' });
    expect(() => referral.normalizeContact({ phone: '+92 300-1234567' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
    expect(() => referral.normalizeContact({ email: 'friend@example.com', phone: '+923001234567' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
    expect(() => referral.normalizeContact({ phone: '03001234567' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
  });

  test('referral candidate obeys its cap and leaves duration-first ties unchanged', () => {
    const { calculateQuote } = require('../../src/services/membership-pricing.service');
    const quote = calculateQuote({
      option: { price: '100.00', durationUnit: 'MONTH', durationValue: 1 },
      discountCandidates: [
        { eligibilityKind: 'OPTION_DURATION', kind: 'PERCENT', value: 20 },
        { eligibilityKind: 'REFERRAL', kind: 'PERCENT', value: 25, maxDiscountMinor: 1500, description: 'Referral discount', metadata: { partnerId: 'partner-1', invitationId: 'invite-1', ruleSnapshot: { type: 'PERCENT', value: 25 } } },
      ],
    });
    expect(quote.discountTotal).toBe(20);
    expect(quote.lines.at(-1)).toMatchObject({ type: 'DISCOUNT', description: 'Discount', metadata: { eligibilityKind: 'OPTION_DURATION' } });
    const referralOnly = calculateQuote({ option: { price: '100.00', durationUnit: 'MONTH', durationValue: 1 }, discountCandidates: [{ eligibilityKind: 'REFERRAL', kind: 'PERCENT', value: 25, maxDiscountMinor: 1500, description: 'Referral discount', metadata: { partnerId: 'partner-1', invitationId: 'invite-1', ruleSnapshot: { type: 'PERCENT', value: 25 } } }] });
    expect(referralOnly.discountTotal).toBe(15);
    expect(referralOnly.lines.at(-1).metadata).toMatchObject({ eligibilityKind: 'REFERRAL', partnerId: 'partner-1', invitationId: 'invite-1' });
    const tied = calculateQuote({ option: { price: '100.00', durationUnit: 'MONTH', durationValue: 1 }, discountCandidates: [
      { eligibilityKind: 'OPTION_DURATION', kind: 'FIXED', value: 25 },
      { eligibilityKind: 'REFERRAL', kind: 'FIXED', value: 25, description: 'Referral discount', metadata: { invitationId: 'invite-1' } },
    ] });
    expect(tied.lines.at(-1).metadata.eligibilityKind).toBe('OPTION_DURATION');
  });

  test('route inventory declares each referral endpoint once', () => {
    const routes = router.stack.filter((layer) => layer.route).map((layer) => `${Object.keys(layer.route.methods)[0]} ${layer.route.path}`);
    expect(routes).toEqual(expect.arrayContaining([
      'get /host/referrals/programme', 'put /host/referrals/programme',
      'get /host/referrals/partners', 'post /host/referrals/partners',
      'get /me/referrals', 'post /me/referrals/invitations', 'get /me/referrals/offer',
    ]));
    expect(routes).toHaveLength(14);
  });

  test('counts pending and reserved invitations against total and branch-local yearly caps', async () => {
    const businessDate = referral.nowBusinessDate('Asia/Karachi');
    const models = {
      ReferralInvitation: { findAll: jest.fn().mockResolvedValue([
        { id: 'i1', status: 'PENDING', slotDate: businessDate },
        { id: 'i2', status: 'RESERVED', slotDate: businessDate },
      ]) },
      ReferralProgramme: { findOne: jest.fn().mockResolvedValue({ totalLimit: 3, yearlyLimit: 2 }) },
      Gym: { findOne: jest.fn().mockResolvedValue({ id: 'business-1' }) },
    };
    const counts = await referral.countPartnerSlots(models, { id: 'partner-1', branchId: null });
    expect(counts).toMatchObject({ totalLimit: 3, yearlyLimit: 2, totalUsed: 2, yearlyUsed: 2, totalRemaining: 1, yearlyRemaining: 0 });
    await expect(referral.assertSlotAvailable(models, { id: 'partner-1', branchId: null })).rejects.toMatchObject({ code: 'referral_limit_reached', statusCode: 409 });
  });

  test('expires pending invitations idempotently and writes an audit event', async () => {
    const invitation = { id: 'invite-1', businessId: 'business-1', branchId: null, partnerId: 'partner-1', status: 'PENDING', save: jest.fn() };
    const models = {
      ReferralInvitation: { findAll: jest.fn().mockResolvedValueOnce([invitation]).mockResolvedValueOnce([]) },
      ReferralEvent: { create: jest.fn().mockResolvedValue({ id: 'event-1' }) },
    };
    const tenantDb = { models, sequelize: { transaction: jest.fn((callback) => callback({ LOCK: { UPDATE: 'UPDATE' } })) } };
    await expect(referral.expireInvitations(tenantDb, { now: new Date('2026-12-17T00:00:00Z') })).resolves.toEqual({ expiredPending: 1, releasedReserved: 0 });
    expect(invitation.status).toBe('EXPIRED');
    expect(invitation.save).toHaveBeenCalled();
    expect(models.ReferralEvent.create).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'INVITATION_EXPIRED' }), expect.any(Object));
  });

  test('quote candidate binds only a verified matching email and returns a PII-free line snapshot', async () => {
    const { User } = require('../../src/models/platform');
    const key = process.env.TENANT_CONN_ENCRYPTION_KEY;
    process.env.TENANT_CONN_ENCRYPTION_KEY = '44'.repeat(32);
    const buyerId = '11111111-1111-4111-8111-111111111111';
    const branchId = '22222222-2222-4222-8222-222222222222';
    const businessId = '33333333-3333-4333-8333-333333333333';
    const invitationId = '44444444-4444-4444-8444-444444444444';
    const partnerId = '55555555-5555-4555-8555-555555555555';
    const optionId = '66666666-6666-4666-8666-666666666666';
    const partnerOwnerId = '77777777-7777-4777-8777-777777777777';
    const buyer = { id: buyerId, email: 'friend@example.com', isVerified: true, status: 'ACTIVE' };
    const partnerOwner = { id: partnerOwnerId, fullName: 'Amina Khan' };
    const userFind = jest.spyOn(User, 'findByPk').mockImplementation(async (id) => id === buyerId ? buyer : partnerOwner);
    const branch = { id: branchId, businessId, timezone: 'Asia/Karachi', status: 'ACTIVE' };
    const rule = { type: 'PERCENT', value: 15, maxDiscountAmount: 10 };
    const invitation = { id: invitationId, status: 'PENDING', expiresAt: new Date(Date.now() + 60000), businessId, branchId, partnerId, invitedContactType: 'EMAIL', invitedContactHash: referral.contactHash('friend@example.com'), pricingRuleSnapshot: rule };
    const partner = { id: partnerId, userId: partnerOwnerId, businessId, branchId: null, status: 'ACTIVE', validUntil: null };
    const programme = { enabled: true, eligiblePricingOptionIds: [] };
    const models = {
      Branch: { findByPk: jest.fn().mockResolvedValue(branch), findOne: jest.fn().mockResolvedValue(branch), findAll: jest.fn().mockResolvedValue([{ id: branchId }]) },
      ReferralInvitation: { findByPk: jest.fn().mockResolvedValue(invitation), findOne: jest.fn().mockResolvedValue(null) },
      ReferralPartner: { findByPk: jest.fn().mockResolvedValue(partner) },
      ReferralProgramme: { findOne: jest.fn().mockResolvedValue(programme) },
      MembershipPricingOption: { findOne: jest.fn().mockResolvedValue({ id: optionId, membershipPlanId: 'plan-1', membershipType: 'INDIVIDUAL', status: 'ACTIVE' }) },
      MembershipPlan: { findByPk: jest.fn().mockResolvedValue({ id: 'plan-1', status: 'ACTIVE', isDeactivated: false }) },
      MemberSubscription: { findOne: jest.fn().mockResolvedValue(null) },
    };
    try {
      const result = await referral.candidateForQuote({ models }, buyerId, invitationId, { businessId, branchId, pricingOptionId: optionId, membershipType: 'INDIVIDUAL' });
      expect(result.candidate).toMatchObject({ eligibilityKind: 'REFERRAL', kind: 'PERCENT', value: 15, description: 'Referral discount (referred by Amina K.)', metadata: { invitationId, partnerId } });
      expect(JSON.stringify(result)).not.toContain('friend@example.com');
    } finally {
      userFind.mockRestore();
      if (key === undefined) delete process.env.TENANT_CONN_ENCRYPTION_KEY;
      else process.env.TENANT_CONN_ENCRYPTION_KEY = key;
    }
  });
});
