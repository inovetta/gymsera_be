const serviceCatalog = require('../services/service-catalog.service');
const { hasBranchAccess, hasDirectBranchAccess } = require('../utils/branchAccess.utils');
const { sendSuccess } = require('../utils/response.utils');

const deny = () => {
  const err = new Error('You do not have permission to manage services at this branch.');
  err.statusCode = 403;
  err.code = 'permission_denied';
  return err;
};

const requireBranchGrant = async (req, branchId, permission, direct = false) => {
  const allowed = direct
    ? await hasDirectBranchAccess(req, branchId, permission)
    : await hasBranchAccess(req, branchId, permission);
  if (!allowed) throw deny();
};

const list = async (req, res, next) => {
  try {
    await requireBranchGrant(req, req.query.branchId, 'services.view');
    const result = await serviceCatalog.list(req.tenantDb.models, {
      branchId: req.query.branchId,
      status: req.query.status || null,
      page: Math.max(1, Number(req.query.page) || 1),
      limit: Math.min(100, Math.max(1, Number(req.query.limit) || 20)),
    });
    for (const service of result.services) {
      service.allowedActions = {
        edit: { allowed: await hasBranchAccess(req, service.branchId, 'services.manage'), reasonCode: null },
        deactivate: { allowed: await hasBranchAccess(req, service.branchId, 'services.manage'), reasonCode: null },
        duplicate: { allowed: await hasBranchAccess(req, service.branchId, 'services.manage'), reasonCode: null },
        preview: { allowed: await hasBranchAccess(req, service.branchId, 'services.view'), reasonCode: null },
      };
    }
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const create = async (req, res, next) => {
  try {
    await requireBranchGrant(req, req.body?.branchId, 'services.manage', true);
    const result = await serviceCatalog.create(req.tenantDb, req.body, req.user?.id || req.user?.sub);
    return sendSuccess(res, result, 'Service created', 201);
  } catch (err) { return next(err); }
};

const get = async (req, res, next) => {
  try {
    const result = await serviceCatalog.get(req.tenantDb.models, req.params.serviceId);
    await requireBranchGrant(req, result.service.branchId, 'services.view');
    result.service.allowedActions = {
      edit: { allowed: await hasBranchAccess(req, result.service.branchId, 'services.manage'), reasonCode: null },
      deactivate: { allowed: await hasBranchAccess(req, result.service.branchId, 'services.manage'), reasonCode: null },
      duplicate: { allowed: await hasBranchAccess(req, result.service.branchId, 'services.manage'), reasonCode: null },
      preview: { allowed: true, reasonCode: null },
    };
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const update = async (req, res, next) => {
  try {
    const row = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!row) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, row.branchId, 'services.manage', true);
    return sendSuccess(res, await serviceCatalog.update(req.tenantDb.models, row.id, req.body, req.user?.id || req.user?.sub, row.branchId));
  } catch (err) { return next(err); }
};

const createOption = async (req, res, next) => {
  try {
    const service = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.manage', true);
    const actorId = req.user?.id || req.user?.sub;
    const result = await serviceCatalog.createOption(req.tenantDb.models, service.id, req.body, actorId, service.branchId);
    await require('../services/service-notification.service').notifyServiceOptionChanged(req.tenantDb, {
      serviceId: service.id, optionId: result.option.id, branchId: service.branchId,
      changedFields: Object.keys(req.body), actorId,
    }).catch((err) => console.warn('[ServiceOption] change notification failed:', err.message));
    return sendSuccess(res, result, 'Service option created', 201);
  } catch (err) { return next(err); }
};

const updateOption = async (req, res, next) => {
  try {
    const service = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.manage', true);
    const actorId = req.user?.id || req.user?.sub;
    const result = await serviceCatalog.updateOption(req.tenantDb.models, service.id, req.params.optionId, req.body, actorId, service.branchId);
    await require('../services/service-notification.service').notifyServiceOptionChanged(req.tenantDb, {
      serviceId: service.id, optionId: result.option.id, branchId: service.branchId,
      changedFields: Object.keys(req.body), actorId,
    }).catch((err) => console.warn('[ServiceOption] change notification failed:', err.message));
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const deactivateOption = async (req, res, next) => {
  try {
    const service = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.manage', true);
    const actorId = req.user?.id || req.user?.sub;
    const result = await serviceCatalog.deactivateOption(req.tenantDb.models, service.id, req.params.optionId, req.body.reason, actorId, service.branchId);
    await require('../services/service-notification.service').notifyServiceOptionChanged(req.tenantDb, {
      serviceId: service.id, optionId: result.option.id, branchId: service.branchId,
      changedFields: ['status'], actorId,
    }).catch((err) => console.warn('[ServiceOption] change notification failed:', err.message));
    return sendSuccess(res, result, 'Service option deactivated');
  } catch (err) { return next(err); }
};

const duplicateOption = async (req, res, next) => {
  try {
    const service = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.manage', true);
    return sendSuccess(res, await serviceCatalog.duplicateOption(req.tenantDb.models, service.id, req.params.optionId, req.body, req.user?.id || req.user?.sub, service.branchId), 'Draft service option created', 201);
  } catch (err) { return next(err); }
};

const publicList = async (req, res, next) => {
  try {
    const result = await serviceCatalog.listPublic(req.tenantDb.models, {
      branchId: req.query.branchId,
      serviceType: req.query.serviceType || null,
      page: Math.max(1, Number(req.query.page) || 1),
      limit: Math.min(100, Math.max(1, Number(req.query.limit) || 20)),
    });
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const quote = async (req, res, next) => {
  try {
    const result = await serviceCatalog.quote(req.tenantDb.models, {
      userId: req.user?.id || req.user?.sub,
      serviceId: req.body.serviceId,
      optionId: req.body.optionId,
      branchId: req.body.branchId,
      quantity: req.body.quantity,
      idempotencyKey: req.body.idempotencyKey || req.get('Idempotency-Key') || req.get('X-Idempotency-Key') || null,
    });
    return sendSuccess(res, result, 'Service quote created', 201);
  } catch (err) { return next(err); }
};

const purchase = async (req, res, next) => {
  try {
    if (req.params.serviceId == null || !req.body.quoteId || !req.body.idempotencyKey) {
      return next(Object.assign(new Error('quoteId and idempotencyKey are required'), { statusCode: 422, code: 'validation_failed' }));
    }
    const result = await serviceCatalog.createPurchase(req.tenantDb, {
      serviceId: req.params.serviceId,
      quoteId: req.body.quoteId,
      userId: req.user?.id || req.user?.sub,
      idempotencyKey: req.body.idempotencyKey,
    });
    if (result.purchase?.status === 'PENDING') {
      await require('../services/service-notification.service')
        .notifyPendingPurchase(req.tenantDb, result.purchase)
        .catch((err) => console.warn('[ServicePurchase] pending notification failed:', err.message));
    }
    return sendSuccess(res, result, 'Service purchase created; payment is required', 201);
  } catch (err) { return next(err); }
};

const pricingPreview = async (req, res, next) => {
  try {
    const service = await req.tenantDb.models.AdditionalService.findByPk(req.params.serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.view');
    const result = await serviceCatalog.quote(req.tenantDb.models, {
      userId: req.query.memberId || req.user?.id || req.user?.sub,
      serviceId: service.id, optionId: req.query.optionId, branchId: service.branchId,
      quantity: req.query.quantity, idempotencyKey: null, allowPrivate: true,
    });
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const receptionSale = async (req, res, next) => {
  try {
    const { memberId, serviceId, optionId, quantity = 1, method, idempotencyKey } = req.body;
    if (!memberId || !serviceId || !optionId || !idempotencyKey || !['CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'POS'].includes(method)) {
      return next(Object.assign(new Error('memberId, serviceId, optionId, method and idempotencyKey are required'), { statusCode: 422, code: 'validation_failed' }));
    }
    const service = await req.tenantDb.models.AdditionalService.findByPk(serviceId, { attributes: ['id', 'branchId'] });
    if (!service) return next(Object.assign(new Error('Service not found'), { statusCode: 404, code: 'service_not_found' }));
    await requireBranchGrant(req, service.branchId, 'services.sell', true);
    await requireBranchGrant(req, service.branchId, 'payments.record', true);
    const grants = await require('../services/access.service').resolve(
      req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, service.branchId
    );
    await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
      memberId, branchId: service.branchId, genderScope: grants.genderScope,
    });
    const actorUserId = req.user?.id || req.user?.sub;
    const keyHash = require('crypto').createHash('sha256').update(String(idempotencyKey)).digest('hex');
    const quote = await serviceCatalog.quote(req.tenantDb.models, {
      userId: memberId, serviceId, optionId, branchId: service.branchId, quantity,
      idempotencyKey: `${keyHash}:reception-quote`, allowPrivate: true,
    });
    const result = await serviceCatalog.createPurchase(req.tenantDb, {
      serviceId, quoteId: quote.quoteId, userId: memberId, actorUserId, idempotencyKey,
    });
    let payment = result.payment;
    let invoice = result.invoice;
    if (!payment) {
      const canVerify = await hasBranchAccess(req, service.branchId, 'payments.verify');
      const recorded = await require('../services/payment.service').recordPayment(
        req.tenantDb,
        actorUserId,
        req.user.role,
        {
          userId: memberId, paymentFor: 'SERVICE', referenceEntityId: result.purchase.id, quoteId: quote.quoteId,
          branchId: service.branchId, amount: quote.total, currency: quote.currency, method,
          actorUserId, canVerify, idempotencyKey: `${keyHash}:payment`, notes: 'Reception service sale',
        },
        canVerify
      );
      payment = recorded.payment;
      invoice = recorded.invoice || await req.tenantDb.models.Invoice.findOne({ where: { referenceEntityId: result.purchase.id, invoiceType: 'SERVICE' } });
    }
    const purchase = await req.tenantDb.models.ServicePurchase.findByPk(result.purchase.id);
    if (purchase?.status === 'PENDING') {
      await require('../services/service-notification.service')
        .notifyPendingPurchase(req.tenantDb, purchase, { paymentId: payment?.id || null })
        .catch((err) => console.warn('[ServicePurchase] pending notification failed:', err.message));
    }
    if (invoice?.id) {
      const invoiceLines = await req.tenantDb.models.InvoiceLine.findAll({ where: { invoiceId: invoice.id }, order: [['createdAt', 'ASC']] });
      const invoiceRow = invoice.get ? invoice.get({ plain: true }) : invoice;
      invoice = {
        id: invoiceRow.id, invoiceNo: invoiceRow.invoiceNo, invoiceType: invoiceRow.invoiceType, status: invoiceRow.status,
        subtotal: invoiceRow.subtotal, discountAmount: invoiceRow.discountAmount, taxAmount: invoiceRow.taxAmount,
        totalAmount: invoiceRow.totalAmount, dueDate: invoiceRow.dueDate, paidAt: invoiceRow.paidAt,
        currency: invoiceRow.currency || payment?.currency || quote.currency,
        lines: invoiceLines.map((line) => {
          const row = line.get ? line.get({ plain: true }) : line;
          return { id: row.id, type: row.type, description: row.description, quantity: row.quantity, unitAmount: row.unitAmount, amount: row.amount, currency: row.currency };
        }),
      };
    }
    if (payment) {
      const row = payment.get ? payment.get({ plain: true }) : payment;
      payment = {
        id: row.id, paymentFor: row.paymentFor, referenceEntityId: row.referenceEntityId,
        amount: row.amount, currency: row.currency, method: row.method, status: row.status,
        businessDate: row.businessDate, collectedAt: row.collectedAt, collectedBy: row.collectedBy,
      };
    }
    return sendSuccess(res, {
      purchase: await serviceCatalog.purchaseOutputWithTrainer(req.tenantDb.models, purchase) || result.purchase,
      quote,
      payment,
      invoice,
      paymentRequired: payment?.status !== 'COMPLETED',
    }, 'Service sold at reception', 201);
  } catch (err) { return next(err); }
};

module.exports = { list, publicList, quote, purchase, receptionSale, pricingPreview, create, get, update, createOption, updateOption, deactivateOption, duplicateOption };
