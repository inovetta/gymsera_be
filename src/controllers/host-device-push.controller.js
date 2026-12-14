/**
 * Manual push, member device status, remote enrolment, live feed for a branch (ZKTeco spec §9,
 * §10.4, §10.5, §11). Permission checks are in the routes (host-device-push.routes.js); every
 * handler is tenant-scoped (req.tenantDb) and limited to req.permittedBranchIds when set.
 */
const push = require('../services/devices/device-push.service');
const screens = require('../services/devices/device-screens.service');
const { sendSuccess, createError } = require('../utils/response.utils');
const genderScope = require('../services/member-gender-scope.service');

const userIdOf = (req) => req.user?.id || req.user?.sub || null;
const roleKeyOf = (req) => (req.grants && req.grants.roleKeys && req.grants.roleKeys[0]) || null;
const ctxOf = (req) => ({ requestedBy: userIdOf(req), roleKey: roleKeyOf(req), req, permittedBranchIds: req.permittedBranchIds ?? null });
const ids = (v) => (Array.isArray(v) && v.length ? [...new Set(v)] : null);

const assertMemberInGenderScope = async (req, memberId) => {
  const branchScopes = await genderScope.resolveBranchGenderScopes(req, {
    branchIds: req.permittedBranchIds ?? null,
  });
  return genderScope.assertMemberInBranchGenderScopes(req.tenantDb, memberId, branchScopes);
};

const pushMember = async (req, res, next) => {
  try {
    await assertMemberInGenderScope(req, req.params.memberId);
    const data = await push.pushMember(req.tenantDb, { memberId: req.params.memberId, deviceIds: ids(req.body.deviceIds), ...ctxOf(req) });
    return sendSuccess(res, data, data.reused ? 'Already pushing this member.' : 'Pushing to the devices.', 202);
  } catch (err) {
    return next(err);
  }
};

const removeMember = async (req, res, next) => {
  try {
    await assertMemberInGenderScope(req, req.params.memberId);
    const data = await push.removeMember(req.tenantDb, { memberId: req.params.memberId, deviceIds: ids(req.body.deviceIds), ...ctxOf(req) });
    return sendSuccess(res, data, 'Removing the member from the devices.', 202);
  } catch (err) {
    return next(err);
  }
};

const memberDeviceStatus = async (req, res, next) => {
  try {
    await assertMemberInGenderScope(req, req.params.memberId);
    return sendSuccess(res, await push.memberDeviceStatus(req.tenantDb, { memberId: req.params.memberId, permittedBranchIds: req.permittedBranchIds ?? null }));
  } catch (err) {
    return next(err);
  }
};

const enroll = async (req, res, next) => {
  try {
    await assertMemberInGenderScope(req, req.params.memberId);
    const data = await push.requestEnroll(req.tenantDb, {
      memberId: req.params.memberId, deviceId: req.body.deviceId, type: req.body.type ?? 9, no: req.body.no ?? 0, ...ctxOf(req),
    });
    return sendSuccess(res, data, 'Ask the member to stand in front of the device.', 202);
  } catch (err) {
    return next(err);
  }
};

const requestStatus = async (req, res, next) => {
  try {
    const [request] = await req.tenantDb.sequelize.query(
      'SELECT member_id FROM device_push_requests WHERE id = ?',
      { replacements: [req.params.requestId], type: 'SELECT' },
    );
    if (request?.member_id) await assertMemberInGenderScope(req, request.member_id);
    return sendSuccess(res, await push.statusOf(req.tenantDb, req.params.requestId, { permittedBranchIds: req.permittedBranchIds ?? null }));
  } catch (err) {
    return next(err);
  }
};

/** 404 for a branch that is not this tenant's (before the permission check, which would pass for an owner). */
const loadBranch = async (req, _res, next) => {
  try {
    const [b] = await req.tenantDb.sequelize.query('SELECT id FROM branches WHERE id = ?', { replacements: [req.params.branchId], type: 'SELECT' });
    if (!b) return next(createError('Branch not found.', 404, 'branch_not_found'));
    return next();
  } catch (err) {
    return next(err);
  }
};

const pushBranch = async (req, res, next) => {
  try {
    const scopes = await genderScope.resolveBranchGenderScopes(req, { branchId: req.params.branchId });
    if (scopes !== null && scopes.some((entry) => entry.genderScope !== 'BOTH')) {
      throw createError('Branch-wide device push requires BOTH member gender scope.', 403, 'gender_scope_restricted');
    }
    const data = await push.pushDevices(req.tenantDb, { kind: 'branch', branchId: req.params.branchId, ...ctxOf(req), permittedBranchIds: null });
    return sendSuccess(res, data, data.reused ? 'Already pushing this branch.' : 'Pushing every pending change.', 202);
  } catch (err) {
    return next(err);
  }
};

const branchAccessEvents = async (req, res, next) => {
  try {
    const scopes = await genderScope.resolveBranchGenderScopes(req, { branchId: req.params.branchId });
    const memberIds = scopes === null ? null : [...await genderScope.visibleMemberIdsForBranch(req.tenantDb, req.params.branchId, scopes[0]?.genderScope)];
    const result = await screens.accessEvents(req.tenantDb, {
      branchId: req.params.branchId, afterId: req.query.afterId, limit: req.query.limit, memberIds,
    });
    return sendSuccess(res, result);
  } catch (err) {
    return next(err);
  }
};

module.exports = { pushMember, removeMember, memberDeviceStatus, enroll, requestStatus, loadBranch, pushBranch, branchAccessEvents };
