const { sendSuccess } = require('../utils/response.utils');
const { hasBranchAccess } = require('../utils/branchAccess.utils');
const sessionService = require('../services/service-session.service');

const apply = (mode) => async (req, res, next) => {
  try {
    const purchase = await req.tenantDb.models.ServicePurchase.findByPk(req.params.purchaseId, { attributes: ['id', 'branchId', 'userId'] });
    if (!purchase || !(await hasBranchAccess(req, purchase.branchId, 'services.sessions.manage'))) {
      const err = new Error('Service purchase not found');
      err.statusCode = 404;
      err.code = 'service_purchase_not_found';
      throw err;
    }
    if (mode === 'USE' && req.body?.memberId && req.body.memberId !== purchase.userId) {
      const err = new Error('Service purchase not found');
      err.statusCode = 404;
      err.code = 'service_purchase_not_found';
      throw err;
    }
    const input = {
      quantity: req.body?.quantity ?? 1,
      reason: req.body?.reason ?? null,
      actorUserId: req.user?.id || req.user?.sub,
    };
    const result = mode === 'USE'
      ? await sessionService.useSessions(req.tenantDb, purchase.id, input)
      : await sessionService.restoreSessions(req.tenantDb, purchase.id, input);
    return sendSuccess(res, result, mode === 'USE' ? 'Sessions used' : 'Sessions restored');
  } catch (err) {
    return next(err);
  }
};

module.exports = { use: apply('USE'), restore: apply('RESTORE') };
