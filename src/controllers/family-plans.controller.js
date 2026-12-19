const service = require('../services/family-plan.service');
const { sendSuccess } = require('../utils/response.utils');

const list = async (req, res, next) => {
  try { return sendSuccess(res, { plans: await service.list(req, req.query) }); } catch (err) { return next(err); }
};
const create = async (req, res, next) => {
  try { return sendSuccess(res, { plan: await service.create(req, req.body), allowedActions: { update: { allowed: true, reasonCode: null } } }, 'Family plan created', 201); } catch (err) { return next(err); }
};
const get = async (req, res, next) => {
  try { return sendSuccess(res, await service.get(req, req.params.planId)); } catch (err) { return next(err); }
};
const update = async (req, res, next) => {
  try { return sendSuccess(res, { plan: await service.update(req, req.params.planId, req.body), allowedActions: { update: { allowed: true, reasonCode: null } } }); } catch (err) { return next(err); }
};

module.exports = { list, get, create, update };
