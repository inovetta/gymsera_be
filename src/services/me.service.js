const bcrypt = require('bcrypt');
const { Op } = require('sequelize');

const { User, UserGymMembership, Tenant, SavedGym, GymListing, City, Area } = require('../models/platform');
const { setAccountGender } = require('./user-gender.service');
const TenantDbManager = require('../database/TenantDbManager');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const { PaymentStatus } = require('../constants/payment-status');
const serviceCatalog = require('./service-catalog.service');

const _resolveBySubscriptionId = async (subscriptionId, userId) => {
  let index = await UserGymMembership.findOne({ where: { subscriptionId, userId } });

  if (!index) {
    index = await UserGymMembership.findOne({ where: { id: subscriptionId, userId } });
  }

  if (!index) throw createError('Subscription not found', 404);

  const resolvedSubscriptionId = index.subscriptionId || subscriptionId;

  const tenant = await Tenant.findOne({ where: { id: index.organizationId, status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
  if (!tenant) throw createError('Gym tenant is not available', 503);
  const { models } = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
  return { models, index, resolvedSubscriptionId };
};

/**
 * Load all tenant DBs the user has memberships in.
 * Returns an array of { organizationId, models } — empty array if no memberships.
 */
const _getAllTenantDbs = async (userId) => {
  const rows = await UserGymMembership.findAll({
    where: { userId },
    attributes: ['organizationId'],
    group: ['organizationId'],
  });
  const results = await Promise.all(
    rows.map(async ({ organizationId }) => {
      try {
        const tenant = await Tenant.findOne({ where: { id: organizationId, status: 'ACTIVE' }, attributes: ['id', 'connectionStringEncrypted'] });
        if (!tenant) return null;
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        return { organizationId, models: tenantDb.models, tenantDb };
      } catch {
        return null;
      }
    })
  );
  return results.filter(Boolean);
};

const _serviceSnapshot = (purchase) => {
  if (!purchase?.snapshot) return {};
  if (typeof purchase.snapshot !== 'string') return purchase.snapshot;
  try {
    return JSON.parse(purchase.snapshot);
  } catch {
    return {};
  }
};

const _attachServicePaymentHistory = async (models, payments, userId) => {
  const servicePayments = payments.filter((payment) => payment.paymentFor === 'SERVICE' && payment.referenceEntityId);
  const purchaseIds = [...new Set(servicePayments.map((payment) => payment.referenceEntityId))];
  if (!purchaseIds.length || !models.ServicePurchase?.findAll) return payments;

  const purchases = await models.ServicePurchase.findAll({
    where: { id: purchaseIds, userId },
    attributes: ['id', 'userId', 'branchId', 'serviceId', 'optionId', 'amount', 'currency', 'status', 'periodStart', 'periodEnd', 'remainingSessions', 'paymentId', 'invoiceId', 'snapshot', 'createdAt', 'updatedAt'],
    raw: true,
  });
  const purchaseById = new Map(purchases.map((purchase) => [purchase.id, purchase]));
  const ownedPurchases = servicePayments
    .map((payment) => purchaseById.get(payment.referenceEntityId))
    .filter((purchase) => purchase && servicePayments.some((payment) => payment.referenceEntityId === purchase.id && payment.id === purchase.paymentId));
  const invoiceIds = [...new Set(ownedPurchases.map((purchase) => purchase.invoiceId).filter(Boolean))];
  if (!invoiceIds.length || !models.Invoice?.findAll) {
    return payments.map((payment) => {
      if (payment.paymentFor !== 'SERVICE') return payment;
      const purchase = purchaseById.get(payment.referenceEntityId);
      if (!purchase || purchase.paymentId !== payment.id) return payment;
      const snapshot = _serviceSnapshot(purchase);
      return {
        ...(typeof payment.toJSON === 'function' ? payment.toJSON() : payment),
        servicePurchase: {
          id: purchase.id, branchId: purchase.branchId, serviceId: purchase.serviceId, optionId: purchase.optionId,
          amount: purchase.amount, currency: purchase.currency, status: purchase.status,
          periodStart: purchase.periodStart, periodEnd: purchase.periodEnd, remainingSessions: purchase.remainingSessions,
          serviceName: snapshot.serviceName || snapshot.service?.name || null,
          optionName: snapshot.optionName || snapshot.option?.name || null,
        },
        invoice: null,
      };
    });
  }

  const invoices = await models.Invoice.findAll({
    where: { id: invoiceIds, userId, invoiceType: 'SERVICE' },
    attributes: ['id', 'userId', 'referenceEntityId', 'invoiceNo', 'invoiceType', 'status', 'subtotal', 'discountAmount', 'taxAmount', 'totalAmount', 'dueDate', 'paidAt', 'createdAt'],
    raw: true,
  });
  const purchaseByInvoice = new Map(ownedPurchases.map((purchase) => [purchase.invoiceId, purchase]));
  const validInvoices = invoices.filter((invoice) => purchaseByInvoice.get(invoice.id)?.id === invoice.referenceEntityId);
  const lines = validInvoices.length && models.InvoiceLine?.findAll
    ? await models.InvoiceLine.findAll({
      where: { invoiceId: validInvoices.map((invoice) => invoice.id) },
      attributes: ['id', 'invoiceId', 'type', 'description', 'quantity', 'unitAmount', 'amount', 'currency'],
      order: [['createdAt', 'ASC']],
      raw: true,
    })
    : [];
  const linesByInvoice = new Map();
  for (const line of lines) {
    const list = linesByInvoice.get(line.invoiceId) || [];
    list.push({
      id: line.id, type: line.type, description: line.description, quantity: line.quantity,
      unitAmount: line.unitAmount, amount: line.amount, currency: line.currency,
    });
    linesByInvoice.set(line.invoiceId, list);
  }
  const invoiceById = new Map(validInvoices.map((invoice) => [invoice.id, invoice]));

  return payments.map((payment) => {
    if (payment.paymentFor !== 'SERVICE') return payment;
    const purchase = purchaseById.get(payment.referenceEntityId);
    if (!purchase || purchase.paymentId !== payment.id) return payment;
    const snapshot = _serviceSnapshot(purchase);
    const invoice = invoiceById.get(purchase.invoiceId);
    return {
      ...(typeof payment.toJSON === 'function' ? payment.toJSON() : payment),
      servicePurchase: {
        id: purchase.id, branchId: purchase.branchId, serviceId: purchase.serviceId, optionId: purchase.optionId,
        amount: purchase.amount, currency: purchase.currency, status: purchase.status,
        periodStart: purchase.periodStart, periodEnd: purchase.periodEnd, remainingSessions: purchase.remainingSessions,
        serviceName: snapshot.serviceName || snapshot.service?.name || null,
        optionName: snapshot.optionName || snapshot.option?.name || null,
      },
      invoice: invoice ? {
        id: invoice.id, invoiceNo: invoice.invoiceNo, invoiceType: invoice.invoiceType, status: invoice.status,
        subtotal: invoice.subtotal, discountAmount: invoice.discountAmount, taxAmount: invoice.taxAmount,
        totalAmount: invoice.totalAmount, dueDate: invoice.dueDate, paidAt: invoice.paidAt,
        currency: purchase.currency, lines: linesByInvoice.get(invoice.id) || [],
      } : null,
    };
  });
};

const BCRYPT_ROUNDS = 12;

const getMyProfile = async (userId, tenantDb = null) => {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'fullName', 'email', 'phone', 'role', 'isVerified', 'status', 'profileImageUrl', 'googleId', 'appleId', 'createdAt', 'lastLoginAt', 'contactless', 'loginDisabled', 'gender', 'claimedAt'],
  });
  if (!user) throw createError('User not found', 404);

  let resolvedTenantDb = tenantDb;
  if (!resolvedTenantDb) {
    const membership = await UserGymMembership.findOne({
      where: { userId },
      order: [['createdAt', 'DESC']],
    });
    if (membership) {
      const tenant = await Tenant.findOne({
        where: { id: membership.organizationId, status: 'ACTIVE' },
        attributes: ['id', 'connectionStringEncrypted'],
      });
      if (tenant && tenant.connectionStringEncrypted) {
        try {
          resolvedTenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        } catch (err) {
          console.warn('[Profile Tenant Resolution] Failed to connect to tenant DB:', err.message);
        }
      }
    }
  }

  let profile = null;
  let membershipStatus = null;
  if (resolvedTenantDb) {
    const { MemberProfile, MemberSubscription, Branch } = resolvedTenantDb.models;
    profile = await MemberProfile.findOne({ where: { userId } });
    const latest = await MemberSubscription.findOne({ where: { userId }, order: [['createdAt', 'DESC']] });
    if (latest) {
      const branch = latest.branchId && Branch ? await Branch.findByPk(latest.branchId, { attributes: ['timezone'] }) : null;
      const { membershipDisplayStatus } = require('../utils/membership-status.utils');
      membershipStatus = membershipDisplayStatus(latest, require('./ledger.service').computeBusinessDate(new Date(), branch?.timezone));
    }
  }

  return {
    id: user.id,
    fullName: user.fullName,
    email: user.contactless ? null : user.email,
    noContact: !!user.contactless,
    phone: user.phone || null,
    role: user.role,
    isVerified: user.isVerified,
    status: user.status,
    membershipStatus,
    profileImageUrl: user.profileImageUrl || null,
    provider: user.googleId ? 'GOOGLE' : (user.appleId ? 'APPLE' : 'LOCAL'),
    lastLoginAt: user.lastLoginAt || null,
    memberSince: user.createdAt,
    profile: profile || user.gender
      ? {
          dateOfBirth: profile?.dateOfBirth || null,
          gender: user.gender || null,
          heightCm: profile?.heightCm || null,
          weightKg: profile?.weightKg || null,
          fitnessGoal: profile?.fitnessGoal || null,
          medicalNotes: profile?.medicalNotes || null,
          emergencyContactName: profile?.emergencyContactName || null,
          emergencyContactPhone: profile?.emergencyContactPhone || null,
        }
      : null,
  };
};

/**
 * Update own profile — name, phone + tenant-side extended fields.
 */
const updateMyProfile = async (userId, updates, tenantDb = null) => {
  const user = await User.findByPk(userId);
  if (!user) throw createError('User not found', 404);

  const { fullName, phone, gender, dateOfBirth, heightCm, weightKg, fitnessGoal } = updates;

  const platformUpdates = {};
  if (fullName !== undefined) platformUpdates.fullName = fullName;
  if (phone !== undefined) platformUpdates.phone = phone;
  if (gender !== undefined) await setAccountGender(userId, gender, { source: 'PROFILE' });
  if (Object.keys(platformUpdates).length) await user.update(platformUpdates);

  let resolvedTenantDb = tenantDb;
  if (!resolvedTenantDb) {
    const membership = await UserGymMembership.findOne({
      where: { userId },
      order: [['createdAt', 'DESC']],
    });
    if (membership) {
      const tenant = await Tenant.findOne({
        where: { id: membership.organizationId, status: 'ACTIVE' },
        attributes: ['id', 'connectionStringEncrypted'],
      });
      if (tenant && tenant.connectionStringEncrypted) {
        try {
          resolvedTenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        } catch (err) {
          console.warn('[Profile Tenant Resolution] Failed to connect to tenant DB:', err.message);
        }
      }
    }
  }

  if (resolvedTenantDb) {
    const profileFields = {};
    if (dateOfBirth !== undefined) profileFields.dateOfBirth = dateOfBirth;
    if (heightCm !== undefined) profileFields.heightCm = heightCm;
    if (weightKg !== undefined) profileFields.weightKg = weightKg;
    if (fitnessGoal !== undefined) profileFields.fitnessGoal = fitnessGoal;

    if (Object.keys(profileFields).length) {
      const { MemberProfile } = resolvedTenantDb.models;
      await MemberProfile.upsert({ userId, ...profileFields });
    }
  }

  return getMyProfile(userId, resolvedTenantDb);
};

/**
 * Change own password — verify current password first.
 */
const changePassword = async (userId, currentPassword, newPassword) => {
  const user = await User.findByPk(userId, {
    attributes: ['id', 'passwordHash', 'googleId', 'appleId'],
  });
  if (!user) throw createError('User not found', 404);

  // Social-only accounts have no password — guide user appropriately
  if (!user.passwordHash) {
    throw createError('Your account uses social login. Please use the password reset flow to set a password.', 400);
  }

  const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!isMatch) throw createError('Current password is incorrect', 401);

  if (currentPassword === newPassword) {
    throw createError('New password must differ from the current password', 400);
  }

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
  await user.update({ passwordHash });

  // AUTH-02: Password change revokes all existing refresh tokens and bumps permissionVersion
  const { RefreshToken } = require('../models/platform');
  await RefreshToken.update({ isRevoked: true }, { where: { userId } });
  const accessService = require('./access.service');
  await accessService.bumpUserPermissionVersion(userId);

  return { message: 'Password changed successfully.' };
};

/**
 * Update own profile image URL.
 */
const updateProfileImage = async (userId, imageUrl) => {
  const user = await User.findByPk(userId);
  if (!user) throw createError('User not found', 404);
  await user.update({ profileImageUrl: imageUrl });
  return { profileImageUrl: imageUrl };
};

/**
 * Get own account statement — subscriptions + payments across ALL the member's gyms.
 * Uses cross-tenant lookup via UserGymMembership — no tenantDb arg needed.
 */
const getMyAccountStatement = async (userId, { page, limit, offset, from, to }) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  if (tenantDbs.length === 0) return { subscriptions: [], payments: [] };

  const dateWhere = {};
  if (from) dateWhere[Op.gte] = new Date(from);
  if (to) dateWhere[Op.lte] = new Date(to);

  const perTenant = await Promise.all(
    tenantDbs.map(async ({ models }) => {
      const { MemberSubscription, Payment, MembershipPlan, Branch } = models;
      const [subscriptions, payments] = await Promise.all([
        MemberSubscription.findAll({
          where: { userId, ...(Object.keys(dateWhere).length ? { startDate: dateWhere } : {}) },
          include: [
            { model: MembershipPlan, as: 'plan', attributes: ['id', 'name', 'price', 'durationType', 'durationValue'] },
            { model: Branch, as: 'branch', attributes: ['id', 'branchName'] },
          ],
          order: [['subscribedAt', 'DESC']],
        }),
        Payment.findAll({
          where: { userId, ...(Object.keys(dateWhere).length ? { paidAt: dateWhere } : {}) },
          order: [['createdAt', 'DESC']],
        }),
      ]);
      // Account statements are a financial surface, not a member-gender surface.
      subscriptions.forEach((subscription) => subscription.setDataValue('gymGender', undefined));
      return { subscriptions, payments: await _attachServicePaymentHistory(models, payments, userId) };
    })
  );

  const subscriptions = perTenant.flatMap((r) => r.subscriptions)
    .sort((a, b) => new Date(b.subscribedAt || b.createdAt) - new Date(a.subscribedAt || a.createdAt))
    .slice(offset, offset + limit);

  const payments = perTenant.flatMap((r) => r.payments)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(offset, offset + limit);

  return { subscriptions, payments };
};

/**
 * Get own payments (all statuses) across ALL the member's gyms.
 */
const getMyPaymentRequests = async (userId, { page, limit, offset }) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  if (tenantDbs.length === 0) return { payments: [], total: 0 };

  const perTenant = await Promise.all(tenantDbs.map(async ({ models }) => {
    const payments = await models.Payment.findAll({ where: { userId }, order: [['createdAt', 'DESC']] });
    return _attachServicePaymentHistory(models, payments, userId);
  }));

  const all = perTenant.flat().sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const payments = all.slice(offset, offset + limit);

  return { payments, total: all.length };
};

const servicePurchaseNames = (purchase) => {
  const snapshot = _serviceSnapshot(purchase);
  return {
    serviceName: snapshot.service?.name || snapshot.serviceName || 'Service',
    optionName: snapshot.option?.label || snapshot.optionName || null,
  };
};

const serializeMyServicePurchase = async (models, purchase, { detail = false } = {}) => {
  const row = purchase.get ? purchase.get({ plain: true }) : purchase;
  const purchaseOutput = await serviceCatalog.purchaseOutputWithTrainer(models, row);
  const status = String(row.status || '').toUpperCase();
  const result = {
    ...purchaseOutput,
    ...servicePurchaseNames(row),
    allowedActions: {
      view: { allowed: true, reasonCode: null },
      renew: {
        allowed: status === 'ACTIVE',
        reasonCode: status === 'ACTIVE' ? null : 'service_purchase_not_renewable',
      },
    },
  };
  if (!detail) return result;

  const [payment, invoice] = await Promise.all([
    row.paymentId ? models.Payment.findOne({ where: { id: row.paymentId, userId: row.userId, paymentFor: 'SERVICE', referenceEntityId: row.id } }) : null,
    row.invoiceId ? models.Invoice.findOne({ where: { id: row.invoiceId, userId: row.userId, invoiceType: 'SERVICE', referenceEntityId: row.id } }) : null,
  ]);
  const paymentRow = payment?.get ? payment.get({ plain: true }) : payment;
  const invoiceRow = invoice?.get ? invoice.get({ plain: true }) : invoice;
  const lines = invoiceRow ? await models.InvoiceLine.findAll({ where: { invoiceId: invoiceRow.id }, order: [['createdAt', 'ASC'], ['id', 'ASC']] }) : [];
  return {
    ...result,
    payment: paymentRow ? {
      id: paymentRow.id, status: paymentRow.status, amount: paymentRow.amount,
      currency: paymentRow.currency, businessDate: paymentRow.businessDate,
    } : null,
    invoice: invoiceRow ? {
      id: invoiceRow.id, invoiceNo: invoiceRow.invoiceNo, invoiceType: invoiceRow.invoiceType,
      status: invoiceRow.status, subtotal: invoiceRow.subtotal, discountAmount: invoiceRow.discountAmount,
      taxAmount: invoiceRow.taxAmount, totalAmount: invoiceRow.totalAmount, currency: invoiceRow.currency,
      lines: lines.map((line) => {
        const item = line.get ? line.get({ plain: true }) : line;
        return { id: item.id, type: item.type, description: item.description, quantity: item.quantity, unitAmount: item.unitAmount, amount: item.amount, currency: item.currency };
      }),
    } : null,
  };
};

const getMyServicePurchases = async (userId, { status = null, page = 1, limit = 20 }) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  const allowedStatuses = ['PENDING', 'ACTIVE', 'FAILED', 'CANCELLED', 'EXPIRED'];
  if (status && !allowedStatuses.includes(status)) throw createError('status is invalid', 400, 'validation_failed');
  const perTenant = await Promise.all(tenantDbs.map(async ({ models }) => {
    if (!models.ServicePurchase?.findAll) return { models, rows: [] };
    const rows = await models.ServicePurchase.findAll({
      where: { userId, ...(status ? { status } : {}) },
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
    });
    return { models, rows };
  }));
  const all = perTenant.flatMap(({ models, rows }) => rows.map((purchase) => ({ models, purchase })))
    .sort((a, b) => new Date(b.purchase.createdAt) - new Date(a.purchase.createdAt));
  const selected = all.slice((page - 1) * limit, page * limit);
  const outputs = await Promise.all(selected.map(({ models, purchase }) => serializeMyServicePurchase(models, purchase)));
  return { purchases: outputs, pagination: { page, limit, total: all.length } };
};

const getMyServicePurchase = async (userId, purchaseId) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  for (const { models } of tenantDbs) {
    if (!models.ServicePurchase?.findOne) continue;
    const purchase = await models.ServicePurchase.findOne({ where: { id: purchaseId, userId } });
    if (purchase) return { purchase: await serializeMyServicePurchase(models, purchase, { detail: true }) };
  }
  throw createError('Service purchase not found', 404, 'service_purchase_not_found');
};

const createMyServiceRenewalQuote = async (userId, purchaseId, optionId) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  for (const { models } of tenantDbs) {
    if (!models.ServicePurchase?.findOne) continue;
    const purchase = await models.ServicePurchase.findOne({ where: { id: purchaseId, userId } });
    if (!purchase) continue;
    if (purchase.status !== 'ACTIVE') throw createError('Only an active service purchase can be renewed.', 409, 'service_purchase_not_renewable');
    const quote = await serviceCatalog.quote(models, {
      userId, serviceId: purchase.serviceId, optionId, branchId: purchase.branchId, quantity: 1, allowPrivate: true,
    });
    const quoteRow = await models.ServicePriceQuote.findOne({ where: { quoteId: quote.quoteId, userId } });
    if (!quoteRow) throw createError('Could not create the renewal quote.', 500, 'service_quote_unavailable');
    const snapshot = typeof quoteRow.pricingSnapshot === 'string' ? JSON.parse(quoteRow.pricingSnapshot) : quoteRow.pricingSnapshot;
    await quoteRow.update({ pricingSnapshot: { ...snapshot, renewalOfPurchaseId: purchase.id } });
    return { ...quote, purchaseId: purchase.id };
  }
  throw createError('Service purchase not found', 404, 'service_purchase_not_found');
};

const renewMyServicePurchase = async (userId, purchaseId, { quoteId, idempotencyKey }) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  for (const tenant of tenantDbs) {
    const { models } = tenant;
    if (!models.ServicePurchase?.findOne) continue;
    const original = await models.ServicePurchase.findOne({ where: { id: purchaseId, userId } });
    if (!original) continue;
    if (original.status !== 'ACTIVE') throw createError('Only an active service purchase can be renewed.', 409, 'service_purchase_not_renewable');
    const quote = await models.ServicePriceQuote.findOne({ where: { quoteId, userId, serviceId: original.serviceId } });
    if (!quote) throw createError('Renewal quote not found or does not belong to you.', 404, 'stale_quote');
    const snapshot = typeof quote.pricingSnapshot === 'string' ? JSON.parse(quote.pricingSnapshot) : quote.pricingSnapshot;
    if (snapshot?.renewalOfPurchaseId !== original.id || quote.branchId !== original.branchId) {
      throw createError('Renewal quote no longer matches this service purchase.', 409, 'stale_quote');
    }
    const result = await serviceCatalog.createPurchase(tenant.tenantDb, {
      serviceId: original.serviceId, quoteId, userId, actorUserId: userId,
      idempotencyKey, expectedRenewalPurchaseId: original.id,
    });
    if (result.purchase?.status === 'PENDING') {
      await require('./service-notification.service')
        .notifyPendingPurchase(tenant.tenantDb, result.purchase)
        .catch((err) => console.warn('[ServicePurchase] renewal pending notification failed:', err.message));
    }
    const payment = result.payment?.get ? result.payment.get({ plain: true }) : result.payment;
    const invoice = result.invoice?.get ? result.invoice.get({ plain: true }) : result.invoice;
    return {
      quoteId: result.quoteId,
      purchase: result.purchase,
      payment: payment ? {
        id: payment.id, status: payment.status, amount: payment.amount,
        currency: payment.currency, businessDate: payment.businessDate,
      } : null,
      invoice: invoice ? {
        id: invoice.id, invoiceNo: invoice.invoiceNo, invoiceType: invoice.invoiceType,
        status: invoice.status, subtotal: invoice.subtotal, discountAmount: invoice.discountAmount,
        taxAmount: invoice.taxAmount, totalAmount: invoice.totalAmount, currency: invoice.currency,
      } : null,
      paymentRequired: result.paymentRequired,
    };
  }
  throw createError('Service purchase not found', 404, 'service_purchase_not_found');
};

/**
 * Member submits a payment request.
 * Resolves tenant via subscriptionId — no tenantDb arg needed.
 */
const submitPaymentRequest = async (userId, { subscriptionId, method, notes, quoteId = null }) => {
  const { models, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
  const { Payment, MemberSubscription } = models;

  const subscription = await MemberSubscription.findOne({ where: { id: resolvedSubscriptionId, userId } });
  if (!subscription) throw createError('Subscription not found or does not belong to you', 404);

  const boundPricingSnapshot = models.MembershipPricingSnapshot
    ? await models.MembershipPricingSnapshot.findOne({ where: { subscriptionId: resolvedSubscriptionId }, order: [['createdAt', 'DESC']] })
    : null;
  const boundQuote = boundPricingSnapshot && models.MembershipPriceQuote
    ? await models.MembershipPriceQuote.findOne({ where: { quoteId: quoteId || boundPricingSnapshot.quoteId, userId, memberId: userId, consumedAt: { [require('sequelize').Op.ne]: null } } })
    : null;
  if (boundPricingSnapshot && (!boundQuote || boundQuote.quoteId !== boundPricingSnapshot.quoteId)) {
    throw createError('This quote expired or no longer matches the current membership price. Request a new quote.', 409, 'stale_quote');
  }

  if (subscription.branchId && models.Branch) {
    const branch = await models.Branch.findByPk(subscription.branchId);
    if (branch) {
      const { assertBranchNotBillingLocked } = require('./branch-billing-lock.service');
      assertBranchNotBillingLocked(branch);
    }
  }

  // A member's first uncollected request is the payment row created during
  // subscription creation. Reuse it and record the member's claim on that row;
  // only a row already physically collected is a duplicate conflict.
  let payment = await Payment.findOne({
    where: {
      referenceEntityId: resolvedSubscriptionId,
      userId,
      status: [PaymentStatus.PENDING, PaymentStatus.STAFF_COLLECTED]
    },
    order: [['createdAt', 'DESC']],
  });

  if (payment) {
    const collected = Boolean(payment.collectedAt || payment.collectedBy || payment.staffCollectedBy || payment.status === PaymentStatus.STAFF_COLLECTED);
    if (collected) {
      const err = createError('An open payment already exists for this membership', 409, 'pending_payment_exists');
      err.details = { paymentId: payment.id, collected: true };
      throw err;
    }
    // The row may have been created before the member made the claim, or by an
    // older client with a stale amount. Re-price it from the current server
    // plan; the request amount is never authoritative.
    let amount = payment.amount;
    let currency = payment.currency;
    if (!boundPricingSnapshot) {
      const plan = await models.MembershipPlan.findByPk(subscription.membershipPlanId);
      if (!plan) throw createError('The membership plan is no longer available', 409);
      const { priceFirstPayment } = require('./subscription.service');
      const { totalAmountMinor } = await priceFirstPayment(models, plan, userId, subscription.branchId);
      amount = fromMinorUnits(totalAmountMinor);
      currency = await require('./ledger.service').branchCurrency({ models }, subscription.branchId);
    }
    await payment.update({ method, notes: notes || payment.notes, ...(boundPricingSnapshot ? {} : { amount, currency }) });
    return payment;
  }

  {
    // Only a membership still waiting for its first payment (say the last
    // one was rejected) gets a new one, priced here like POST /subscriptions.
    if (subscription.status !== 'PENDING') {
      throw createError('There is no payment due for this membership', 409);
    }
    const plan = await models.MembershipPlan.findByPk(subscription.membershipPlanId);
    if (!plan) throw createError('The membership plan is no longer available', 409);
    let totalAmountMinor;
    if (boundPricingSnapshot) totalAmountMinor = require('../utils/money.utils').toMinorUnits(boundQuote.amount);
    else totalAmountMinor = (await require('./subscription.service').priceFirstPayment(models, plan, userId, subscription.branchId)).totalAmountMinor;

    const businessDate = await require('./ledger.service').stampBusinessDate({ models }, subscription.branchId);
    payment = await Payment.create({
      userId,
      paymentFor: 'MEMBERSHIP',
      referenceEntityId: resolvedSubscriptionId,
      branchId: subscription.branchId,
      method,
      amount: fromMinorUnits(totalAmountMinor),
      currency: await require('./ledger.service').branchCurrency({ models }, subscription.branchId),
      status: 'PENDING',
      notes: notes || null,
      businessDate,
      periodStartDate: subscription.startDate,
      periodEndDate: subscription.endDate,
      expiresAt: require('./payment.service').memberPaymentExpiresAt(),
    });
  }

  return payment;
};

/**
 * Upload bank receipt / proof image for a payment.
 * Searches across all user's tenant DBs to find the payment by ID.
 */
const uploadPaymentProof = async (userId, paymentId, file) => {
  const tenantDbs = await _getAllTenantDbs(userId);
  if (tenantDbs.length === 0) throw createError('Payment not found or does not belong to you', 404);

  for (const { organizationId, models } of tenantDbs) {
    const payment = await models.Payment.findOne({ where: { id: paymentId, userId } });
    if (payment) {
      if (payment.status !== 'PENDING') {
        throw createError('Proof can only be uploaded for pending payments', 400);
      }
      // P9c (A): the file is stored (private store) before the row points at it.
      await require('./payment-proof.service').storeProof({ organizationId, payment, file });
      return { proofUrl: payment.proofUrl };
    }
  }

  throw createError('Payment not found or does not belong to you', 404);
};

const _mapAttendanceLogs = (logs) => logs.map((log) => ({
  id: log.id,
  checkInTime: log.checkInAt,
  checkOutTime: log.checkOutAt || null,
  branch: log.branch ? { branchName: log.branch.branchName } : null,
}));

/**
 * Get member's attendance logs. When subscriptionId is provided, scoped to that
 * subscription. When omitted, returns recent logs across all the member's gyms.
 */
const getMyAttendance = async (userId, subscriptionId) => {
  if (subscriptionId) {
    const { models, resolvedSubscriptionId } = await _resolveBySubscriptionId(subscriptionId, userId);
    const { AttendanceLog, Branch } = models;
    const logs = await AttendanceLog.findAll({
      where: { userId, memberSubscriptionId: resolvedSubscriptionId },
      include: [{ model: Branch, as: 'branch', attributes: ['id', 'branchName'] }],
      order: [['checkInAt', 'DESC']],
      limit: 100,
    });
    return _mapAttendanceLogs(logs);
  }

  // No subscriptionId — aggregate across all gyms the member belongs to
  const tenantDbs = await _getAllTenantDbs(userId);
  const nested = await Promise.all(
    tenantDbs.map(async ({ models }) => {
      try {
        const { AttendanceLog, Branch } = models;
        const logs = await AttendanceLog.findAll({
          where: { userId },
          include: [{ model: Branch, as: 'branch', attributes: ['id', 'branchName'] }],
          order: [['checkInAt', 'DESC']],
          limit: 50,
        });
        return _mapAttendanceLogs(logs);
      } catch {
        return [];
      }
    })
  );

  return nested
    .flat()
    .sort((a, b) => new Date(b.checkInTime) - new Date(a.checkInTime))
    .slice(0, 100);
};

const getSavedGyms = async (userId) => {
  const saved = await SavedGym.findAll({
    where: { userId },
    include: [
      {
        model: GymListing,
        as: 'gym',
        include: [
          { model: City, as: 'city', attributes: ['id', 'name'] },
          { model: Area, as: 'area', attributes: ['id', 'name'] },
        ],
      },
    ],
    order: [['createdAt', 'DESC']],
  });

  return saved
    .map((s) => {
      if (s.gym) {
        const raw = s.gym.toJSON ? s.gym.toJSON() : { ...s.gym };
        if (raw.facilitiesJson) {
          if (Array.isArray(raw.facilitiesJson)) {
            // Already array
          } else if (typeof raw.facilitiesJson === 'object') {
            raw.facilitiesJson = Object.entries(raw.facilitiesJson)
              .filter(([_, enabled]) => enabled === true || enabled === 'true')
              .map(([key]) => key);
          }
        } else {
          raw.facilitiesJson = [];
        }
        // API contract v2 A3 J2: the BusinessPublic keys (no `branches`), nothing of the account's own rows.
        const { BUSINESS_PUBLIC_KEYS } = require('./discovery.service');
        const out = {};
        for (const k of BUSINESS_PUBLIC_KEYS) out[k] = raw[k] === undefined ? null : raw[k];
        return out;
      }
      return null;
    })
    .filter(Boolean);
};

const saveGym = async (userId, businessId) => {
  const gym = await GymListing.findByPk(businessId);
  if (!gym || gym.status !== 'ACTIVE') {
    throw createError('Gym not found or inactive', 404);
  }

  const [saved] = await SavedGym.findOrCreate({
    where: { userId, businessId },
  });
  return saved;
};

const unsaveGym = async (userId, businessId) => {
  await SavedGym.destroy({
    where: { userId, businessId },
  });
};

module.exports = {
  getMyProfile,
  updateMyProfile,
  changePassword,
  updateProfileImage,
  getMyAccountStatement,
  getMyPaymentRequests,
  getMyServicePurchases,
  getMyServicePurchase,
  createMyServiceRenewalQuote,
  renewMyServicePurchase,
  submitPaymentRequest,
  uploadPaymentProof,
  getMyAttendance,
  getSavedGyms,
  saveGym,
  unsaveGym,
};
