jest.mock('../../src/utils/branchAccess.utils', () => ({ resolveBranchScope: jest.fn() }));
jest.mock('../../src/services/reports.service', () => ({ serviceRevenueReport: jest.fn() }));

const controller = require('../../src/controllers/reports.controller');
const reportsService = require('../../src/services/reports.service');
const { resolveBranchScope } = require('../../src/utils/branchAccess.utils');
const router = require('../../src/routes/host-reports.routes');

const makeResponse = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

describe('NEW-433 service report route', () => {
  beforeEach(() => jest.clearAllMocks());

  test('is mounted and resolves services.reports.view on the requested branch', async () => {
    resolveBranchScope.mockResolvedValue({ branchId: 'branch-1', branchIds: null });
    reportsService.serviceRevenueReport.mockResolvedValue({ branchId: 'branch-1', totals: { revenue: 10 } });
    const req = { query: { branchId: 'branch-1', from: '2027-01-01', to: '2027-01-31', groupBy: 'option' }, tenantDb: {} };
    const res = makeResponse();
    const next = jest.fn();

    await controller.serviceRevenueReport(req, res, next);

    expect(resolveBranchScope).toHaveBeenCalledWith(req, 'branch-1', 'services.reports.view', 'service reports');
    expect(reportsService.serviceRevenueReport).toHaveBeenCalledWith(req.tenantDb, {
      branchId: 'branch-1', from: '2027-01-01', to: '2027-01-31', groupBy: 'option',
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
    expect(router.stack.some((layer) => layer.route?.path === '/services' && layer.route.methods.get)).toBe(true);
  });

  test('requires one selected branch when caller has a multi-branch grant', async () => {
    resolveBranchScope.mockResolvedValue({ branchId: null, branchIds: ['branch-1', 'branch-2'] });
    const req = { query: {}, tenantDb: {} };
    const res = makeResponse();
    const next = jest.fn();

    await controller.serviceRevenueReport(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 422, code: 'branch_required' }));
    expect(reportsService.serviceRevenueReport).not.toHaveBeenCalled();
  });
});
