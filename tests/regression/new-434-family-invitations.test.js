const familyInvitations = require('../../src/services/family-invitation.service');
const familyPurchase = require('../../src/services/family-purchase.service');

jest.mock('../../src/models/platform', () => ({
  UserFamilyTenantLink: { bulkCreate: jest.fn(async () => []) },
  User: {
    findOne: jest.fn(),
    findByPk: jest.fn(),
    findAll: jest.fn(),
    sequelize: {
      where: jest.fn(() => ({})),
      fn: jest.fn(() => ({})),
      col: jest.fn(() => ({})),
    },
  },
}));
jest.mock('../../src/services/notifications.service', () => ({ createNotification: jest.fn(async () => ({})) }));
jest.mock('../../src/services/email.service', () => ({
  sendFamilyInvitationEmail: jest.fn(async () => true),
  sendFamilyInvitationUpdateEmail: jest.fn(async () => true),
}));
jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: jest.fn(async () => true) }));
jest.mock('../../src/services/user.service', () => ({ createMember: jest.fn(async () => ({ id: 'contactless-member-1' })) }));

const { User } = require('../../src/models/platform');
const tx = { LOCK: { UPDATE: 1 } };
const mockTransaction = (sequelize) => { sequelize.transaction.mockImplementation((callback) => callback(tx)); };
const request = (models, user = { id: 'payer-1', fullName: 'Payer One' }) => ({
  tenantDb: { models, sequelize: models.sequelize, organizationId: 'org-1' },
  user,
});

beforeEach(() => jest.clearAllMocks());

describe('NEW-434 signed family list cursors', () => {
  const { encodeFamilyListCursor, decodeFamilyListCursor } = familyInvitations.__test;
  const row = {
    createdAt: '2026-12-01T12:00:00.000Z',
    organizationId: '11111111-1111-4111-8111-111111111111',
    id: '22222222-2222-4222-8222-222222222222',
  };
  const scope = { userId: 'user-1', listType: 'families', now: 1_800_000_000_000 };

  beforeAll(() => { process.env.JWT_SECRET = 'new434-cursor-test-secret-do-not-use-in-production'; });

  test('accepts a valid signed cursor and rejects tampering, truncation, user/list replay and expiry with 422', () => {
    const cursor = encodeFamilyListCursor(row, scope);
    expect(decodeFamilyListCursor(cursor, scope)).toMatchObject({
      organizationId: row.organizationId,
      id: row.id,
      createdAt: new Date(row.createdAt),
    });
    const [payload, signature] = cursor.split('.');
    const tampered = `${payload}.${signature.slice(0, -1)}${signature.endsWith('A') ? 'B' : 'A'}`;
    for (const invalid of [
      tampered,
      cursor.slice(0, -5),
    ]) {
      expect(() => decodeFamilyListCursor(invalid, scope)).toThrow(expect.objectContaining({
        statusCode: 422, code: 'family_cursor_invalid',
      }));
    }
    expect(() => decodeFamilyListCursor(cursor, { ...scope, userId: 'user-2' })).toThrow(expect.objectContaining({
      statusCode: 422, code: 'family_cursor_invalid',
    }));
    expect(() => decodeFamilyListCursor(cursor, { ...scope, listType: 'invitations' })).toThrow(expect.objectContaining({
      statusCode: 422, code: 'family_cursor_invalid',
    }));
    expect(() => decodeFamilyListCursor(cursor, { ...scope, now: scope.now + 15 * 60 * 1000 + 1 })).toThrow(expect.objectContaining({
      statusCode: 422, code: 'family_cursor_invalid',
    }));
  });

  test('returns family_cursor_invalid in the standard error response body for an invalid cursor', async () => {
    for (const cursor of ['malformed-cursor', '', '   ']) {
      const req = { headers: {}, user: { id: scope.userId }, query: { cursor }, familyTenantDbs: [] };
      const error = await familyInvitations.listFamilies(req).then(() => null, (caught) => caught);
      const res = { req, locals: {}, status: jest.fn(() => res), json: jest.fn() };
      require('../../src/middleware/errorHandler')(error, req, res, jest.fn());

      expect(res.status).toHaveBeenCalledWith(422);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        success: false,
        code: 'family_cursor_invalid',
        error: expect.objectContaining({ code: 'family_cursor_invalid' }),
      }));
    }
  });

  test('an absent cursor returns the first page', async () => {
    const req = { headers: {}, user: { id: scope.userId }, query: {}, familyTenantDbs: [] };
    await expect(familyInvitations.listFamilies(req)).resolves.toMatchObject({
      families: [], page: 1, hasMore: false, nextCursor: null, cursorMode: false,
    });
  });

  test('caps tenant fan-out for both family lists at 20 gyms', async () => {
    const req = { user: { id: 'user-1' }, query: {}, familyTenantDbs: Array.from({ length: 21 }, () => ({})) };
    await expect(familyInvitations.listFamilies(req)).rejects.toMatchObject({
      statusCode: 503, code: 'family_tenant_limit_exceeded',
    });
    await expect(familyInvitations.listInvitations(req)).rejects.toMatchObject({
      statusCode: 503, code: 'family_tenant_limit_exceeded',
    });
  });
});

describe('NEW-434 conditional invitation expiration', () => {
  test('does not update the member or record an event when the conditional invitation update changes zero rows', async () => {
    const now = new Date('2026-12-24T12:00:00.000Z');
    const invitation = { id: 'invitation-1', status: 'INVITED', expiresAt: new Date(now.getTime() - 1), invitedByUserId: 'inviter-1', familySubscriptionId: 'family-1' };
    const member = { id: 'member-1', update: jest.fn() };
    const tenantDb = { models: {
      FamilyInvitation: { update: jest.fn(async () => [0]) },
      FamilyRosterEvent: { create: jest.fn() },
    } };

    await expect(familyInvitations.__test.expireInvitation(tenantDb, invitation, member, now, {})).resolves.toBe(false);
    expect(tenantDb.models.FamilyInvitation.update).toHaveBeenCalledWith({ status: 'EXPIRED' }, expect.objectContaining({
      where: expect.objectContaining({ id: invitation.id, status: 'INVITED', expiresAt: expect.any(Object) }),
    }));
    expect(member.update).not.toHaveBeenCalled();
    expect(tenantDb.models.FamilyRosterEvent.create).not.toHaveBeenCalled();
  });
});

describe('NEW-434 invitation agreement', () => {
  test('rejects relationship values outside the family relationship enum with 422', async () => {
    await expect(familyInvitations.invite(request({}), 'family-1', {
      slotNumber: 2, email: 'member@example.test', relationship: 'ROOMMATE',
    })).rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
    await expect(familyInvitations.addDeskMember(request({}), 'family-1', {
      slotNumber: 2, relationship: 'ROOMMATE', contactlessMember: { fullName: 'No Contact', noContact: true },
      deskConsent: { confirmed: true, note: 'Member consented at front desk' },
    })).rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
  });

  test('creates an unpaid draft with the payer in an accepted primary slot', async () => {
    const primary = { id: 'member-primary' };
    const family = { id: 'family-1', status: 'PENDING' };
    const models = {
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', pricingOptionId: 'option-1' })) },
      FamilySubscription: { findOne: jest.fn(async () => null), create: jest.fn(async () => family) },
      FamilyMember: { create: jest.fn(async () => primary) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      Branch: { findOne: jest.fn(async () => ({ id: 'branch-1', businessId: 'business-1' })) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);

    await expect(familyInvitations.createDraft(request(models), { familyPlanId: 'plan-1', branchId: 'branch-1' }))
      .resolves.toEqual({ familyId: 'family-1', state: 'PENDING', businessId: 'business-1', branchId: 'branch-1', primaryMember: { familyMemberId: 'member-primary', slotNumber: 1, state: 'ACCEPTED' } });
    expect(models.FamilySubscription.create).toHaveBeenCalledWith(expect.objectContaining({ primaryUserId: 'payer-1', status: 'PENDING' }), { transaction: tx });
  });

  test('limits the caller to one unpaid family draft per branch', async () => {
    const models = {
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', pricingOptionId: 'option-1' })) },
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'existing-family' })), create: jest.fn() },
      Branch: { findOne: jest.fn(async () => ({ id: 'branch-1' })) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);

    await expect(familyInvitations.createDraft(request(models), { familyPlanId: 'plan-1', branchId: 'branch-1' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'family_draft_already_exists' });
    expect(models.FamilySubscription.create).not.toHaveBeenCalled();
  });

  test('blocks an invite when an existing membership overlaps', async () => {
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'PENDING', branchId: 'branch-1', familyPlanId: 'plan-1', paymentId: null })) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', maxMembers: 4 })) },
      MemberSubscription: { findOne: jest.fn(async () => ({ id: 'existing-subscription' })) },
      sequelize: { transaction: jest.fn() },
    };
    User.findAll.mockResolvedValue([{ id: 'invitee-1', email: 'verified@example.test' }]);

    await expect(familyInvitations.invite(request(models), 'family-1', { slotNumber: 2, email: 'VERIFIED@example.test', relationship: 'SPOUSE' }))
      .rejects.toMatchObject({ statusCode: 409, code: 'member_subscription_exists' });
    expect(models.FamilySubscription.sequelize).toBeUndefined();
  });

  test('allows the payer to invite a verified account into an active family slot', async () => {
    const member = { id: 'member-2' };
    const invitation = { id: 'invite-2', expiresAt: new Date(Date.now() + 7 * 86400000) };
    const family = { id: 'family-1', status: 'ACTIVE', branchId: 'branch-1', familyPlanId: 'plan-1', paymentId: 'payment-1', primaryUserId: 'payer-1', payerUserId: 'payer-1' };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', maxMembers: 4, pricingOptionId: 'option-1' })), findByPk: jest.fn(async () => ({ name: 'Family Plan' })) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
      FamilyMember: { findOne: jest.fn(async () => null), create: jest.fn(async () => member) },
      FamilyInvitation: { create: jest.fn(async () => invitation) },
      MemberSubscription: { findOne: jest.fn(async () => null) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);
    User.findAll.mockResolvedValue([{ id: 'invitee-1', email: 'verified@example.test' }]);
    User.findByPk.mockResolvedValue({ fullName: 'Payer One' });

    await expect(familyInvitations.invite(request(models), family.id, { slotNumber: 2, email: 'verified@example.test', relationship: 'SPOUSE' }))
      .resolves.toMatchObject({ invitationId: 'invite-2', state: 'INVITED' });
    expect(models.FamilyMember.create).toHaveBeenCalledWith(expect.objectContaining({ familySubscriptionId: family.id, userId: 'invitee-1', state: 'INVITED' }), { transaction: tx });
  });

  test('accepts only a matching recipient and transitions the slot once', async () => {
    const invitation = { id: 'invite-1', familySubscriptionId: 'family-1', familyMemberId: 'member-2', status: 'INVITED', expiresAt: new Date(Date.now() + 60000), update: jest.fn(async function (v) { Object.assign(this, v); }) };
    const member = { id: 'member-2', state: 'INVITED', update: jest.fn(async function (v) { Object.assign(this, v); }) };
    const family = { id: 'family-1', status: 'PENDING', paymentId: null, primaryUserId: 'payer-1', familyPlanId: 'plan-1' };
    const models = {
      FamilyInvitation: { findOne: jest.fn(async () => invitation) },
      FamilyMember: { findOne: jest.fn(async () => member) },
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMembershipPlan: { findByPk: jest.fn(async () => ({ name: 'Family Plan' })) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);
    User.findByPk.mockResolvedValue({ fullName: 'Payer One' });

    await expect(familyInvitations.decide(request(models, { id: 'invitee-1', fullName: 'Invitee' }), 'invite-1', 'accept'))
      .resolves.toEqual({ familyId: 'family-1', familyMemberId: 'member-2', state: 'ACCEPTED' });
    expect(models.FamilyInvitation.findOne).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'invite-1', recipientUserId: 'invitee-1' } }));
    expect(invitation.status).toBe('ACCEPTED');
    expect(member.state).toBe('ACCEPTED');
    expect(member.acceptedAt).toBeInstanceOf(Date);
  });

  test('allows an invitee to accept an active-family invitation', async () => {
    const invitation = { id: 'invite-active', familySubscriptionId: 'family-1', familyMemberId: 'member-2', status: 'INVITED', expiresAt: new Date(Date.now() + 60000), update: jest.fn(async function (v) { Object.assign(this, v); }) };
    const member = { id: 'member-2', state: 'INVITED', update: jest.fn(async function (v) { Object.assign(this, v); }) };
    const family = { id: 'family-1', status: 'ACTIVE', paymentId: 'payment-1', primaryUserId: 'payer-1', familyPlanId: 'plan-1' };
    const models = {
      FamilyInvitation: { findOne: jest.fn(async () => invitation) },
      FamilyMember: { findOne: jest.fn(async () => member) },
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMembershipPlan: { findByPk: jest.fn(async () => ({ name: 'Family Plan' })) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);
    User.findByPk.mockResolvedValue({ fullName: 'Payer One' });

    await expect(familyInvitations.decide(request(models, { id: 'invitee-1', fullName: 'Invitee' }), 'invite-active', 'accept'))
      .resolves.toEqual({ familyId: 'family-1', familyMemberId: 'member-2', state: 'ACCEPTED' });
    expect(member.state).toBe('ACCEPTED');
  });

  test('adds a contactless member to an active family only with desk consent', async () => {
    const target = { id: 'family-member-2', update: jest.fn(async function (value) { Object.assign(this, value); }) };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE', branchId: 'branch-1', familyPlanId: 'plan-1', paymentId: 'payment-1' })) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', maxMembers: 4, pricingOptionId: 'option-1' })) },
      FamilyMember: { findOne: jest.fn(async () => null), create: jest.fn(async () => target) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      FamilyMemberConsent: { create: jest.fn(async () => ({ id: 'consent-1' })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);

    await expect(familyInvitations.addDeskMember(request(models), 'family-1', {
      branchId: 'branch-1', slotNumber: 2, relationship: 'CHILD',
      contactlessMember: { fullName: 'No Contact', noContact: true },
      deskConsent: { confirmed: true, note: 'Confirmed in person at desk' },
    })).resolves.toMatchObject({ familyMemberId: target.id, memberId: 'contactless-member-1', slotNumber: 2, state: 'DESK_CONSENTED' });
    expect(models.FamilyMemberConsent.create).toHaveBeenCalledWith(expect.objectContaining({ familySubscriptionId: 'family-1', familyMemberId: target.id, contactlessMemberId: 'contactless-member-1' }), { transaction: tx });
    expect(target.state).toBe('DESK_CONSENTED');
  });

  test('repeating the same desk-consent request for an occupied slot returns 409 without another identity', async () => {
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE', branchId: 'branch-1', familyPlanId: 'plan-1', paymentId: 'payment-1' })) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', maxMembers: 4, pricingOptionId: 'option-1' })) },
      FamilyMember: { findOne: jest.fn(async () => ({ id: 'family-member-2', state: 'DESK_CONSENTED', contactlessMemberId: 'contactless-member-1' })) },
    };
    const createMember = require('../../src/services/user.service').createMember;
    const repeatedRequest = {
      branchId: 'branch-1', slotNumber: 2, relationship: 'CHILD',
      contactlessMember: { fullName: 'No Contact', noContact: true },
      deskConsent: { confirmed: true, note: 'Confirmed in person at desk' },
    };

    await expect(familyInvitations.addDeskMember(request(models), 'family-1', repeatedRequest))
      .rejects.toMatchObject({ statusCode: 409, code: 'family_slot_occupied' });
    expect(createMember).not.toHaveBeenCalled();
  });

  test('quote returns all non-ready slots without accepting client-supplied identities', async () => {
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', familyPlanId: 'plan-1', branchId: 'branch-1' })) },
      FamilyMember: { findAll: jest.fn(async () => [
        { id: 'primary', slotNumber: 1, userId: 'payer-1', state: 'ACCEPTED' },
        { id: 'invitee', slotNumber: 3, userId: 'invitee-1', state: 'INVITED' },
        { id: 'declined', slotNumber: 4, userId: 'invitee-2', state: 'DECLINED' },
      ]) },
    };

    await expect(familyPurchase.quote(request(models), { familyId: 'family-1', initialMembers: [{ userId: 'attacker' }] }))
      .rejects.toMatchObject({ statusCode: 409, code: 'family_members_not_ready', data: { slots: [{ slotNumber: 3, state: 'INVITED' }, { slotNumber: 4, state: 'DECLINED' }] } });
  });

  test('desk addition requires true consent and records staff, timestamp, note, and audit event', async () => {
    const target = { id: 'family-member-2', update: jest.fn(async function (v) { Object.assign(this, v); }) };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'PENDING', paymentId: null, branchId: 'branch-1', familyPlanId: 'plan-1' })) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'plan-1', status: 'ACTIVE', maxMembers: 4, pricingOptionId: 'option-1' })) },
      FamilyMember: { findOne: jest.fn(async () => null), create: jest.fn(async () => target) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      FamilyMemberConsent: { create: jest.fn(async () => ({ id: 'consent-1' })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);
    const createMember = jest.spyOn(require('../../src/services/user.service'), 'createMember').mockResolvedValue({ id: 'contactless-user', devicePin: 123456 });
    const req = request(models, { id: 'staff-1' });
    const payload = {
      branchId: 'branch-1', slotNumber: 2, relationship: 'CHILD',
      contactlessMember: { fullName: 'Desk Member', noContact: true },
      deskConsent: { confirmed: true, note: 'Guardian agreed in person.' },
    };
    await expect(familyInvitations.addDeskMember(req, 'family-1', payload)).resolves.toEqual({
      familyMemberId: 'family-member-2', memberId: 'contactless-user', slotNumber: 2, state: 'DESK_CONSENTED',
    });
    expect(createMember).toHaveBeenCalledWith(expect.objectContaining({ fullName: 'Desk Member', noContact: true }), req.tenantDb);
    expect(models.FamilyMemberConsent.create).toHaveBeenCalledWith(expect.objectContaining({
      contactlessMemberId: 'contactless-user', confirmedByUserId: 'staff-1', confirmationNote: payload.deskConsent.note,
    }), { transaction: tx });
    expect(models.FamilyRosterEvent.create).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: 'staff-1', action: 'DESK_CONSENTED', consentId: 'consent-1' }), { transaction: tx });
    createMember.mockRestore();
  });

  test('desk addition rejects short or unconfirmed consent before creating an account', async () => {
    const models = { FamilySubscription: { findOne: jest.fn() }, sequelize: { transaction: jest.fn() } };
    const createMember = jest.spyOn(require('../../src/services/user.service'), 'createMember');
    await expect(familyInvitations.addDeskMember(request(models), 'family-1', { deskConsent: { confirmed: false, note: 'Too short' } }))
      .rejects.toMatchObject({ statusCode: 422, code: 'consent_required' });
    expect(createMember).not.toHaveBeenCalled();
    createMember.mockRestore();
  });

  test('remove locks family, member, then invitation', async () => {
    const lockTrace = [];
    const family = { id: 'family-1', primaryUserId: 'payer-1', status: 'PENDING', paymentId: null, branchId: 'branch-1', familyPlanId: 'plan-1' };
    const member = { id: 'member-2', familySubscriptionId: family.id, state: 'INVITED', update: jest.fn(async function (values) { Object.assign(this, values); }) };
    const invitation = { id: 'invite-1', familySubscriptionId: family.id, familyMemberId: member.id, status: 'INVITED', recipientUserId: 'invitee-1', invitedByUserId: 'payer-1', update: jest.fn(async function (values) { Object.assign(this, values); }) };
    const models = {
      FamilySubscription: { findOne: jest.fn(async (options) => { if (options.lock) lockTrace.push('family'); return family; }) },
      FamilyMember: { findOne: jest.fn(async (options) => { if (options.lock) lockTrace.push('member'); return member; }) },
      FamilyInvitation: { findOne: jest.fn(async (options) => { if (options.lock) lockTrace.push('invitation'); return invitation; }) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      Branch: { findByPk: jest.fn(async () => ({ businessId: 'business-1' })) },
      FamilyMembershipPlan: { findByPk: jest.fn(async () => ({ name: 'Family Plan' })) },
      sequelize: { transaction: jest.fn() },
    };
    mockTransaction(models.sequelize);

    await expect(familyInvitations.remove(request(models), family.id, invitation.id)).resolves.toEqual({ state: 'REMOVED' });
    expect(lockTrace).toEqual(['family', 'member', 'invitation']);
  });
});
