jest.mock('../../src/services/family-invitation.service', () => ({ addDeskMember: jest.fn(async () => ({ familyMemberId: 'member-row' })) }));
jest.mock('../../src/utils/branchAccess.utils', () => ({ hasAllBranches: jest.fn(async () => false) }));
jest.mock('../../src/services/access.service', () => ({
  resolve: jest.fn(async () => ({ has: (key) => key === 'members.create.direct', keys: () => ['members.create.direct'] })),
  ownerGrants: jest.fn(),
}));

const controller = require('../../src/controllers/family-invitations.controller');
const familyInvitations = require('../../src/services/family-invitation.service');
const accessService = require('../../src/services/access.service');

const response = () => ({
  statusCode: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; return this; },
});

test('contactless family add requires family.manage as well as direct member creation', async () => {
  const req = {
    params: { familyId: 'family-1' }, body: {}, user: { id: 'staff-1', organizationId: 'org-1' },
    tenantDb: { organizationId: 'org-1', models: { FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', branchId: 'branch-1' })) } } },
  };
  const res = response();
  let error;
  await controller.addDeskMember(req, res, (err) => { error = err; });
  expect(error).toMatchObject({ statusCode: 403, code: 'permission_denied' });
  expect(familyInvitations.addDeskMember).not.toHaveBeenCalled();
});

test('contactless family add proceeds when both permissions exist', async () => {
  accessService.resolve.mockResolvedValueOnce({ has: () => true, keys: () => ['family.manage', 'members.create.direct'] });
  const req = {
    params: { familyId: 'family-1' }, body: {}, user: { id: 'staff-1', organizationId: 'org-1' },
    tenantDb: { organizationId: 'org-1', models: { FamilySubscription: { findOne: jest.fn(async () => ({ id: 'family-1', branchId: 'branch-1' })) } } },
  };
  const res = response();
  await controller.addDeskMember(req, res, (err) => { throw err; });
  expect(res.statusCode).toBe(201);
  expect(familyInvitations.addDeskMember).toHaveBeenCalledWith(req, 'family-1', { branchId: 'branch-1' }, 'staff-1');
});
