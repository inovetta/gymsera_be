jest.mock('../../src/services/payment.service', () => ({ listInvoices: jest.fn(async () => ({ invoices: [], pagination: {} })) }));
jest.mock('../../src/services/access.service', () => ({ resolve: jest.fn(async () => ({ genderScope: 'BOTH' })) }));
jest.mock('../../src/utils/branchAccess.utils', () => ({
  hasBranchAccess: jest.fn(async () => false),
  branchIdsWithPermission: jest.fn(async () => ['branch-a']),
}));

const controller = require('../../src/controllers/payments.controller');
const paymentService = require('../../src/services/payment.service');

test('invoice list without branchId scopes staff to branches with invoices.view', async () => {
  const req = {
    query: {}, user: { id: 'staff-1', sub: 'staff-1', role: 'BRANCH_MANAGER', organizationId: 'org-1' },
    tenantDb: { organizationId: 'org-1' },
  };
  const res = { status() { return this; }, json() { return this; } };
  await controller.listInvoices(req, res, (err) => { throw err; });
  expect(paymentService.listInvoices).toHaveBeenCalledWith(req.tenantDb, 'staff-1', true, expect.objectContaining({ branchIds: ['branch-a'] }));
});
