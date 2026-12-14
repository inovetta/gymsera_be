const attendanceService = require('../services/attendance.service');
const accessService = require('../services/access.service');
const genderScope = require('../services/member-gender-scope.service');
const { sendSuccess, parsePagination, createError } = require('../utils/response.utils');
const { resolveBranchScope, hasBranchAccess, branchIdsWithPermission } = require('../utils/branchAccess.utils');

// NEW-367: where this caller may see member email and phone (null: everywhere).
const piiBranches = (req) => branchIdsWithPermission(req, 'members.pii.view');

// ── POST /attendance/device-notify ────────────────────────────────────────────
const deviceNotify = async (req, res, next) => {
  try {
    const log = await attendanceService.deviceNotify(req.tenantDb, req.body);
    return sendSuccess(res, { log }, 'Device event recorded', 201);
  } catch (err) {
    next(err);
  }
};

// ── POST /attendance/qr-scan ───────────────────────────────────────────────────
const qrScan = async (req, res, next) => {
  try {
    const log = await attendanceService.qrScan(req.tenantDb, req.body, {
      assertMemberScope: async (memberId, branchId) => {
        const grants = await accessService.resolve(
          req.tenantDb,
          req.user.organizationId || req.tenantDb.organizationId,
          req.user.id || req.user.sub,
          branchId,
        );
        return genderScope.assertInScope(req.tenantDb, { memberId, branchId, genderScope: grants.genderScope });
      },
    });
    return sendSuccess(res, { log }, 'Check-in recorded', 201);
  } catch (err) {
    next(err);
  }
};

// ── POST /attendance/manual ────────────────────────────────────────────────────
const manual = async (req, res, next) => {
  try {
    const grants = await accessService.resolve(
      req.tenantDb,
      req.user.organizationId || req.tenantDb.organizationId,
      req.user.id || req.user.sub,
      req.body.branchId,
    );
    await genderScope.assertInScope(req.tenantDb, {
      memberId: req.body.userId,
      branchId: req.body.branchId,
      genderScope: grants.genderScope,
    });
    const log = await attendanceService.manual(req.tenantDb, req.user.id, req.body);
    return sendSuccess(res, { log }, 'Check-in recorded', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /attendance — main list with filters ───────────────────────────────────
const list = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { branchId, date, userId } = req.query;
    const scope = await resolveBranchScope(req, branchId, 'checkins.view', 'check-ins');
    const genderWhere = await genderScope.whereForBranchGenderScopes(
      req.tenantDb,
      await genderScope.resolveBranchGenderScopes(req, scope),
    );

    const result = await attendanceService.list(req.tenantDb, {
      piiBranchIds: await piiBranches(req),
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      date:     date     || null,
      userId:   userId   || null,
      page,
      limit,
      offset,
      genderWhere,
    });

    return sendSuccess(res, { logs: result.logs }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /attendance/today ──────────────────────────────────────────────────────
const todayLogs = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { branchId } = req.query;
    const scope = await resolveBranchScope(req, branchId, 'checkins.view', 'check-ins');
    const genderWhere = await genderScope.whereForBranchGenderScopes(
      req.tenantDb,
      await genderScope.resolveBranchGenderScopes(req, scope),
    );

    const result = await attendanceService.today(req.tenantDb, {
      piiBranchIds: await piiBranches(req),
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      page,
      limit,
      offset,
      genderWhere,
    });

    return sendSuccess(res, { logs: result.logs }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /attendance/range ──────────────────────────────────────────────────────
const rangeLogs = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { from, to, branchId, userId } = req.query;
    const scope = await resolveBranchScope(req, branchId, 'checkins.view', 'check-ins');
    const genderWhere = await genderScope.whereForBranchGenderScopes(
      req.tenantDb,
      await genderScope.resolveBranchGenderScopes(req, scope),
    );

    const result = await attendanceService.range(req.tenantDb, {
      piiBranchIds: await piiBranches(req),
      from, to,
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      userId:   userId   || null,
      page,
      limit,
      offset,
      genderWhere,
    });

    return sendSuccess(res, { logs: result.logs }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

const memberHistory = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { branchId } = req.query;
    const scope = await resolveBranchScope(req, branchId, 'checkins.view', 'check-ins');
    const branchScopes = await genderScope.resolveBranchGenderScopes(req, scope);
    await genderScope.assertMemberInBranchGenderScopes(req.tenantDb, req.params.userId, branchScopes);
    const genderWhere = await genderScope.whereForBranchGenderScopes(req.tenantDb, branchScopes);
    const result = await attendanceService.memberHistory(req.tenantDb, req.params.userId, {
      piiBranchIds: await piiBranches(req),
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      page,
      limit,
      offset,
      genderWhere,
    });

    return sendSuccess(res, { logs: result.logs }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /attendance/report/:period ─────────────────────────────────────────────
const report = async (req, res, next) => {
  try {
    const { period } = req.params;
    const { branchId, year, month } = req.query;
    const scope = await resolveBranchScope(req, branchId, 'checkins.view', 'check-ins');
    const genderWhere = await genderScope.whereForBranchGenderScopes(
      req.tenantDb,
      await genderScope.resolveBranchGenderScopes(req, scope),
    );

    const result = await attendanceService.aggregateReport(req.tenantDb, period, {
      branchId: scope.branchId,
      branchIds: scope.branchIds,
      year,
      month,
      genderWhere,
    });

    return sendSuccess(res, result, 'Report generated');
  } catch (err) {
    next(err);
  }
};

// ── PATCH /attendance/:id/check-out ───────────────────────────────────────────
const checkOut = async (req, res, next) => {
  try {
    // NEW-51: the branch is the log's, not the request's, so it is checked here.
    const existing = await req.tenantDb.models.AttendanceLog.findByPk(req.params.id, { attributes: ['id', 'branchId', 'userId'] });
    if (!existing) throw createError('Attendance log not found', 404);
    const grants = await accessService.resolve(
      req.tenantDb,
      req.user.organizationId || req.tenantDb.organizationId,
      req.user.id || req.user.sub,
      existing.branchId,
    );
    await genderScope.assertInScope(req.tenantDb, {
      memberId: existing.userId,
      branchId: existing.branchId,
      genderScope: grants.genderScope,
    });
    if (!(await hasBranchAccess(req, existing.branchId, 'checkins.qr.scan'))) {
      throw createError('You do not have permission to check members out at this branch', 403);
    }
    const log = await attendanceService.checkOut(req.tenantDb, req.params.id);
    return sendSuccess(res, { log }, 'Check-out recorded');
  } catch (err) {
    next(err);
  }
};

module.exports = { deviceNotify, qrScan, manual, list, todayLogs, rangeLogs, memberHistory, report, checkOut };

