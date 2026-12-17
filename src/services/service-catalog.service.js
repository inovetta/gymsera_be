const crypto = require('crypto');
const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const pricing = require('./membership-pricing.service');

const SERVICE_TYPES = new Set(['ONE_TIME', 'PACKAGE', 'RECURRING']);
const DURATIONS = new Set(['DAY', 'WEEK', 'MONTH', 'YEAR']);
const optionIdentity = (serviceId, option) => crypto.createHash('sha256')
  .update([serviceId, option.durationType || 'ONE_TIME', option.durationValue || 0, String(option.label).trim().toLowerCase()].join('|')).digest('hex');

const validateServiceInput = (input, partial = false) => {
  if ((!partial || input.name !== undefined) && (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 160)) {
    throw createError('name must be a non-empty string of at most 160 characters', 400, 'validation_failed');
  }
  if ((!partial || input.serviceType !== undefined) && !SERVICE_TYPES.has(input.serviceType)) {
    throw createError('serviceType is invalid', 400, 'validation_failed');
  }
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) throw createError('status is invalid', 400, 'validation_failed');
  if (input.visibility !== undefined && !['PUBLIC', 'PRIVATE'].includes(input.visibility)) throw createError('visibility is invalid', 400, 'validation_failed');
  if (input.description !== undefined && input.description !== null && (typeof input.description !== 'string' || input.description.length > 5000)) {
    throw createError('description must be at most 5000 characters', 400, 'validation_failed');
  }
};

const validateOption = (input, serviceType, partial = false) => {
  if ((!partial || input.label !== undefined) && (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 160)) {
    throw createError('label must be a non-empty string of at most 160 characters', 400, 'validation_failed');
  }
  if ((!partial || input.price !== undefined) && (!Number.isFinite(Number(input.price)) || toMinorUnits(input.price) <= 0)) {
    throw createError('price must be greater than zero', 400, 'validation_failed');
  }
  if (serviceType === 'RECURRING' && (!DURATIONS.has(input.durationType) || !Number.isInteger(Number(input.durationValue)) || Number(input.durationValue) < 1)) {
    throw createError('Recurring options require a valid durationType and positive durationValue', 400, 'validation_failed');
  }
  if (input.durationType != null && !DURATIONS.has(input.durationType)) throw createError('durationType is invalid', 400, 'validation_failed');
  if (input.durationValue != null && (!Number.isInteger(Number(input.durationValue)) || Number(input.durationValue) < 1)) throw createError('durationValue must be a positive integer', 400, 'validation_failed');
  if (input.sessionCount != null && (!Number.isInteger(Number(input.sessionCount)) || Number(input.sessionCount) < 1)) throw createError('sessionCount must be a positive integer', 400, 'validation_failed');
  if (input.effectiveFrom && input.effectiveTo && String(input.effectiveFrom) > String(input.effectiveTo)) throw createError('effectiveFrom must not be after effectiveTo', 400, 'validation_failed');
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) throw createError('status is invalid', 400, 'validation_failed');
};

const optionFields = (service, input, actorUserId, status = input.status || 'ACTIVE', branchCurrency = null) => {
  const option = {
    label: String(input.label).trim(),
    durationType: input.durationType || null,
    durationValue: input.durationValue == null ? null : Number(input.durationValue),
    price: fromMinorUnits(toMinorUnits(input.price)),
    currency: input.currency || service.currency || branchCurrency || 'PKR',
    sessionCount: input.sessionCount == null ? null : Number(input.sessionCount),
    trainerId: input.trainerId || null,
    effectiveFrom: input.effectiveFrom || null,
    effectiveTo: input.effectiveTo || null,
    status,
    createdBy: actorUserId,
    updatedBy: actorUserId,
  };
  option.identityKey = status === 'ACTIVE' ? optionIdentity(service.id, option) : null;
  return option;
};

const optionOutput = (option) => ({
  id: option.id,
  label: option.label,
  durationType: option.durationType,
  durationValue: option.durationValue,
  durationLabel: option.durationType ? pricing.durationLabel({ durationUnit: option.durationType, durationValue: option.durationValue }) : 'One-time',
  effectiveMonthly: option.durationType === 'MONTH'
    ? pricing.effectiveMonthlyMinor(toMinorUnits(option.price), { durationUnit: option.durationType, durationValue: option.durationValue }) / 100
    : null,
  price: option.price,
  currency: option.currency,
  sessionCount: option.sessionCount,
  trainerId: option.trainerId,
  status: option.status,
  effectiveFrom: option.effectiveFrom,
  effectiveTo: option.effectiveTo,
});

const serviceOutput = (service, options = []) => ({
  id: service.id, branchId: service.branchId, name: service.name, description: service.description,
  serviceType: service.serviceType, visibility: service.visibility, status: service.status,
  pricingOptions: options.map(optionOutput), createdAt: service.createdAt, updatedAt: service.updatedAt,
});

const optionsFor = async (models, serviceIds, where = {}) => {
  if (!serviceIds.length) return new Map();
  const rows = await models.AdditionalServiceOption.findAll({
    where: { serviceId: { [Op.in]: serviceIds }, ...where },
    order: [['createdAt', 'ASC'], ['id', 'ASC']],
  });
  const result = new Map();
  rows.forEach((row) => {
    const list = result.get(row.serviceId) || [];
    list.push(row);
    result.set(row.serviceId, list);
  });
  return result;
};

const list = async (models, { branchId, status = null, page = 1, limit = 20 }) => {
  if (!branchId) throw createError('Select a branch for services.', 422, 'branch_required');
  const { count, rows } = await models.AdditionalService.findAndCountAll({
    where: { branchId, ...(status ? { status } : {}) },
    order: [['createdAt', 'DESC']], limit, offset: (page - 1) * limit,
  });
  const options = await optionsFor(models, rows.map((row) => row.id));
  return { services: rows.map((row) => serviceOutput(row, options.get(row.id) || [])), pagination: { page, limit, total: count } };
};

const get = async (models, serviceId, branchId = null) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, ...(branchId ? { branchId } : {}) } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  const options = await models.AdditionalServiceOption.findAll({ where: { serviceId }, order: [['createdAt', 'ASC']] });
  return { service: serviceOutput(service, options) };
};

const create = async (tenantDb, input, actorUserId) => {
  validateServiceInput(input);
  if (!Array.isArray(input.options) || input.options.length === 0 || input.options.length > 50) throw createError('At least one and at most 50 options are required', 400, 'validation_failed');
  const branch = await tenantDb.models.Branch.findByPk(input.branchId);
  if (!branch) throw createError('Branch not found', 404, 'branch_required');
  if (!input.options.every((option) => option && typeof option === 'object' && !Array.isArray(option))) throw createError('options must contain option objects', 400, 'validation_failed');
  input.options.forEach((option) => validateOption(option, input.serviceType));
  await validateTrainers(tenantDb.models, branch.id, input.options);
  const result = await tenantDb.sequelize.transaction(async (transaction) => {
    const service = await tenantDb.models.AdditionalService.create({
      branchId: branch.id, name: input.name.trim(), description: input.description || null,
      serviceType: input.serviceType, visibility: input.visibility || 'PUBLIC',
      status: input.status || 'DRAFT', createdBy: actorUserId, updatedBy: actorUserId,
    }, { transaction });
    const optionStatus = input.status === 'ACTIVE' ? 'ACTIVE' : 'DRAFT';
    const options = await tenantDb.models.AdditionalServiceOption.bulkCreate(
      input.options.map((option) => optionFields(service, option, actorUserId, optionStatus, branch.currency)),
      { transaction, returning: true },
    );
    return { service, options };
  });
  return { service: serviceOutput(result.service, result.options) };
};

const update = async (models, serviceId, input, actorUserId, branchId) => {
  validateServiceInput(input, true);
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  if (input.status === 'ACTIVE') {
    const activeOptions = await models.AdditionalServiceOption.count({ where: { serviceId, status: 'ACTIVE' } });
    if (!activeOptions) throw createError('Activate at least one pricing option before activating a service.', 409, 'service_option_required');
  }
  await service.update({
    ...(input.name !== undefined ? { name: input.name.trim() } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    updatedBy: actorUserId,
  });
  return get(models, service.id, branchId);
};

const createOption = async (models, serviceId, input, actorUserId, branchId) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  validateOption(input, service.serviceType);
  await validateTrainers(models, branchId, [input]);
  const branch = await models.Branch.findByPk(branchId, { attributes: ['currency'] });
  const optionStatus = service.status === 'ACTIVE' ? (input.status || 'ACTIVE') : 'DRAFT';
  const option = await models.AdditionalServiceOption.create(optionFields(service, input, actorUserId, optionStatus, branch?.currency));
  return { option: optionOutput(option) };
};

const updateOption = async (models, serviceId, optionId, input, actorUserId, branchId) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  const option = await models.AdditionalServiceOption.findOne({ where: { id: optionId, serviceId } });
  if (!option) throw createError('Service pricing option not found', 404, 'service_option_not_found');
  validateOption({ ...option.toJSON(), ...input }, service.serviceType, true);
  await validateTrainers(models, branchId, [input]);
  const used = await models.ServicePurchase.count({ where: { optionId } });
  if (used && ['price', 'durationType', 'durationValue', 'sessionCount', 'trainerId'].some((key) => input[key] !== undefined)) {
    throw createError('An option used by a purchase cannot be repriced; create a new effective option.', 409, 'service_option_in_use');
  }
  const values = { ...input, updatedBy: actorUserId };
  if (input.price !== undefined) values.price = fromMinorUnits(toMinorUnits(input.price));
  if (input.status === 'ACTIVE') values.identityKey = optionIdentity(serviceId, { ...option.toJSON(), ...input });
  if (input.status === 'INACTIVE' || input.status === 'DRAFT') values.identityKey = null;
  await option.update(values);
  return { option: optionOutput(option) };
};

const deactivateOption = async (models, serviceId, optionId, reason, actorUserId, branchId) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  const option = service && await models.AdditionalServiceOption.findOne({ where: { id: optionId, serviceId } });
  if (!option) throw createError('Service pricing option not found', 404, 'service_option_not_found');
  await option.update({ status: 'INACTIVE', identityKey: null, updatedBy: actorUserId });
  if (models.AuditLog?.create) await models.AuditLog.create({
    action: 'services.option.deactivate', targetType: 'service_option', targetId: option.id,
    actorUserId, afterState: { serviceId, optionId, reason: reason || null },
  });
  return { option: optionOutput(option) };
};

const duplicateOption = async (models, serviceId, optionId, input, actorUserId, branchId) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  const source = service && await models.AdditionalServiceOption.findOne({ where: { id: optionId, serviceId } });
  if (!source) throw createError('Service pricing option not found', 404, 'service_option_not_found');
  await validateTrainers(models, branchId, [input.trainerId ? input : { ...input, trainerId: source.trainerId }]);
  const values = { ...source.toJSON(), ...input, label: input.label || source.label + ' copy' };
  delete values.id;
  delete values.createdAt;
  delete values.updatedAt;
  const option = await models.AdditionalServiceOption.create(optionFields(service, values, actorUserId, 'DRAFT'));
  return { option: optionOutput(option) };
};

const quote = async (models, { userId, serviceId, optionId, branchId, quantity = 1, idempotencyKey = null, allowPrivate = false }) => {
  const parsedQuantity = Number(quantity);
  if (!Number.isInteger(parsedQuantity) || parsedQuantity < 1 || parsedQuantity > 100) {
    throw createError('quantity must be an integer from 1 to 100', 400, 'validation_failed');
  }
  if (!userId || !serviceId || !optionId || !branchId) throw createError('serviceId, optionId and branchId are required', 422, 'validation_failed');
  if (idempotencyKey) {
    const previous = await models.ServicePriceQuote.findOne({ where: { idempotencyKey } });
    if (previous) {
      if (previous.userId !== userId || previous.serviceId !== serviceId || previous.optionId !== optionId
        || previous.branchId !== branchId || previous.quantity !== parsedQuantity) {
        throw createError('Idempotency key was already used for a different service quote.', 422, 'idempotency_key_reuse');
      }
      return serializeQuote(previous);
    }
  }
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId, status: 'ACTIVE', ...(!allowPrivate ? { visibility: 'PUBLIC' } : {}) } });
  if (!service) throw createError('Service is not available', 404, 'service_not_found');
  const option = await models.AdditionalServiceOption.findOne({ where: { id: optionId, serviceId, status: 'ACTIVE' } });
  if (!option) throw createError('Service pricing option is not available', 409, 'service_option_inactive');
  const today = new Date().toISOString().slice(0, 10);
  if ((option.effectiveFrom && String(option.effectiveFrom) > today) || (option.effectiveTo && String(option.effectiveTo) < today)) {
    throw createError('Service pricing option is not currently effective', 409, 'service_option_inactive');
  }
  const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
  const unitMinor = toMinorUnits(option.price);
  const amount = fromMinorUnits(unitMinor * parsedQuantity);
  const lines = [{
    type: 'SERVICE', description: `${service.name} — ${option.label}`, quantity: parsedQuantity,
    unitAmount: fromMinorUnits(unitMinor), amount,
  }];
  const quoteId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
  const pricingSnapshot = { service: { id: service.id, name: service.name, serviceType: service.serviceType }, option: option.get({ plain: true }) };
  const saved = await models.ServicePriceQuote.create({ quoteId, userId, branchId, serviceId, optionId, quantity: parsedQuantity, amount, currency: option.currency, lines, pricingSnapshot, expiresAt, idempotencyKey });
  return serializeQuote(saved);
};

const serializeQuote = (saved) => {
  const snapshot = saved.pricingSnapshot || {};
  const option = snapshot.option || {};
  return {
    quoteId: saved.quoteId, expiresAt: saved.expiresAt,
    service: snapshot.service || { id: saved.serviceId },
    option: {
      id: saved.optionId, label: option.label || null, durationType: option.durationType || null,
      durationValue: option.durationValue || null,
      durationLabel: option.durationType ? pricing.durationLabel({ durationUnit: option.durationType, durationValue: option.durationValue }) : 'One-time',
      effectiveMonthly: option.durationType === 'MONTH' ? pricing.effectiveMonthlyMinor(require('../utils/money.utils').toMinorUnits(option.price), { durationUnit: option.durationType, durationValue: option.durationValue }) / 100 : null,
      trainerId: option.trainerId || null,
    },
    quantity: saved.quantity, currency: saved.currency, lines: saved.lines,
    subtotal: saved.amount, discountTotal: 0, taxLine: null, total: saved.amount, joiningFeeIncluded: false,
  };
};

const listPublic = async (models, { branchId, serviceType = null, page = 1, limit = 20 }) => {
  if (!branchId) throw createError('Select a branch for services.', 422, 'branch_required');
  const { count, rows } = await models.AdditionalService.findAndCountAll({
    where: { branchId, status: 'ACTIVE', visibility: 'PUBLIC', ...(serviceType ? { serviceType } : {}) },
    order: [['createdAt', 'DESC']], limit, offset: (page - 1) * limit,
  });
  const options = await optionsFor(models, rows.map((row) => row.id), { status: 'ACTIVE' });
  return {
    services: rows.map((row) => {
      const serialized = serviceOutput(row, options.get(row.id) || []);
      return {
        ...serialized,
        pricingOptions: serialized.pricingOptions.map((option) => {
          const visible = { ...option };
          delete visible.status;
          delete visible.effectiveFrom;
          delete visible.effectiveTo;
          return visible;
        }),
      };
    }),
    pagination: { page, limit, total: count },
  };
};

const createPurchase = async (tenantDb, { serviceId, quoteId, userId, actorUserId = userId, idempotencyKey }) => {
  const { Op } = require('sequelize');
  const { ServicePriceQuote, ServicePurchase, ServicePurchaseEvent, AdditionalService, AdditionalServiceOption, Branch } = tenantDb.models;
  if (!userId || !quoteId || (idempotencyKey != null && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128))) {
    throw createError('quoteId and a valid idempotencyKey are required', 422, 'validation_failed');
  }
  if (idempotencyKey) {
    const priorEvent = await ServicePurchaseEvent.findOne({ where: { idempotencyKey } });
    if (priorEvent) {
      const priorPurchase = await ServicePurchase.findByPk(priorEvent.purchaseId);
      if (!priorPurchase || priorPurchase.userId !== userId || priorPurchase.serviceId !== serviceId || priorPurchase.quoteId !== quoteId) {
        throw createError('Idempotency key was already used for a different service purchase.', 422, 'idempotency_key_reuse');
      }
      const payment = priorPurchase.paymentId ? await tenantDb.models.Payment.findByPk(priorPurchase.paymentId) : null;
      const invoice = priorPurchase.invoiceId ? await tenantDb.models.Invoice.findByPk(priorPurchase.invoiceId) : null;
      return { purchase: purchaseOutput(priorPurchase), payment, invoice, paymentRequired: !payment || payment.status !== 'COMPLETED' };
    }
  }
  let purchase = null;
  await tenantDb.sequelize.transaction(async (transaction) => {
    const quoteRow = await ServicePriceQuote.findOne({ where: { quoteId, userId, serviceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!quoteRow) throw createError('Service quote not found', 404, 'stale_quote');
    const existing = await ServicePurchase.findOne({ where: { quoteId, userId }, transaction, lock: transaction.LOCK.UPDATE });
    if (existing) {
      purchase = existing;
      return;
    }
    if (quoteRow.consumedAt || new Date(quoteRow.expiresAt) <= new Date()) throw createError('This quote expired or was already used. Request a new quote.', 409, 'stale_quote');
    const service = await AdditionalService.findOne({ where: { id: serviceId, branchId: quoteRow.branchId, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE });
    const option = await AdditionalServiceOption.findOne({ where: { id: quoteRow.optionId, serviceId, status: 'ACTIVE' }, transaction, lock: transaction.LOCK.UPDATE });
    if (!service || !option || toMinorUnits(option.price) !== toMinorUnits(quoteRow.pricingSnapshot?.option?.price)) {
      throw createError('This quote no longer matches the current service offer. Request a new quote.', 409, 'stale_quote');
    }
    const branch = await Branch.findByPk(quoteRow.branchId, { transaction });
    if (!branch || branch.status !== 'ACTIVE') throw createError('Service branch is not available', 409, 'branch_inactive');
    const startDate = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
    const periodEnd = servicePeriodEnd(startDate, option.durationType, option.durationValue);
    const remainingSessions = option.sessionCount == null ? null : Number(option.sessionCount) * Number(quoteRow.quantity);
    const snapshot = {
      service: { id: service.id, name: service.name, serviceType: service.serviceType },
      option: quoteRow.pricingSnapshot.option,
      quantity: quoteRow.quantity,
      lines: quoteRow.lines,
      period: { startDate, endDate: periodEnd },
    };
    const quoteLines = Array.isArray(quoteRow.lines) ? quoteRow.lines : JSON.parse(quoteRow.lines || '[]');
    if (quoteLines.reduce((sum, line) => sum + toMinorUnits(line.amount), 0) !== toMinorUnits(quoteRow.amount)) {
      throw createError('This quote no longer matches its saved line totals. Request a new quote.', 409, 'stale_quote');
    }
    purchase = await ServicePurchase.create({
      userId, branchId: quoteRow.branchId, serviceId, optionId: quoteRow.optionId,
      trainerId: option.trainerId || null, quoteId, amount: quoteRow.amount, currency: quoteRow.currency,
      status: 'PENDING', periodStart: startDate, periodEnd, remainingSessions, snapshot,
    }, { transaction });
    const [claimed] = await ServicePriceQuote.update({ consumedAt: new Date() }, {
      where: { quoteId, userId, consumedAt: null, expiresAt: { [Op.gt]: new Date() } }, transaction,
    });
    if (claimed !== 1) throw createError('This quote expired or was already used. Request a new quote.', 409, 'stale_quote');
    await ServicePurchaseEvent.create({
      purchaseId: purchase.id, eventType: 'PURCHASE_CREATED', quantity: remainingSessions || Number(quoteRow.quantity),
      reason: 'Quote accepted; payment required', actorUserId, beforeBalance: 0, afterBalance: remainingSessions,
      idempotencyKey: idempotencyKey || null,
    }, { transaction });
  });
  const payment = purchase.paymentId ? await tenantDb.models.Payment.findByPk(purchase.paymentId) : null;
  const invoice = purchase.invoiceId ? await tenantDb.models.Invoice.findByPk(purchase.invoiceId) : null;
  return { purchase: purchaseOutput(purchase), payment, invoice, paymentRequired: !payment || payment.status !== 'COMPLETED' };
};

const servicePeriodEnd = (startDate, durationType, durationValue) => {
  if (!durationType || !durationValue) return null;
  const [year, month, day] = String(startDate).split('-').map(Number);
  const amount = Number(durationValue);
  let date;
  if (durationType === 'DAY' || durationType === 'WEEK') {
    date = new Date(Date.UTC(year, month - 1, day + (durationType === 'DAY' ? amount : amount * 7) - 1));
  } else if (durationType === 'MONTH' || durationType === 'YEAR') {
    const targetMonth = month - 1 + (durationType === 'MONTH' ? amount : amount * 12);
    const targetYear = year + Math.floor(targetMonth / 12);
    const zeroBasedMonth = ((targetMonth % 12) + 12) % 12;
    const lastDay = new Date(Date.UTC(targetYear, zeroBasedMonth + 1, 0)).getUTCDate();
    date = new Date(Date.UTC(targetYear, zeroBasedMonth, Math.min(day, lastDay) - 1));
  } else return null;
  return date.toISOString().slice(0, 10);
};

const purchaseOutput = (purchase) => {
  const row = purchase?.get ? purchase.get({ plain: true }) : (purchase?.toJSON ? purchase.toJSON() : purchase);
  if (!row) return null;
  return {
    id: row.id, userId: row.userId, branchId: row.branchId, serviceId: row.serviceId, optionId: row.optionId,
    trainerId: row.trainerId, status: row.status, amount: row.amount, currency: row.currency,
    periodStart: row.periodStart, periodEnd: row.periodEnd, remainingSessions: row.remainingSessions,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
};

const validateTrainers = async (models, branchId, options) => {
  for (const option of options) {
    if (!option.trainerId) continue;
    const trainer = await models.Trainer.findByPk(option.trainerId, { attributes: ['id', 'branchId'] });
    if (!trainer || (trainer.branchId && trainer.branchId !== branchId)) {
      throw createError('Trainer is not available at this branch', 422, 'trainer_not_available');
    }
  }
};

module.exports = { SERVICE_TYPES, DURATIONS, list, listPublic, quote, serializeQuote, createPurchase, servicePeriodEnd, purchaseOutput, get, create, update, createOption, updateOption, deactivateOption, duplicateOption, serviceOutput, optionOutput };
