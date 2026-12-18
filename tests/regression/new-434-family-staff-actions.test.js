jest.mock('../../src/services/approval.service', () => ({ perform: jest.fn() }));
jest.mock('../../src/services/family-staff.service', () => ({ checkout: jest.fn(async () => ({ payment: { id: 'payment-1' }, invoice: { id: 'invoice-1' } })) }));
jest.mock('../../src/services/family-members.service', () => ({ applyAddMember: jest.fn(async () => ({ familyId: 'family-1', memberSubscription: { id: 'subscription-1' }, payment: { id: 'payment-add-1' } })) }));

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
