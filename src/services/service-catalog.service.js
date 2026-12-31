const crypto = require('crypto');
const { Op, fn, col } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const pricing = require('./membership-pricing.service');

const SERVICE_TYPES = new Set(['ONE_TIME', 'PACKAGE', 'RECURRING']);
const DURATIONS = new Set(['DAY', 'WEEK', 'MONTH', 'YEAR']);
const isDateOnly = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
};
const optionIdentity = (serviceId, option) => crypto.createHash('sha256')
  .update([serviceId, option.durationType || 'ONE_TIME', option.durationValue || 0, String(option.label).trim().toLowerCase()].join('|')).digest('hex');

const validationError = (field, message, code = 'validation_failed') => {
  const error = createError(`${field} ${message}`, 422, code);
  error.details = [{ field, message }];
  return error;
};

const validateServiceInput = (input, partial = false) => {
  if ((!partial || input.name !== undefined) && (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 160)) {
    throw validationError('name', 'must be a non-empty string of at most 160 characters');
  }
  if ((!partial || input.serviceType !== undefined) && !SERVICE_TYPES.has(input.serviceType)) {
    throw validationError('serviceType', 'is invalid');
  }
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) throw validationError('status', 'is invalid');
  if (input.visibility !== undefined && !['PUBLIC', 'PRIVATE'].includes(input.visibility)) throw validationError('visibility', 'is invalid');
  if (input.description !== undefined && input.description !== null && (typeof input.description !== 'string' || input.description.length > 5000)) {
    throw validationError('description', 'must be at most 5000 characters');
  }
};

const validateOption = (input, serviceType, partial = false, fieldPrefix = '') => {
  const field = (name) => fieldPrefix ? `${fieldPrefix}.${name}` : name;
  if ((!partial || input.label !== undefined) && (typeof input.label !== 'string' || !input.label.trim() || input.label.trim().length > 160)) {
    throw validationError(field('label'), 'must be a non-empty string of at most 160 characters');
  }
  if ((!partial || input.price !== undefined) && (!Number.isFinite(Number(input.price)) || toMinorUnits(input.price) <= 0)) {
    throw validationError(field('price'), 'must be greater than zero');
  }
  if (serviceType === 'RECURRING' && (!DURATIONS.has(input.durationType) || !Number.isInteger(Number(input.durationValue)) || Number(input.durationValue) < 1)) {
    throw validationError(field('durationType'), 'and durationValue are required for recurring options');
  }
  if (input.durationType != null && !DURATIONS.has(input.durationType)) throw validationError(field('durationType'), 'is invalid');
  if (input.durationValue != null && (!Number.isInteger(Number(input.durationValue)) || Number(input.durationValue) < 1)) throw validationError(field('durationValue'), 'must be a positive integer');
  if (input.sessionCount != null && (!Number.isInteger(Number(input.sessionCount)) || Number(input.sessionCount) < 1)) throw validationError(field('sessionCount'), 'must be a positive integer');
  if (input.effectiveFrom && !isDateOnly(input.effectiveFrom)) throw validationError(field('effectiveFrom'), 'must be a valid date');
  if (input.effectiveTo && !isDateOnly(input.effectiveTo)) throw validationError(field('effectiveTo'), 'must be a valid date');
  if (input.effectiveFrom && input.effectiveTo && String(input.effectiveFrom) > String(input.effectiveTo)) throw validationError(field('effectiveTo'), 'must not be before effectiveFrom');
  if (input.status !== undefined && !['DRAFT', 'ACTIVE', 'INACTIVE'].includes(input.status)) throw validationError(field('status'), 'is invalid');
};

const optionFields = (service, input, actorUserId, status = input.status || 'ACTIVE', branchCurrency = null) => {
  const option = {
    serviceId: service.id,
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

const formatTrainerName = (fullName) => {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return null;
  return parts.length > 1 ? `${parts[0]} ${parts[parts.length - 1].charAt(0).toUpperCase()}.` : parts[0];
};

const trainerNamesFor = async (models, trainerIds) => {
  const ids = [...new Set((trainerIds || []).filter(Boolean))];
  const names = new Map();
  if (!ids.length || typeof models.Trainer?.findAll !== 'function') return names;
  const trainers = await models.Trainer.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'userId'], raw: true });
  const userIds = [...new Set(trainers.map((trainer) => trainer.userId).filter(Boolean))];
  if (!userIds.length) return names;
  const { User } = require('../models/platform');
  const users = await User.findAll({ where: { id: { [Op.in]: userIds } }, attributes: ['id', 'fullName'], raw: true });
  const fullNameByUser = new Map(users.map((user) => [user.id, user.fullName]));
  trainers.forEach((trainer) => names.set(trainer.id, formatTrainerName(fullNameByUser.get(trainer.userId))));
  return names;
};

const optionOutput = (option, trainerNames = new Map(), purchaseCount = Number(option.purchaseCount || 0)) => ({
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
  ...(option.trainerId ? { trainerName: trainerNames.get(option.trainerId) || null } : {}),
  status: option.status,
  effectiveFrom: option.effectiveFrom,
  effectiveTo: option.effectiveTo,
  purchaseCount,
  inUse: purchaseCount > 0,
});

const serviceOutput = (service, options = [], trainerNames = new Map(), purchaseCounts = new Map()) => ({
  id: service.id, branchId: service.branchId, name: service.name, description: service.description,
  serviceType: service.serviceType, visibility: service.visibility, status: service.status,
  pricingOptions: options.map((option) => optionOutput(option, trainerNames, purchaseCounts.get(option.id) || 0)), createdAt: service.createdAt, updatedAt: service.updatedAt,
});

const purchaseCountsFor = async (models, optionIds) => {
  const ids = [...new Set((optionIds || []).filter(Boolean))];
  if (!ids.length || !models.ServicePurchase?.findAll) return new Map();
  const rows = await models.ServicePurchase.findAll({
    attributes: ['optionId', [fn('COUNT', col('id')), 'purchaseCount']],
    where: { optionId: { [Op.in]: ids } }, group: ['optionId'], raw: true,
  });
  return new Map(rows.map((row) => [row.optionId, Number(row.purchaseCount) || 0]));
};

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
  const optionRows = [...options.values()].flat();
  const [trainerNames, purchaseCounts] = await Promise.all([
    trainerNamesFor(models, optionRows.map((option) => option.trainerId)),
    purchaseCountsFor(models, optionRows.map((option) => option.id)),
  ]);
  return { services: rows.map((row) => serviceOutput(row, options.get(row.id) || [], trainerNames, purchaseCounts)), pagination: { page, limit, total: count } };
};

const get = async (models, serviceId, branchId = null) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, ...(branchId ? { branchId } : {}) } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  const options = await models.AdditionalServiceOption.findAll({ where: { serviceId }, order: [['createdAt', 'ASC']] });
  const [trainerNames, purchaseCounts] = await Promise.all([
    trainerNamesFor(models, options.map((option) => option.trainerId)),
    purchaseCountsFor(models, options.map((option) => option.id)),
  ]);
  return { service: serviceOutput(service, options, trainerNames, purchaseCounts) };
};

const create = async (tenantDb, input, actorUserId) => {
  validateServiceInput(input);
  if (!Array.isArray(input.options) || input.options.length === 0 || input.options.length > 50) throw validationError('options', 'must contain between 1 and 50 options');
  if (typeof input.branchId !== 'string' || !input.branchId.trim()) throw validationError('branchId', 'is required');
  const branch = await tenantDb.models.Branch.findByPk(input.branchId);
  if (!branch) throw createError('Branch not found', 404, 'branch_required');
  if (!input.options.every((option) => option && typeof option === 'object' && !Array.isArray(option))) throw validationError('options', 'must contain option objects');
  input.options.forEach((option, index) => validateOption(option, input.serviceType, false, `options[${index}]`));
  await validateTrainers(tenantDb.models, branch.id, input.options, (index) => `options[${index}]`);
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
  const trainerNames = await trainerNamesFor(tenantDb.models, result.options.map((option) => option.trainerId));
  return { service: serviceOutput(result.service, result.options, trainerNames) };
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
  return { option: optionOutput(option, await trainerNamesFor(models, [option.trainerId]), 0) };
};

const updateOption = async (models, serviceId, optionId, input, actorUserId, branchId) => {
  const service = await models.AdditionalService.findOne({ where: { id: serviceId, branchId } });
  if (!service) throw createError('Service not found', 404, 'service_not_found');
  const option = await models.AdditionalServiceOption.findOne({ where: { id: optionId, serviceId } });
  if (!option) throw createError('Service pricing option not found', 404, 'service_option_not_found');
  validateOption({ ...option.toJSON(), ...input }, service.serviceType, true);
  await validateTrainers(models, branchId, [input]);
  const used = await models.ServicePurchase.count({ where: { optionId } });
  if (used && ['durationType', 'durationValue', 'sessionCount'].some((key) => input[key] !== undefined)) {
    throw createError('An option used by a purchase cannot change its duration or session count.', 409, 'service_option_in_use');
  }
  const values = { ...input, updatedBy: actorUserId };
  if (input.price !== undefined) values.price = fromMinorUnits(toMinorUnits(input.price));
  if (input.status === 'ACTIVE' || (!input.status && option.status === 'ACTIVE')) {
    values.identityKey = optionIdentity(serviceId, { ...option.toJSON(), ...input });
  }
  if (input.status === 'INACTIVE' || input.status === 'DRAFT') values.identityKey = null;
  await option.update(values);
  return { option: optionOutput(option, await trainerNamesFor(models, [option.trainerId]), used) };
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
  const purchaseCount = await models.ServicePurchase.count({ where: { optionId } });
  return { option: optionOutput(option, await trainerNamesFor(models, [option.trainerId]), purchaseCount) };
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
  return { option: optionOutput(option, await trainerNamesFor(models, [option.trainerId]), 0) };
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
      return serializeQuote(previous, (await trainerNamesFor(models, [previous.pricingSnapshot?.option?.trainerId])).get(previous.pricingSnapshot?.option?.trainerId));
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
  return serializeQuote(saved, (await trainerNamesFor(models, [option.trainerId])).get(option.trainerId));
};

const serializeQuote = (saved, trainerName = null) => {
  const snapshot = saved.pricingSnapshot || {};
  const option = snapshot.option || {};
  const durationLabel = option.durationType
    ? pricing.durationLabel({ durationUnit: option.durationType, durationValue: option.durationValue })
    : 'One-time';
  const effectiveMonthly = option.durationType === 'MONTH'
    ? pricing.effectiveMonthlyMinor(require('../utils/money.utils').toMinorUnits(option.price), { durationUnit: option.durationType, durationValue: option.durationValue }) / 100
    : null;
  return {
    quoteId: saved.quoteId, expiresAt: saved.expiresAt,
    service: snapshot.service || { id: saved.serviceId },
    option: {
      id: saved.optionId, label: option.label || null, durationType: option.durationType || null,
      durationValue: option.durationValue || null,
      durationLabel,
      effectiveMonthly,
      trainerId: option.trainerId || null,
      ...(option.trainerId ? { trainerName } : {}),
    },
    durationLabel,
    effectiveMonthly,
    quantity: saved.quantity, currency: saved.currency, lines: saved.lines,
    subtotal: saved.amount, discountTotal: 0, taxLine: null, total: saved.amount, joiningFeeIncluded: false,
  };
};

const listPublic = async (models, { branchId, serviceType = null, page = 1, limit = 20 }) => {
  if (!branchId) throw createError('Select a branch for services.', 422, 'branch_required');
  const branch = await models.Branch.findOne({
    where: { id: branchId, status: 'ACTIVE' },
    attributes: ['id'],
  });
  const isPublicBranch = branch && await require('./discovery.service').isLiveForTravellers(branchId);
  if (!isPublicBranch) throw createError('Branch not found or not available.', 404, 'branch_not_available');
  const { count, rows } = await models.AdditionalService.findAndCountAll({
    where: { branchId, status: 'ACTIVE', visibility: 'PUBLIC', ...(serviceType ? { serviceType } : {}) },
    order: [['createdAt', 'DESC']], limit, offset: (page - 1) * limit,
  });
  const options = await optionsFor(models, rows.map((row) => row.id), { status: 'ACTIVE' });
  return {
    services: rows.map((row) => {
      const serialized = serviceOutput(row, options.get(row.id) || []);
      return {
        id: serialized.id,
        name: serialized.name,
        description: serialized.description,
        serviceType: serialized.serviceType,
        branchId: serialized.branchId,
        pricingOptions: serialized.pricingOptions.map((option) => {
          // Public resource IDs are needed to request a quote. Staff, trainer, purchase,
          // and member identifiers or operational fields are intentionally omitted.
          return {
            id: option.id,
            label: option.label,
            durationType: option.durationType,
            durationValue: option.durationValue,
            durationLabel: option.durationLabel,
            effectiveMonthly: option.effectiveMonthly,
            price: option.price,
            currency: option.currency,
            sessionCount: option.sessionCount,
          };
        }),
      };
    }),
    pagination: { page, limit, total: count },
  };
};

const createPurchase = async (tenantDb, { serviceId, quoteId, userId, actorUserId = userId, idempotencyKey, expectedRenewalPurchaseId = null }) => {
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
      if (renewalOfPurchaseId(priorPurchase) !== expectedRenewalPurchaseId) {
        throw createError('Idempotency key was already used for a different service purchase.', 422, 'idempotency_key_reuse');
      }
      const payment = priorPurchase.paymentId ? await tenantDb.models.Payment.findByPk(priorPurchase.paymentId) : null;
      const invoice = priorPurchase.invoiceId ? await tenantDb.models.Invoice.findByPk(priorPurchase.invoiceId) : null;
      return { quoteId, purchase: await purchaseContractOutput(tenantDb.models, priorPurchase, quoteId), payment, invoice, paymentRequired: !payment || payment.status !== 'COMPLETED' };
    }
  }
  let purchase = null;
  await tenantDb.sequelize.transaction(async (transaction) => {
    const quoteRow = await ServicePriceQuote.findOne({ where: { quoteId, userId, serviceId }, transaction, lock: transaction.LOCK.UPDATE });
    if (!quoteRow) throw createError('Service quote not found', 404, 'stale_quote');
    const quoteSnapshot = typeof quoteRow.pricingSnapshot === 'string' ? JSON.parse(quoteRow.pricingSnapshot) : quoteRow.pricingSnapshot;
    if ((quoteSnapshot?.renewalOfPurchaseId || null) !== expectedRenewalPurchaseId) {
      throw createError('This quote does not match the requested service purchase action.', 409, 'stale_quote');
    }
    const existing = await ServicePurchase.findOne({ where: { quoteId, userId }, transaction, lock: transaction.LOCK.UPDATE });
    if (existing) {
      if (renewalOfPurchaseId(existing) !== expectedRenewalPurchaseId) {
        throw createError('This quote does not match the requested service purchase action.', 409, 'stale_quote');
      }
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
    let startDate = require('./ledger.service').computeBusinessDate(new Date(), branch.timezone);
    let renewedPurchase = null;
    if (expectedRenewalPurchaseId) {
      renewedPurchase = await ServicePurchase.findOne({
        where: { id: expectedRenewalPurchaseId, userId, serviceId, status: 'ACTIVE' },
        transaction, lock: transaction.LOCK.UPDATE,
      });
      if (!renewedPurchase) throw createError('Service purchase not found or not renewable', 404, 'service_purchase_not_found');
      if (renewedPurchase.branchId !== quoteRow.branchId) throw createError('Service purchase not found or not renewable', 404, 'service_purchase_not_found');
      if (renewedPurchase.periodEnd && String(renewedPurchase.periodEnd) >= startDate) {
        const [year, month, day] = String(renewedPurchase.periodEnd).split('-').map(Number);
        startDate = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
      }
    }
    const periodEnd = servicePeriodEnd(startDate, option.durationType, option.durationValue);
    const remainingSessions = option.sessionCount == null ? null : Number(option.sessionCount) * Number(quoteRow.quantity);
    const snapshot = {
      service: { id: service.id, name: service.name, serviceType: service.serviceType },
      option: quoteRow.pricingSnapshot.option,
      quantity: quoteRow.quantity,
      lines: quoteRow.lines,
      period: { startDate, endDate: periodEnd },
      ...(expectedRenewalPurchaseId ? { renewalOfPurchaseId: expectedRenewalPurchaseId } : {}),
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
      purchaseId: purchase.id, eventType: expectedRenewalPurchaseId ? 'PURCHASE_RENEWED' : 'PURCHASE_CREATED', quantity: remainingSessions || Number(quoteRow.quantity),
      reason: expectedRenewalPurchaseId ? `Renewal of service purchase ${expectedRenewalPurchaseId}; payment required` : 'Quote accepted; payment required', actorUserId, beforeBalance: 0, afterBalance: remainingSessions,
      idempotencyKey: idempotencyKey || null,
    }, { transaction });
  });
  const payment = purchase.paymentId ? await tenantDb.models.Payment.findByPk(purchase.paymentId) : null;
  const invoice = purchase.invoiceId ? await tenantDb.models.Invoice.findByPk(purchase.invoiceId) : null;
  return { quoteId, purchase: await purchaseContractOutput(tenantDb.models, purchase, quoteId), payment, invoice, paymentRequired: !payment || payment.status !== 'COMPLETED' };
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
    quoteId: row.quoteId, paymentId: row.paymentId,
    trainerId: row.trainerId, status: row.status, amount: row.amount, currency: row.currency,
    periodStart: row.periodStart, periodEnd: row.periodEnd, remainingSessions: row.remainingSessions,
    createdAt: row.createdAt, updatedAt: row.updatedAt,
  };
};

const purchaseContractOutput = async (models, purchase, quoteId = null) => {
  const row = purchase?.get ? purchase.get({ plain: true }) : (purchase?.toJSON ? purchase.toJSON() : purchase);
  const [output, branch] = await Promise.all([
    purchaseOutputWithTrainer(models, row),
    models.Branch?.findByPk ? models.Branch.findByPk(row.branchId, { attributes: ['id', 'branchName'] }) : null,
  ]);
  return {
    ...output,
    ...purchaseSnapshotNames(row),
    quoteId: quoteId || row.quoteId || null,
    branchName: branch?.branchName || null,
  };
};

const purchaseOutputWithTrainer = async (models, purchase) => {
  const trainerNames = await trainerNamesFor(models, [purchase?.trainerId]);
  const output = purchaseOutput(purchase);
  if (output?.trainerId) output.trainerName = trainerNames.get(output.trainerId) || null;
  return output;
};

const renewalOfPurchaseId = (purchase) => {
  const snapshot = purchase?.snapshot || {};
  const parsed = typeof snapshot === 'string' ? JSON.parse(snapshot || '{}') : snapshot;
  return parsed.renewalOfPurchaseId || null;
};

const purchaseSnapshotNames = (purchase) => {
  const snapshot = purchase?.snapshot || {};
  const parsed = typeof snapshot === 'string' ? JSON.parse(snapshot || '{}') : snapshot;
  return {
    serviceName: parsed.service?.name || parsed.serviceName || 'Service',
    optionName: parsed.option?.label || parsed.optionName || null,
  };
};

const memberNamesFor = async (userIds) => {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return new Map();
  const { User } = require('../models/platform');
  const users = await User.findAll({ where: { id: { [Op.in]: ids } }, attributes: ['id', 'fullName'], raw: true });
  return new Map(users.map((user) => [user.id, user.fullName || 'Member']));
};

const listStaffPurchases = async (models, { branchId, status = null, memberId = null, visibleUserIds = null, page = 1, limit = 20 } = {}) => {
  if (!branchId) throw createError('Select a branch for service purchases.', 422, 'branch_required');
  const allowedStatuses = ['PENDING', 'ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED'];
  if (status && !allowedStatuses.includes(status)) throw createError('status is invalid', 400, 'validation_failed');
  const userIdWhere = visibleUserIds == null ? undefined : { [Op.in]: [...visibleUserIds] };
  const where = {
    branchId,
    ...(status ? { status } : {}),
    ...(memberId ? { userId: memberId } : (userIdWhere ? { userId: userIdWhere } : {})),
  };
  if (memberId && userIdWhere && !visibleUserIds.has(memberId)) {
    return { purchases: [], pagination: { page, limit, total: 0 } };
  }
  const { count, rows } = await models.ServicePurchase.findAndCountAll({
    where, order: [['createdAt', 'DESC'], ['id', 'DESC']], limit, offset: (page - 1) * limit,
  });
  const purchaseIds = rows.map((row) => row.id);
  const payments = purchaseIds.length && models.Payment?.findAll ? await models.Payment.findAll({
    where: { paymentFor: 'SERVICE', referenceEntityId: { [Op.in]: purchaseIds }, branchId },
    attributes: ['id', 'referenceEntityId', 'status', 'amount', 'method', 'createdAt'], order: [['createdAt', 'DESC']], raw: true,
  }) : [];
  const paymentByPurchase = new Map();
  payments.forEach((payment) => {
    if (!paymentByPurchase.has(payment.referenceEntityId)) paymentByPurchase.set(payment.referenceEntityId, payment);
  });
  const trainerNames = await trainerNamesFor(models, rows.map((row) => row.trainerId));
  const memberNames = await memberNamesFor(rows.map((row) => row.userId));
  const invoices = purchaseIds.length && models.Invoice?.findAll ? await models.Invoice.findAll({
    where: { invoiceType: 'SERVICE', referenceEntityId: { [Op.in]: purchaseIds }, branchId },
    attributes: ['id', 'referenceEntityId', 'invoiceNo', 'status'], raw: true,
  }) : [];
  const invoiceByPurchase = new Map();
  invoices.forEach((invoice) => {
    if (!invoiceByPurchase.has(invoice.referenceEntityId)) invoiceByPurchase.set(invoice.referenceEntityId, invoice);
  });
  const invoiceIds = invoices.map((invoice) => invoice.id);
  const invoiceLines = invoiceIds.length && models.InvoiceLine?.findAll ? await models.InvoiceLine.findAll({
    where: { invoiceId: { [Op.in]: invoiceIds } },
    attributes: ['id', 'invoiceId', 'type', 'description', 'quantity', 'unitAmount', 'amount', 'currency'],
    order: [['createdAt', 'ASC'], ['id', 'ASC']], raw: true,
  }) : [];
  const linesByInvoice = new Map();
  invoiceLines.forEach((line) => {
    const lines = linesByInvoice.get(line.invoiceId) || [];
    lines.push({ id: line.id, type: line.type, description: line.description, quantity: line.quantity, unitAmount: line.unitAmount, amount: line.amount, currency: line.currency });
    linesByInvoice.set(line.invoiceId, lines);
  });
  return {
    purchases: rows.map((row) => {
      const candidatePayment = paymentByPurchase.get(row.id);
      const payment = candidatePayment && (!row.paymentId || row.paymentId === candidatePayment.id) ? candidatePayment : null;
      const candidateInvoice = invoiceByPurchase.get(row.id);
      const invoice = candidateInvoice && (!row.invoiceId || row.invoiceId === candidateInvoice.id) ? candidateInvoice : null;
      return {
        ...purchaseOutput(row), memberId: row.userId, memberName: memberNames.get(row.userId) || 'Member',
        ...purchaseSnapshotNames(row),
        trainerName: row.trainerId ? trainerNames.get(row.trainerId) || null : undefined,
        paymentStatus: payment?.status || null,
        payment: payment ? { id: payment.id, status: payment.status, amount: payment.amount, method: payment.method } : null,
        invoice: invoice ? { id: invoice.id, invoiceNo: invoice.invoiceNo, status: invoice.status, lines: linesByInvoice.get(invoice.id) || [] } : null,
      };
    }),
    pagination: { page, limit, total: count },
  };
};

const getStaffPurchase = async (models, purchase) => {
  const row = purchase?.get ? purchase.get({ plain: true }) : purchase;
  if (!row) return null;
  const [payment, invoice, sessionEvents, purchaseWithTrainer, memberNames] = await Promise.all([
    row.paymentId ? models.Payment.findByPk(row.paymentId) : models.Payment.findOne({ where: { paymentFor: 'SERVICE', referenceEntityId: row.id, branchId: row.branchId } }),
    row.invoiceId ? models.Invoice.findByPk(row.invoiceId) : models.Invoice.findOne({ where: { invoiceType: 'SERVICE', referenceEntityId: row.id, branchId: row.branchId } }),
    models.ServicePurchaseEvent.findAll({ where: { purchaseId: row.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] }),
    purchaseOutputWithTrainer(models, row),
    memberNamesFor([row.userId]),
  ]);
  const invoiceRow = invoice?.get ? invoice.get({ plain: true }) : invoice;
  const lines = invoiceRow ? await models.InvoiceLine.findAll({ where: { invoiceId: invoiceRow.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] }) : [];
  const paymentRow = payment?.get ? payment.get({ plain: true }) : payment;
  return {
    purchase: {
      ...purchaseWithTrainer, memberId: row.userId, memberName: memberNames.get(row.userId) || 'Member',
      ...purchaseSnapshotNames(row),
    },
    payment: paymentRow ? {
      id: paymentRow.id, status: paymentRow.status, amount: paymentRow.amount, currency: paymentRow.currency,
      method: paymentRow.method, businessDate: paymentRow.businessDate, collectedAt: paymentRow.collectedAt, collectedBy: paymentRow.collectedBy,
    } : null,
    invoice: invoiceRow ? {
      id: invoiceRow.id, invoiceNo: invoiceRow.invoiceNo, invoiceType: invoiceRow.invoiceType, status: invoiceRow.status,
      subtotal: invoiceRow.subtotal, discountAmount: invoiceRow.discountAmount, taxAmount: invoiceRow.taxAmount,
      totalAmount: invoiceRow.totalAmount, currency: invoiceRow.currency,
      lines: lines.map((line) => {
        const item = line.get ? line.get({ plain: true }) : line;
        return { id: item.id, type: item.type, description: item.description, quantity: item.quantity, unitAmount: item.unitAmount, amount: item.amount, currency: item.currency };
      }),
    } : null,
    sessionEvents: sessionEvents.map((event) => {
      const item = event.get ? event.get({ plain: true }) : event;
      return { id: item.id, eventType: item.eventType, quantity: item.quantity, reason: item.reason, actorUserId: item.actorUserId, beforeBalance: item.beforeBalance, afterBalance: item.afterBalance, createdAt: item.createdAt };
    }),
  };
};

const servicePaymentContexts = async (models, payments = []) => {
  const rows = payments.map((payment) => (payment?.get ? payment.get({ plain: true }) : (payment?.toJSON ? payment.toJSON() : payment)));
  const servicePayments = rows.filter((payment) => payment?.paymentFor === 'SERVICE' && payment.referenceEntityId);
  if (!servicePayments.length) return rows;
  if (!models.ServicePurchase?.findAll) {
    return rows.map((payment) => (payment?.paymentFor === 'SERVICE' ? { ...payment, servicePurchase: null, invoice: null } : payment));
  }
  const purchaseIds = [...new Set(servicePayments.map((payment) => payment.referenceEntityId))];
  const purchases = await models.ServicePurchase.findAll({
    where: { id: { [Op.in]: purchaseIds } },
    attributes: ['id', 'userId', 'branchId', 'serviceId', 'optionId', 'trainerId', 'quoteId', 'paymentId', 'invoiceId', 'status', 'amount', 'currency', 'periodStart', 'periodEnd', 'remainingSessions', 'snapshot'],
    raw: true,
  });
  const purchaseById = new Map(purchases.map((purchase) => [purchase.id, purchase]));
  const matchedPurchases = servicePayments.map((payment) => purchaseById.get(payment.referenceEntityId)).filter(Boolean);
  const trainerNames = await trainerNamesFor(models, matchedPurchases.map((purchase) => purchase.trainerId));
  const invoiceIds = [...new Set(matchedPurchases.map((purchase) => purchase.invoiceId).filter(Boolean))];
  const invoices = invoiceIds.length && models.Invoice?.findAll ? await models.Invoice.findAll({
    where: { id: { [Op.in]: invoiceIds }, invoiceType: 'SERVICE' },
    attributes: ['id', 'userId', 'branchId', 'referenceEntityId', 'invoiceNo', 'invoiceType', 'status', 'subtotal', 'discountAmount', 'taxAmount', 'totalAmount', 'dueDate', 'paidAt', 'currency'],
    raw: true,
  }) : [];
  const invoiceById = new Map(invoices.map((invoice) => [invoice.id, invoice]));
  const validInvoices = invoices.filter((invoice) => {
    const purchase = purchaseById.get(invoice.referenceEntityId);
    return purchase && purchase.invoiceId === invoice.id && invoice.userId === purchase.userId && invoice.branchId === purchase.branchId;
  });
  const invoiceIdsWithContext = validInvoices.map((invoice) => invoice.id);
  const invoiceLines = invoiceIdsWithContext.length && models.InvoiceLine?.findAll ? await models.InvoiceLine.findAll({
    where: { invoiceId: { [Op.in]: invoiceIdsWithContext } },
    attributes: ['id', 'invoiceId', 'type', 'description', 'quantity', 'unitAmount', 'amount', 'currency'],
    order: [['createdAt', 'ASC'], ['id', 'ASC']], raw: true,
  }) : [];
  const linesByInvoice = new Map();
  invoiceLines.forEach((line) => {
    const lines = linesByInvoice.get(line.invoiceId) || [];
    lines.push({ id: line.id, type: line.type, description: line.description, quantity: line.quantity, unitAmount: line.unitAmount, amount: line.amount, currency: line.currency });
    linesByInvoice.set(line.invoiceId, lines);
  });

  return rows.map((payment) => {
    if (payment?.paymentFor !== 'SERVICE') return payment;
    const purchase = purchaseById.get(payment.referenceEntityId);
    const ownedLink = purchase && purchase.paymentId === payment.id && purchase.userId === payment.userId
      && purchase.branchId === payment.branchId;
    if (!ownedLink) return { ...payment, servicePurchase: null, invoice: null };
    const snapshot = typeof purchase.snapshot === 'string' ? JSON.parse(purchase.snapshot || '{}') : (purchase.snapshot || {});
    const invoice = invoiceById.get(purchase.invoiceId);
    const invoiceContext = validInvoices.includes(invoice) ? {
      id: invoice.id, invoiceNo: invoice.invoiceNo, invoiceType: invoice.invoiceType, status: invoice.status,
      subtotal: invoice.subtotal, discountAmount: invoice.discountAmount, taxAmount: invoice.taxAmount,
      totalAmount: invoice.totalAmount, dueDate: invoice.dueDate, paidAt: invoice.paidAt, currency: invoice.currency,
      lines: linesByInvoice.get(invoice.id) || [],
    } : null;
    return {
      ...payment,
      servicePurchase: {
        id: purchase.id, branchId: purchase.branchId, serviceId: purchase.serviceId, optionId: purchase.optionId,
        serviceName: snapshot.service?.name || snapshot.serviceName || 'Service',
        optionName: snapshot.option?.label || snapshot.optionName || null,
        trainerId: purchase.trainerId,
        ...(purchase.trainerId ? { trainerName: trainerNames.get(purchase.trainerId) || null } : {}),
        status: purchase.status, amount: purchase.amount, currency: purchase.currency,
        periodStart: purchase.periodStart, periodEnd: purchase.periodEnd, remainingSessions: purchase.remainingSessions,
      },
      invoice: invoiceContext,
    };
  });
};

const cancelPurchase = async (tenantDb, purchaseId, actorUserId, reason) => {
  const { ServicePurchase, ServicePurchaseEvent } = tenantDb.models;
  const normalizedReason = typeof reason === 'string' ? reason.trim() : '';
  if (!normalizedReason || normalizedReason.length > 500) {
    throw createError('reason must be a non-empty string of at most 500 characters', 422, 'validation_failed');
  }
  let purchase;
  await tenantDb.sequelize.transaction(async (transaction) => {
    purchase = await ServicePurchase.findByPk(purchaseId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!purchase) throw createError('Service purchase not found', 404, 'service_purchase_not_found');
    if (!['PENDING', 'ACTIVE'].includes(purchase.status)) {
      throw createError('Only pending or active service purchases can be cancelled.', 409, 'service_purchase_not_cancellable');
    }
    const payment = await tenantDb.models.Payment?.findOne({
      where: { paymentFor: 'SERVICE', referenceEntityId: purchase.id, branchId: purchase.branchId },
      transaction, lock: transaction.LOCK.UPDATE,
    });
    if (payment && ['PENDING', 'STAFF_COLLECTED'].includes(payment.status)) {
      throw createError('Resolve the pending service payment before cancelling this purchase.', 409, 'service_payment_decision_required');
    }
    const beforeBalance = purchase.remainingSessions;
    await purchase.update({ status: 'CANCELLED' }, { transaction });
    await ServicePurchaseEvent.create({
      purchaseId: purchase.id,
      eventType: 'PURCHASE_CANCELLED',
      quantity: beforeBalance || 0,
      reason: normalizedReason,
      actorUserId,
      beforeBalance,
      afterBalance: 0,
    }, { transaction });
  });
  return { purchase: await purchaseOutputWithTrainer(tenantDb.models, purchase), reason: normalizedReason };
};

const validateTrainers = async (models, branchId, options, fieldPrefixFor = () => '') => {
  for (const [index, option] of options.entries()) {
    if (!option.trainerId) continue;
    const trainer = await models.Trainer.findByPk(option.trainerId, { attributes: ['id', 'branchId'] });
    if (!trainer || (trainer.branchId && trainer.branchId !== branchId)) {
      const prefix = fieldPrefixFor(index);
      throw validationError(prefix ? `${prefix}.trainerId` : 'trainerId', 'is not available at this branch', 'trainer_not_available');
    }
  }
};

module.exports = { SERVICE_TYPES, DURATIONS, list, listPublic, quote, serializeQuote, createPurchase, cancelPurchase, servicePeriodEnd, purchaseOutput, purchaseOutputWithTrainer, listStaffPurchases, getStaffPurchase, servicePaymentContexts, trainerNamesFor, formatTrainerName, get, create, update, createOption, updateOption, deactivateOption, duplicateOption, serviceOutput, optionOutput };
