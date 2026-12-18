const mockOwnerOfPin = jest.fn(async () => ({ memberId: 'contactless-user', retired: false }));
const mockAssertAudience = jest.fn(async () => true);
const mockAssertInScope = jest.fn(async () => true);
const mockAuditRecord = jest.fn(async () => null);
const mockUserFindByPk = jest.fn(async () => ({ id: 'contactless-user', fullName: 'Desk Member', contactless: true, loginDisabled: true, status: 'ACTIVE' }));

jest.mock('../../src/services/devices/device-identity.service', () => ({ ownerOfPin: (...args) => mockOwnerOfPin(...args) }));
jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: (...args) => mockAssertAudience(...args) }));
jest.mock('../../src/services/member-gender-scope.service', () => ({ assertInScope: (...args) => mockAssertInScope(...args) }));
jest.mock('../../src/services/audit.service', () => ({ record: (...args) => mockAuditRecord(...args) }));
jest.mock('../../src/models/platform', () => ({ User: { findByPk: (...args) => mockUserFindByPk(...args) } }));

const { completeDeskIdentity } = require('../../src/services/family-desk-identity.service');

const makeContext = ({ state = 'NEEDS_DESK_COMPLETION', contactlessMemberId = null } = {}) => {
  const family = { id: 'family-1', branchId: 'branch-1', familyPlanId: 'family-plan-1', status: 'ACTIVE' };
  const member = {
    id: 'family-member-2', familySubscriptionId: family.id, branchId: family.branchId, slotNumber: 2,
    relationship: 'CHILD', state, contactlessMemberId,
    update: jest.fn(async function update(values) { Object.assign(this, values); }),
  };
  const consent = { findOne: jest.fn(async () => (state === 'DESK_CONSENTED' ? { id: 'consent-existing' } : null)), create: jest.fn(async (value) => value) };
  const rosterEvents = { create: jest.fn(async (value) => value) };
  const models = {
    FamilySubscription: { findOne: jest.fn(async () => family) },
    FamilyMember: { findOne: jest.fn(async ({ where }) => (where.contactlessMemberId ? null : member)) },
    FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: family.familyPlanId, pricingOptionId: 'option-1' })) },
    MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1' })) },
    MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', audience: 'EVERYONE' })) },
    MemberSubscription: { findOne: jest.fn(async () => null) },
    FamilyMemberConsent: consent,
    FamilyRosterEvent: rosterEvents,
  };
  const req = {
    user: { id: 'staff-1' }, headers: {}, ip: '127.0.0.1', grants: { genderScope: 'BOTH' },
    tenantDb: { organizationId: 'org-1', models, sequelize: { transaction: (fn) => fn({ LOCK: { UPDATE: 'UPDATE' } }) } },
  };
  return { req, family, member, consent, rosterEvents };
};

describe('NEW-434 complete desk identity', () => {
  beforeEach(() => jest.clearAllMocks());

  const input = {
    identity: { memberCode: 'M-001234' },
    deskConsent: { method: 'IN_PERSON', scope: 'FAMILY_MEMBERSHIP', textVersion: 'family-v2', evidenceReference: 'desk-form-24' },
    fingerprintEnrollmentRequested: true,
  };

  test('links the NEW-424 contactless identity, records family consent, and leaves biometric enrollment separate', async () => {
    const ctx = makeContext();
    const result = await completeDeskIdentity(ctx.req, ctx.family.id, ctx.member.id, input);
    expect(result).toMatchObject({ familyId: ctx.family.id, familyMemberId: ctx.member.id, memberId: 'contactless-user', slotNumber: 2, state: 'DESK_CONSENTED', replayed: false, fingerprintEnrollment: { requested: true, separateBiometricConsentRequired: true, templateWritten: false } });
    expect(mockOwnerOfPin).toHaveBeenCalledWith(ctx.req.tenantDb, '001234');
    expect(mockAssertAudience).toHaveBeenCalledWith(ctx.req.tenantDb.models, expect.objectContaining({ audience: 'EVERYONE' }), 'contactless-user');
    expect(ctx.consent.create).toHaveBeenCalledWith(expect.objectContaining({
      familySubscriptionId: ctx.family.id, familyMemberId: ctx.member.id, contactlessMemberId: 'contactless-user',
      confirmedByUserId: 'staff-1', method: 'IN_PERSON', scope: 'FAMILY_MEMBERSHIP', consentTextVersionHash: expect.any(String),
      evidenceReference: 'desk-form-24',
    }), { transaction: expect.anything() });
    expect(ctx.member.update).toHaveBeenCalledWith(expect.objectContaining({ contactlessMemberId: 'contactless-user', state: 'DESK_CONSENTED' }), { transaction: expect.anything() });
    expect(ctx.rosterEvents.create).toHaveBeenCalledWith(expect.objectContaining({ action: 'DESK_IDENTITY_COMPLETED', priceImpactSnapshot: { fingerprintEnrollmentRequested: true, biometricConsentRecorded: false } }), { transaction: expect.anything() });
    expect(mockAuditRecord).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'family.desk_identity.completed' }));
  });

  test('replays an already consented matching identity without duplicating consent or audit', async () => {
    const ctx = makeContext({ state: 'DESK_CONSENTED', contactlessMemberId: 'contactless-user' });
    const result = await completeDeskIdentity(ctx.req, ctx.family.id, ctx.member.id, input);
    expect(result).toMatchObject({ state: 'DESK_CONSENTED', replayed: true });
    expect(ctx.consent.create).not.toHaveBeenCalled();
    expect(ctx.rosterEvents.create).not.toHaveBeenCalled();
  });

  test('rejects identity mismatch, retired codes and malformed consent without writes', async () => {
    const mismatch = makeContext({ contactlessMemberId: 'other-contactless-user' });
    await expect(completeDeskIdentity(mismatch.req, mismatch.family.id, mismatch.member.id, input)).rejects.toMatchObject({ statusCode: 409, code: 'contactless_identity_mismatch' });
    const retired = makeContext();
    mockOwnerOfPin.mockResolvedValueOnce({ memberId: 'contactless-user', retired: true });
    await expect(completeDeskIdentity(retired.req, retired.family.id, retired.member.id, input)).rejects.toMatchObject({ statusCode: 404, code: 'member_not_found' });
    const invalid = makeContext();
    await expect(completeDeskIdentity(invalid.req, invalid.family.id, invalid.member.id, { ...input, deskConsent: { ...input.deskConsent, scope: 'BIOMETRICS' } })).rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
    expect(invalid.consent.create).not.toHaveBeenCalled();
  });

  test('rejects an identity with another active membership at the same branch', async () => {
    const ctx = makeContext();
    ctx.req.tenantDb.models.MemberSubscription.findOne.mockResolvedValue({ id: 'other-active-subscription' });
    await expect(completeDeskIdentity(ctx.req, ctx.family.id, ctx.member.id, input)).rejects.toMatchObject({ statusCode: 409, code: 'member_subscription_exists' });
    expect(ctx.consent.create).not.toHaveBeenCalled();
  });

  test('registers only the documented body keys behind family management and direct member creation access', () => {
    const fs = require('fs');
    const source = fs.readFileSync(require.resolve('../../src/routes/host-families.routes'), 'utf8');
    expect(source).toMatch(/router\.post\('\/families\/:familyId\/members\/:memberId\/complete-desk-identity', authenticate, tenantContext, validate\.allowBody\(\['identity', 'deskConsent', 'fingerprintEnrollmentRequested'\]\), familyDeskIdentityAccess, controller\.completeFamilyDeskIdentity\)/);
    expect(source).toMatch(/if \(!grants\.has\('family\.manage'\) \|\| !grants\.has\('members\.create\.direct'\)\)/);
  });
});
