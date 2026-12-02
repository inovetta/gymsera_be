const committeeService = require('../services/committee.service');
const { sendSuccess } = require('../utils/response.utils');

const buildCtx = (req) => ({
  tenantDb: req.tenantDb,
  organizationId: req.organizationId || req.tenantDb?.organizationId,
  userId: req.user.id || req.user.sub,
  roleKey: (req.grants?.roleKeys || [])[0] || (req.user.isOwner ? 'OWNER' : null),
  branchId: null,
  req,
});

const listCommittees = async (req, res, next) => {
  try {
    const committees = await committeeService.listCommittees(req.tenantDb, {
      status: req.query.status,
    });
    return sendSuccess(res, { committees }, 'Committees retrieved');
  } catch (err) {
    return next(err);
  }
};

const createCommittee = async (req, res, next) => {
  try {
    const committee = await committeeService.createCommittee(buildCtx(req), req.body);
    return sendSuccess(res, { committee }, 'Committee created', 201);
  } catch (err) {
    return next(err);
  }
};

const getCommittee = async (req, res, next) => {
  try {
    const committee = await committeeService.getCommittee(req.tenantDb, req.params.committeeId);
    return sendSuccess(res, { committee }, 'Committee retrieved');
  } catch (err) {
    return next(err);
  }
};

const updateCommittee = async (req, res, next) => {
  try {
    const committee = await committeeService.updateCommittee(
      buildCtx(req),
      req.params.committeeId,
      req.body
    );
    return sendSuccess(res, { committee }, 'Committee updated');
  } catch (err) {
    return next(err);
  }
};

const archiveCommittee = async (req, res, next) => {
  try {
    const result = await committeeService.archiveCommittee(buildCtx(req), req.params.committeeId);
    return sendSuccess(res, result, 'Committee archived');
  } catch (err) {
    return next(err);
  }
};

const recordRoundPayment = async (req, res, next) => {
  try {
    const result = await committeeService.recordRoundPayment(
      buildCtx(req),
      req.params.committeeId,
      req.params.roundId,
      req.body
    );
    return sendSuccess(res, result, 'Committee payment recorded', 201);
  } catch (err) {
    return next(err);
  }
};

const updatePayment = async (req, res, next) => {
  try {
    const result = await committeeService.updatePayment(
      buildCtx(req),
      req.params.committeeId,
      req.params.paymentId,
      req.body
    );
    return sendSuccess(res, result, 'Committee payment updated');
  } catch (err) {
    return next(err);
  }
};

const deletePayment = async (req, res, next) => {
  try {
    const result = await committeeService.deletePayment(
      buildCtx(req),
      req.params.committeeId,
      req.params.paymentId
    );
    return sendSuccess(res, result, 'Committee payment removed');
  } catch (err) {
    return next(err);
  }
};

const recordPayout = async (req, res, next) => {
  try {
    const committee = await committeeService.recordPayout(
      buildCtx(req),
      req.params.committeeId,
      req.body
    );
    return sendSuccess(res, { committee }, 'Committee payout recorded');
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  listCommittees,
  createCommittee,
  getCommittee,
  updateCommittee,
  archiveCommittee,
  recordRoundPayment,
  updatePayment,
  deletePayment,
  recordPayout,
};

