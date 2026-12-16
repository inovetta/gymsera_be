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

  test('normalizes and accepts exactly one email or E.164 phone', () => {
    expect(referral.normalizeContact({ email: ' Friend@Example.COM ' })).toEqual({ type: 'EMAIL', value: 'friend@example.com' });
    expect(referral.normalizeContact({ phone: '+92 300-1234567' })).toEqual({ type: 'PHONE', value: '+923001234567' });
    expect(() => referral.normalizeContact({ email: 'friend@example.com', phone: '+923001234567' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
    expect(() => referral.normalizeContact({ phone: '03001234567' })).toThrow(expect.objectContaining({ code: 'validation_failed' }));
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
});
