jest.mock('../../src/services/approval.service', () => ({ perform: jest.fn() }));
jest.mock('../../src/services/family-staff.service', () => ({ checkout: jest.fn(async () => ({ payment: { id: 'payment-1' }, invoice: { id: 'invoice-1' } })) }));
jest.mock('../../src/services/family-members.service', () => ({ applyAddMember: jest.fn(async () => ({ familyId: 'family-1', memberSubscription: { id: 'subscription-1' }, payment: { id: 'payment-add-1' } })) }));
jest.mock('../../src/services/user.service', () => ({ createMember: jest.fn(async () => ({ id: 'active-desk-member-1' })) }));
jest.mock('../../src/services/membership-audience.service', () => ({ assertAudience: jest.fn(async () => true) }));

const actionsController = require('../../src/controllers/actions.controller');
const approvalService = require('../../src/services/approval.service');
const familyStaff = require('../../src/services/family-staff.service');
const familyMembers = require('../../src/services/family-members.service');
const commands = require('../../src/services/commands');

const response = () => ({
  statusCode: null, body: null,
  status(code) { this.statusCode = code; return this; },
  json(value) { this.body = value; return this; },
});

describe('NEW-434 family quote staff apply/request action', () => {
  test('members.create validates a current branch quote and executes through the same family checkout service', async () => {
    const cmd = commands.get('members.create');
    const ctx = {
      userId: 'staff-1', branchId: 'branch-1', tenantDb: { models: {
        MembershipPriceQuote: { findOne: jest.fn(async () => ({ pricingSnapshot: { familyId: 'family-1' } })) },
        FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1' })) },
      } }, grants: { has: () => true },
    };
    const payload = { familyQuoteId: 'quote-1' };
    await expect(cmd.validate(ctx, payload)).resolves.toBeUndefined();
    await expect(cmd.execute(ctx, payload)).resolves.toMatchObject({ id: 'payment-1' });
    expect(familyStaff.checkout).toHaveBeenCalledWith(expect.objectContaining({ branchId: 'branch-1', user: { id: 'staff-1' } }), expect.objectContaining({ quoteId: 'quote-1' }));
  });

  test('members.create supports a family member-add quote through the request/direct tier path', async () => {
    const cmd = commands.get('members.create');
    const ctx = {
      userId: 'staff-1', branchId: 'branch-1', tenantDb: { models: {
        MembershipPriceQuote: { findOne: jest.fn(async () => ({ pricingSnapshot: { operation: 'FAMILY_MEMBER_ADD', familyId: 'family-1' } })) },
        FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE' })) },
      } }, grants: { has: () => true },
    };
    const payload = { familyMemberAddQuoteId: 'quote-add-1' };
    await expect(cmd.validate(ctx, payload)).resolves.toBeUndefined();
    await expect(cmd.execute(ctx, payload)).resolves.toMatchObject({ id: 'payment-add-1' });
    expect(familyMembers.applyAddMember).toHaveBeenCalledWith(expect.objectContaining({ user: { id: 'staff-1' } }), 'family-1', expect.objectContaining({ quoteId: 'quote-add-1' }), { approvedRequest: true });
  });

  test('members.create supports an active-family replacement quote with a required reason', async () => {
    const cmd = commands.get('members.create');
    const ctx = {
      userId: 'staff-1', branchId: 'branch-1', tenantDb: { models: {
        MembershipPriceQuote: { findOne: jest.fn(async () => ({ pricingSnapshot: { operation: 'FAMILY_MEMBER_REPLACE', familyId: 'family-1' } })) },
        FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', status: 'ACTIVE' })) },
      } }, grants: { has: () => true },
    };
    const payload = { familyMemberReplaceQuoteId: 'quote-replace-1', reason: 'Replace the member at their request.' };
    await expect(cmd.validate(ctx, payload)).resolves.toBeUndefined();
    await expect(cmd.execute(ctx, payload)).resolves.toMatchObject({ id: 'payment-add-1' });
    expect(familyMembers.applyAddMember).toHaveBeenCalledWith(expect.objectContaining({ user: { id: 'staff-1' } }), 'family-1', expect.objectContaining({ quoteId: 'quote-replace-1', reason: payload.reason }), { approvedRequest: true });
    await expect(cmd.validate(ctx, { ...payload, reason: 'short' })).rejects.toMatchObject({ statusCode: 422, code: 'validation_failed' });
  });

  test('familyDraftId is the FamilySubscription.id for an active-family contactless request', async () => {
    const { Op } = require('sequelize');
    const target = { id: 'active-family-member-row', update: jest.fn(async function update(values) { Object.assign(this, values); }) };
    const family = { id: 'active-family-id', branchId: 'branch-1', status: 'ACTIVE', familyPlanId: 'family-plan-1' };
    const tx = { LOCK: { UPDATE: 1 } };
    const models = {
      FamilySubscription: { findOne: jest.fn(async () => family) },
      FamilyMembershipPlan: { findOne: jest.fn(async () => ({ id: 'family-plan-1', status: 'ACTIVE', maxMembers: 4, pricingOptionId: 'option-1' })) },
      FamilyMember: { findOne: jest.fn(async () => null), create: jest.fn(async () => target) },
      MembershipPricingOption: { findOne: jest.fn(async () => ({ id: 'option-1', membershipPlanId: 'membership-plan-1', membershipType: 'FAMILY', status: 'ACTIVE' })) },
      MembershipPlan: { findOne: jest.fn(async () => ({ id: 'membership-plan-1', status: 'ACTIVE', isDeactivated: false })) },
      FamilyMemberConsent: { create: jest.fn(async () => ({ id: 'desk-consent-1' })) },
      FamilyRosterEvent: { create: jest.fn(async () => ({})) },
      sequelize: { transaction: jest.fn(async (callback) => callback(tx)) },
    };
    const ctx = { userId: 'staff-1', requestedBy: 'staff-1', approvalId: 'approval-1', branchId: 'branch-1', tenantDb: { models, sequelize: models.sequelize }, grants: { has: () => true } };
    const payload = {
      familyDraftId: family.id, slotNumber: 2, relationship: 'CHILD', fullName: 'Desk Member', noContact: true,
      deskConsent: { confirmed: true, note: 'Confirmed at the active-family desk.' },
    };

    await expect(commands.get('members.create').validate(ctx, payload)).resolves.toBeUndefined();
    expect(models.FamilySubscription.findOne).toHaveBeenCalledWith({
      where: { id: family.id, branchId: ctx.branchId, status: { [Op.in]: ['PENDING', 'ACTIVE'] } }, order: [['id', 'ASC']],
    });
    await expect(commands.get('members.create').execute(ctx, payload)).resolves.toMatchObject({
      familyMemberId: target.id, memberId: 'active-desk-member-1', state: 'DESK_CONSENTED',
    });
    expect(models.FamilyMember.create).toHaveBeenCalledWith(expect.objectContaining({ familySubscriptionId: family.id, state: 'NEEDS_DESK_COMPLETION' }), { transaction: tx });
  });

  test.each([
    [{ status: 'EXECUTED', result: { payment: { id: 'p1' } } }, 200, { status: 'EXECUTED', requestId: null, result: { payment: { id: 'p1' } } }],
    [{ status: 'PENDING', request: { id: 'request-1', summary: 'private details', duplicate: true } }, 202, { status: 'PENDING', requestId: 'request-1' }],
  ])('returns the contracted family action status shape', async (outcome, expectedCode, expectedData) => {
    approvalService.perform.mockResolvedValue(outcome);
    const res = response();
    const req = {
      params: { actionKey: 'members.create' }, body: { branchId: 'branch-1', payload: { familyQuoteId: 'quote-1' } }, headers: {},
      user: { id: 'staff-1' }, tenantDb: {}, organizationId: 'org-1', branchId: 'branch-1',
      grants: { roleKeys: [] },
    };
    await actionsController.perform(req, res, (err) => { throw err; });
    expect(res.statusCode).toBe(expectedCode);
    expect(res.body.data).toEqual(expectedData);
  });

  test.each([
    [{ familyMemberAddQuoteId: 'quote-add-1' }, 'request-add-1'],
    [{ familyDraftId: 'family-draft-1', slotNumber: 2, relationship: 'CHILD', fullName: 'Desk Member', noContact: true, deskConsent: { confirmed: true, note: 'Confirmed at the desk.' } }, 'request-desk-1'],
  ])('returns the minimal pending response for family member request payload %j', async (payload, requestId) => {
    approvalService.perform.mockResolvedValue({ status: 'PENDING', request: { id: requestId, summary: 'private details' }, duplicate: true });
    const res = response();
    const req = {
      params: { actionKey: 'members.create' }, body: { branchId: 'branch-1', payload }, headers: {},
      user: { id: 'staff-1' }, tenantDb: {}, organizationId: 'org-1', branchId: 'branch-1', grants: { roleKeys: [] },
    };
    await actionsController.perform(req, res, (err) => { throw err; });
    expect(res.statusCode).toBe(202);
    expect(res.body.data).toEqual({ status: 'PENDING', requestId });
  });
});
