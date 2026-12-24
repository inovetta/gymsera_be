jest.mock('../../src/utils/qr.utils', () => ({
  generateAttendanceQrToken: jest.fn(() => 'rotating-token'),
  QR_TOKEN_TTL_SECONDS: 60,
}));
jest.mock('../../src/services/audit.service', () => ({ record: jest.fn(async () => null) }));
jest.mock('../../src/services/devices/device-identity.service', () => ({ identityOf: jest.fn(async () => ({ pin: 123456, retired_at: null })) }));
jest.mock('../../src/models/platform', () => ({ User: { findByPk: jest.fn(async () => ({ id: 'member-2', fullName: 'Phone-less Member', contactless: true, phone: null })) } }));

const familyQr = require('../../src/services/family-qr.service');
const audit = require('../../src/services/audit.service');
const { User } = require('../../src/models/platform');
const qrUtils = require('../../src/utils/qr.utils');
const identityService = require('../../src/services/devices/device-identity.service');

const validUntil = (() => {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + 30);
  return date.toISOString().slice(0, 10);
})();

const makeReq = ({ callerId = 'member-1', memberState = 'ACTIVE', subscriptionStatus = 'ACTIVE', consent = null, grants = { has: () => true } } = {}) => {
  const family = { id: 'family-1', primaryUserId: 'member-1', branchId: 'branch-1', status: 'ACTIVE' };
  const member = { id: 'family-member-2', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 2, state: memberState, userId: 'member-2', memberSubscriptionId: 'subscription-2' };
  const subscription = { id: 'subscription-2', userId: 'member-2', branchId: family.branchId, membershipPlanId: 'plan-1', status: subscriptionStatus, endDate: validUntil };
  const models = {
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMember: { findOne: jest.fn(async () => member) },
    FamilyMemberConsent: { findOne: jest.fn(async () => consent) },
    MemberSubscription: { findOne: jest.fn(async () => subscription) },
    Branch: { findOne: jest.fn(async () => ({ id: 'branch-1', branchName: 'Central' })) },
    MembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', name: 'Family Plan' })) },
  };
  return { user: { id: callerId }, grants, tenantDb: { models, organizationId: 'org-1' }, headers: {} };
};

beforeEach(() => jest.clearAllMocks());

describe('NEW-434 per-member rotating QR and print card', () => {
  test('returns the existing rotating QR response shape for the member’s own active subscription', async () => {
    const req = makeReq({ callerId: 'member-2' });
    await expect(familyQr.getMemberQr(req, 'family-1', 'family-member-2')).resolves.toEqual({ qrToken: 'rotating-token', qrCode: 'rotating-token', expiresIn: 60 });
    expect(qrUtils.generateAttendanceQrToken).toHaveBeenCalledWith({ subscriptionId: 'subscription-2', userId: 'member-2', organizationId: 'org-1', branchId: 'branch-1' });
    expect(audit.record).not.toHaveBeenCalled();
  });

  test('allows the primary to fetch only a phone-less desk-consented active member token and audits the fetch', async () => {
    const req = makeReq({ callerId: 'member-1', memberState: 'DESK_CONSENTED', consent: { confirmationNote: 'Consent recorded at reception.' } });
    await expect(familyQr.getMemberQr(req, 'family-1', 'family-member-2')).resolves.toEqual({ qrToken: 'rotating-token', qrCode: 'rotating-token', expiresIn: 60 });
    expect(User.findByPk).toHaveBeenCalledWith('member-2', { attributes: ['id', 'contactless', 'phone'] });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ userId: 'member-1', branchId: 'branch-1' }), expect.objectContaining({ action: 'families.member.qr.view', targetId: 'family-member-2' }));
  });

  test('does not let another family member or a primary without recorded consent fetch the token', async () => {
    const unrelated = makeReq({ callerId: 'unrelated-member' });
    await expect(familyQr.getMemberQr(unrelated, 'family-1', 'family-member-2')).rejects.toMatchObject({ statusCode: 404, code: 'family_member_not_found' });
    const noConsent = makeReq({ callerId: 'member-1', memberState: 'DESK_CONSENTED' });
    await expect(familyQr.getMemberQr(noConsent, 'family-1', 'family-member-2')).rejects.toMatchObject({ statusCode: 403, code: 'desk_consent_required' });
    expect(qrUtils.generateAttendanceQrToken).not.toHaveBeenCalled();
  });

  test('refuses inactive subscriptions and does not issue a token', async () => {
    const req = makeReq({ callerId: 'member-2', subscriptionStatus: 'FROZEN' });
    await expect(familyQr.getMemberQr(req, 'family-1', 'family-member-2')).rejects.toMatchObject({ statusCode: 409, code: 'qr_member_inactive' });
    expect(qrUtils.generateAttendanceQrToken).not.toHaveBeenCalled();
  });

  test.each(['DECLINED', 'REMOVED', 'REPLACED', 'EXPIRED'])('stale %s roster rows cannot use an old QR link', async (memberState) => {
    const req = makeReq({ callerId: 'member-2', memberState });
    await expect(familyQr.getMemberQr(req, 'family-1', 'family-member-2')).rejects.toMatchObject({ statusCode: 404, code: 'family_member_not_found' });
    expect(qrUtils.generateAttendanceQrToken).not.toHaveBeenCalled();
  });

  test('returns a QR-free printable desk card using the NEW-424 member code', async () => {
    const req = makeReq({ callerId: 'staff-1' });
    const card = await familyQr.getPrintCard(req, 'family-1', 'family-member-2');
    expect(card).toEqual({ memberId: 'member-2', memberName: 'Phone-less Member', deskCode: 'M-123456', branchName: 'Central', planName: 'Family Plan', validUntil, generatedAt: expect.any(String) });
    expect(card).not.toHaveProperty('qrToken');
    expect(card).not.toHaveProperty('pin');
    expect(identityService.identityOf).toHaveBeenCalledWith(req.tenantDb, 'member-2');
  });
});
