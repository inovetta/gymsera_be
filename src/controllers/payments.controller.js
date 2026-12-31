const paymentService = require('../services/payment.service');
const accessService = require('../services/access.service');
const { sendSuccess, parsePagination, createError } = require('../utils/response.utils');

const { hasBranchAccess, branchIdsWithPermission } = require('../utils/branchAccess.utils');
const { stripPrivateContactFields } = require('../utils/pii.utils');

const parseWaiveJoiningFee = require('../services/joining-fee-waiver.service').parseFlag;

const assertPaymentMemberScope = async (req, payment) => {
  if (!payment?.userId || !payment?.branchId) return;
  const grants = await accessService.resolve(req.tenantDb, req.user.organizationId || req.tenantDb.organizationId, req.user.id || req.user.sub, payment.branchId);
  await require('../services/member-gender-scope.service').assertInScope(req.tenantDb, {
    memberId: payment.userId, branchId: payment.branchId, genderScope: grants.genderScope,
  });
};

// ── POST /payments ─────────────────────────────────────────────────────────────
const recordPayment = async (req, res, next) => {
  try {
    // The host's own cash-payment screens never send branchId on this call — it's
    // derived from the subscription being paid for, same fallback
    // paymentService.recordPayment already uses when it creates the invoice.
    // Resolved by the route (requirePaymentBranchAccess): the membership's branch when there is one.
    const branchId = req.resolvedBranchId || null;
    if (req.body.userId && branchId) await assertPaymentMemberScope(req, { userId: req.body.userId, branchId });

    if (!(await hasBranchAccess(req, branchId, 'payments.record'))) {
      throw createError(
        branchId
          ? 'You do not have permission to record payments at this branch'
          : 'A branch is required to record this payment',
        branchId ? 403 : 400
      );
    }
    if (req.body.waiveJoiningFee === true && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    if (req.body.startDate && !(await hasBranchAccess(req, branchId, 'subscriptions.set_start_date'))) {
      throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
    }
    const canVerify = await hasBranchAccess(req, branchId, 'payments.verify');

    // The resolved branchId (subscription fallback included) must actually reach
    // the service — req.body.branchId alone is what was missing before, which
    // meant a payment recorded via the subscription fallback silently got no
    // branch at all, and with it no ledger business date.
    const idempotencyKey =
      req.idempotencyKey ||
      req.headers['idempotency-key'] ||
      req.headers['x-idempotency-key'] ||
      req.body.idempotencyKey ||
      null;

    const result = await paymentService.recordPayment(
      req.tenantDb,
      req.user.id,
      req.user.role,
      { ...req.body, branchId, idempotencyKey, canVerify, actorUserId: req.user.id, referenceEntityId: req.resolvedMembershipId || req.body.referenceEntityId },
      canVerify
    );
    return sendSuccess(res, result, 'Payment recorded', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /payments/:id ─────────────────────────────────────────────────────────
const getPaymentById = async (req, res, next) => {
  try {
    const existing = await req.tenantDb.models.Payment.findByPk(req.params.id, { attributes: ['branchId', 'userId'] });
    if (!existing) throw createError('Payment not found', 404);
    await assertPaymentMemberScope(req, existing);
    if (!(await hasBranchAccess(req, existing.branchId, 'payments.view'))) {
      throw createError('You do not have permission to view this payment at this branch', 403, 'permission_denied');
    }
    const payment = await paymentService.getPayment(req.tenantDb, req.params.id, {
      record: await hasBranchAccess(req, existing.branchId, 'payments.record'),
      verify: await hasBranchAccess(req, existing.branchId, 'payments.verify'),
      waiveJoiningFee: await hasBranchAccess(req, existing.branchId, 'payments.waive_joining_fee'),
      genderScope: (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, existing.branchId)).genderScope,
    });
    const pii = await hasBranchAccess(req, existing.branchId, 'members.pii.view');
    const joiningFeeWaiver = await require('../services/joining-fee-waiver-request.service').verificationDetails(req.tenantDb, req.params.id);
    return sendSuccess(res, { payment: pii ? payment : stripPrivateContactFields(payment), ...(joiningFeeWaiver ? { joiningFeeWaiver } : {}) }, 'Payment retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /payments ──────────────────────────────────────────────────────────────
const listPayments = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { userId, status, method, from, to, pricingOptionId, durationUnit, durationValue, membershipType, audience } = req.query;
    if (audience && !['EVERYONE', 'WOMEN', 'MEN'].includes(audience)) throw createError('Invalid audience', 400, 'validation_failed');
    const branchId = req.query.branchId || null;

    if (branchId) {
      if (!(await hasBranchAccess(req, branchId, 'payments.view'))) {
        throw createError('You do not have permission to view payments at this branch', 403);
      }
    } else if (!(req.user.role === 'GYM_HOST' || req.user.isHost === true)) {
      throw createError('A branch is required to list payments', 400);
    }

    const result = await paymentService.listPayments(req.tenantDb, {
      userId: userId || null,
      branchId: branchId || null,
      status: status || null,
      method: method || null,
      from: from || null,
      to: to || null,
      pricingOptionId: pricingOptionId || null,
      durationUnit: durationUnit || null,
      durationValue: durationValue || null,
      membershipType: membershipType || null,
      audience: audience || null,
      page,
      limit,
      offset,
      permissions: {
        record: branchId ? await hasBranchAccess(req, branchId, 'payments.record') : true,
        verify: branchId ? await hasBranchAccess(req, branchId, 'payments.verify') : true,
        waiveJoiningFee: branchId ? await hasBranchAccess(req, branchId, 'payments.waive_joining_fee') : true,
      },
      genderScope: branchId ? (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, branchId)).genderScope : 'BOTH',
    });

    const pii = branchId ? await hasBranchAccess(req, branchId, 'members.pii.view') : true;
    return sendSuccess(res, { payments: pii ? result.payments : stripPrivateContactFields(result.payments) }, 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

/**
 * NEW-365: verifying activates the membership, so a payment filed under another branch than its
 * membership also needs payments.verify there.
 */
const assertMayVerifyMembership = async (req, payment) => {
  if (!payment.referenceEntityId) return;
  const { MemberSubscription } = req.tenantDb.models;
  const subscription = await MemberSubscription?.findByPk(payment.referenceEntityId, { attributes: ['id', 'branchId'] });
  if (!subscription?.branchId || subscription.branchId === payment.branchId) return;
  if (!(await hasBranchAccess(req, subscription.branchId, 'payments.verify'))) {
    throw createError('That membership belongs to another branch', 403, 'permission_denied');
  }
};

// ── POST /payments/:id/verify ──────────────────────────────────────────────────
const verifyPayment = async (req, res, next) => {
  try {
    const { Payment } = req.tenantDb.models;
    const existing = await Payment.findByPk(req.params.id, { attributes: ['id', 'branchId', 'referenceEntityId', 'userId'] });
    if (!existing) throw createError('Payment not found', 404);
    await assertPaymentMemberScope(req, existing);

    if (!(await hasBranchAccess(req, existing.branchId, 'payments.verify'))) {
      throw createError('You do not have permission to verify this payment', 403, 'permission_denied');
    }
    await assertMayVerifyMembership(req, existing);

    const payment = await paymentService.verifyPayment(
      req.tenantDb,
      req.params.id,
      req.user.id,
      req.body.notes
    );
    const paymentContract = await paymentService.withJoiningFeeWaiverContract(req.tenantDb, payment, {
      record: await hasBranchAccess(req, existing.branchId, 'payments.record'),
      verify: true,
      waiveJoiningFee: await hasBranchAccess(req, existing.branchId, 'payments.waive_joining_fee'),
    });
    return sendSuccess(res, { payment: paymentContract }, 'Payment verified');
  } catch (err) {
    next(err);
  }
};

// action → the permission it needs, resolved on the payment's own branch.
const ACTION_PERMISSION = { collect: 'payments.record', recordCollection: 'payments.record', collectAndVerify: 'payments.record', verify: 'payments.verify', reject: 'payments.verify' };

// ── POST /payments/:id/action — collect / verify / reject ─────────────────────
const verifyOrReject = async (req, res, next) => {
  try {
    let waiveJoiningFee = parseWaiveJoiningFee(req.body);
    const explicitlyRequestedWaiver = waiveJoiningFee;
    const { Payment } = req.tenantDb.models;
    const existing = await Payment.findByPk(req.params.id);
    if (!existing) throw createError('Payment not found', 404);
    await assertPaymentMemberScope(req, existing);

    if (Object.prototype.hasOwnProperty.call(req.body, 'gymGender')
      && !(await hasBranchAccess(req, existing.branchId, 'members.gender.manage'))) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }

    const permissionKey = ACTION_PERMISSION[req.body.action];
    if (!permissionKey) throw createError('Unknown action', 400);
    if (req.body.startDate && !['verify', 'collect', 'recordCollection', 'collectAndVerify'].includes(req.body.action)) {
      throw createError('startDate is not accepted for this payment action', 422, 'start_date_not_allowed');
    }

    const allowed = await hasBranchAccess(req, existing.branchId, permissionKey);

    if (!allowed) {
      throw createError('You do not have permission to perform this payment action', 403, 'permission_denied');
    }
    if (req.body.action === 'verify') await assertMayVerifyMembership(req, existing);
    if (req.body.action === 'verify' && explicitlyRequestedWaiver
      && !(await hasBranchAccess(req, existing.branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    if (explicitlyRequestedWaiver && !['verify'].includes(req.body.action)
      && !(await hasBranchAccess(req, existing.branchId, 'payments.waive_joining_fee'))) {
      throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
    }
    if (req.body.action === 'verify' && req.body.startDate
      && !(await hasBranchAccess(req, existing.branchId, 'subscriptions.set_start_date'))) {
      throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
    }
    if (['collect', 'recordCollection', 'collectAndVerify'].includes(req.body.action) && req.body.startDate
      && !(await hasBranchAccess(req, existing.branchId, 'subscriptions.set_start_date'))) {
      throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
    }
    if (req.body.action === 'collectAndVerify' && !(await hasBranchAccess(req, existing.branchId, 'payments.verify'))) {
      throw createError('You do not have permission to verify this payment', 403, 'permission_denied');
    }

    let waiverRequest = null;
    if (!explicitlyRequestedWaiver && ['collect', 'recordCollection', 'collectAndVerify', 'verify'].includes(req.body.action)) {
      waiverRequest = await require('../services/joining-fee-waiver-request.service').effectiveForPayment(req.tenantDb, existing, {
        method: req.body.method,
        startDate: req.body.startDate,
        actorUserId: req.user.id || req.user.sub,
      });
      if (waiverRequest && !waiverRequest.alreadyApplied) waiveJoiningFee = true;
    }
    if (!waiverRequest && ['collect', 'recordCollection', 'collectAndVerify', 'verify'].includes(req.body.action)) {
      await require('../services/joining-fee-waiver-request.service').cancelOpenForPayment(req.tenantDb, existing, req.user.id || req.user.sub);
    }

    const payment = await paymentService.verifyOrRejectPayment(
      req.tenantDb,
      req.params.id,
      req.user.id,
      req.user.role,
      { ...req.body, waiveJoiningFee, reason: waiverRequest?.reason || req.body.reason, waiverRequest, req }
    );
    const paymentContract = await paymentService.withJoiningFeeWaiverContract(req.tenantDb, payment, {
      record: await hasBranchAccess(req, existing.branchId, 'payments.record'),
      verify: await hasBranchAccess(req, existing.branchId, 'payments.verify'),
      waiveJoiningFee: await hasBranchAccess(req, existing.branchId, 'payments.waive_joining_fee'),
    });
    const joiningFeeWaiver = await require('../services/joining-fee-waiver-request.service').verificationDetails(req.tenantDb, req.params.id);
    const msgs = { collect: 'Payment marked as collected', recordCollection: 'Payment marked as collected', collectAndVerify: 'Payment collected and verified', verify: 'Payment verified', reject: 'Payment rejected' };
    return sendSuccess(res, { payment: paymentContract, ...(joiningFeeWaiver ? { joiningFeeWaiver } : {}) }, msgs[req.body.action] || 'OK');
  } catch (err) {
    next(err);
  }
};

// ── POST /payments/:id/proof — upload proof image ─────────────────────────────
const uploadProof = async (req, res, next) => {
  try {
    if (!req.file) {
      const err = new Error('Proof image file is required');
      err.statusCode = 422;
      return next(err);
    }

    const { Payment } = req.tenantDb.models;
    const existing = await Payment.findByPk(req.params.id, { attributes: ['id', 'branchId', 'userId'] });
    if (!existing) throw createError('Payment not found', 404);
    await assertPaymentMemberScope(req, existing);
    if (!(await hasBranchAccess(req, existing.branchId, 'payments.record'))) {
      throw createError('Payment not found', 404);
    }

    const payment = await paymentService.uploadPaymentProof(req.tenantDb, req.params.id, req.file, req.organizationId || req.tenantDb.organizationId);
    return sendSuccess(res, { payment }, 'Proof uploaded');
  } catch (err) {
    next(err);
  }
};

// ── GET /payments/:id/proof — the stored proof, for the receiving host only (P9c, A) ─────
// Tenant context + `payments.view` on the payment's branch (owner, organization admin, branch
// staff with that grant; platform admins through their X-Organization-Id). A payment the caller cannot
// see answers 404 like GET /payments/:id. Every opening is written to the platform audit log
// (same rule as KYC documents, R-27). Never cached.
const getProof = async (req, res, next) => {
  try {
    const { Payment } = req.tenantDb.models;
    const payment = await Payment.findByPk(req.params.id, { attributes: ['id', 'branchId', 'proofUrl'] });
    if (!payment) throw createError('Payment not found', 404);
    if (!(await hasBranchAccess(req, payment.branchId, 'payments.view'))) {
      throw createError('Payment not found', 404);
    }
    const paymentProofService = require('../services/payment-proof.service');
    const { stream, contentType } = await paymentProofService.openProof(payment.getDataValue('proofUrl'));

    const { PlatformAuditLog } = require('../models/platform');
    await PlatformAuditLog.create({
      actorUserId: req.user?.id || req.user?.sub || null,
      action: 'PAYMENT_PROOF_ACCESSED',
      targetType: 'Payment',
      targetId: payment.id,
      details: {
        organizationId: req.tenantDb.organizationId || null,
        branchId: payment.branchId,
        isPlatformAdmin: req.user?.role === 'PLATFORM_ADMIN',
      },
      createdAt: new Date(),
    });

    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline; filename="payment-proof"');
    stream.on('error', next);
    stream.pipe(res);
  } catch (err) {
    next(err);
  }
};

// ── POST /payments/:id/printed — audit-only receipt-printed ping ──────────────
const markPrinted = async (req, res, next) => {
  try {
    // NEW-212: `Payment` was never defined here, so every call answered 500.
    const { Payment } = req.tenantDb.models;
    const existing = await Payment.findByPk(req.params.id);
    if (!existing) throw createError('Payment not found', 404);
    await assertPaymentMemberScope(req, existing);
    if (!(await hasBranchAccess(req, existing.branchId, 'payments.view'))) {
      throw createError('Payment not found', 404);
    }

    await existing.update({
      printedAt: new Date(),
      printedBy: req.user.id || req.user.sub,
    });
    return sendSuccess(res, {}, 'Recorded');
  } catch (err) {
    next(err);
  }
};

// ── POST /payments/collection-action ──────────────────────────────────────────
const collectionAction = async (req, res, next) => {
  try {
    const waiveJoiningFee = parseWaiveJoiningFee(req.body);
    const paymentIds = req.body.paymentIds || [];
    const { Payment } = req.tenantDb.models;
    const targets = await Payment.findAll({ where: { id: paymentIds }, attributes: ['id', 'branchId'] });
    const branchIds = [...new Set(targets.map((p) => p.branchId).filter(Boolean))];

    for (const branchId of branchIds) {
      for (const target of targets.filter((payment) => payment.branchId === branchId)) {
        const full = await Payment.findByPk(target.id);
        await assertPaymentMemberScope(req, full);
      }
      if (!(await hasBranchAccess(req, branchId, 'payments.record'))) {
        throw createError('You do not have permission to collect payments at one or more of these branches', 403);
      }
      if (waiveJoiningFee && !(await hasBranchAccess(req, branchId, 'payments.waive_joining_fee'))) {
        throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
      }
      if (req.body.startDate && !(await hasBranchAccess(req, branchId, 'subscriptions.set_start_date'))) {
        throw createError('You do not have permission to set the membership start date here', 403, 'permission_denied');
      }
    }

    const result = await paymentService.collectionAction(
      req.tenantDb,
      req.body.paymentIds,
      req.user.id,
      req.body.method,
      { startDate: req.body.startDate || null, reason: req.body.reason || null, waiveJoiningFee }
    );
    return sendSuccess(res, result, `${result.collected} payment(s) marked as collected`);
  } catch (err) {
    next(err);
  }
};

// ── GET /invoices — list invoices ──────────────────────────────────────────────
const listInvoices = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { userId, branchId, status, from, to } = req.query;

    // `isHost` here really means "viewing as staff, not as the traveler these
    // invoices belong to" — resolved from invoices.view on the branch in
    // question rather than the legacy GYM_HOST/BRANCH_MANAGER role string, so
    // a role_assignments-based team member sees the branch's invoices instead
    // of being quietly treated as a traveler and shown only their own.
    const permittedBranchIds = branchId ? null : await branchIdsWithPermission(req, 'invoices.view');
    const isHost = branchId
      ? await hasBranchAccess(req, branchId, 'invoices.view')
      : (permittedBranchIds === null || permittedBranchIds.length > 0);
    const genderScopes = {};
    if (!branchId && isHost && Array.isArray(permittedBranchIds)) {
      for (const permittedBranchId of permittedBranchIds) {
        genderScopes[permittedBranchId] = (await accessService.resolve(
          req.tenantDb, req.user.organizationId || req.tenantDb.organizationId,
          req.user.id || req.user.sub, permittedBranchId
        )).genderScope;
      }
    }

    const result = await paymentService.listInvoices(req.tenantDb, req.user.id, isHost, {
      userId: userId || null,
      branchId: branchId || null,
      branchIds: branchId ? null : permittedBranchIds,
      status: status || null,
      from: from || null,
      to: to || null,
      page,
      limit,
      offset,
      genderScope: branchId ? (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, branchId)).genderScope : 'BOTH',
      genderScopes,
    });

    const piiBranches = branchId ? null : await branchIdsWithPermission(req, 'members.pii.view');
    const pii = branchId
      ? await hasBranchAccess(req, branchId, 'members.pii.view')
      : (permittedBranchIds === null || (Array.isArray(permittedBranchIds) && permittedBranchIds.length > 0
        && (piiBranches === null || permittedBranchIds.every((id) => piiBranches.includes(id)))));
    const data = { invoices: result.invoices };
    return sendSuccess(res, pii ? data : stripPrivateContactFields(data), 'OK', 200, result.pagination);
  } catch (err) {
    next(err);
  }
};

// ── GET /invoices/:id ──────────────────────────────────────────────────────────
const getInvoice = async (req, res, next) => {
  try {
    const { Invoice } = req.tenantDb.models;
    const existing = await Invoice.findByPk(req.params.id, { attributes: ['id', 'branchId'] });
    const isHost = existing
      ? await hasBranchAccess(req, existing.branchId, 'invoices.view')
      : (req.user.role === 'GYM_HOST' || req.user.isHost === true);

    const invoice = await paymentService.getInvoice(
      req.tenantDb,
      req.params.id,
      req.user.id,
      isHost,
      existing?.branchId ? (await require('../services/access.service').resolve(req.tenantDb, req.user.organizationId, req.user.id || req.user.sub, existing.branchId)).genderScope : 'BOTH'
    );
    const pii = existing?.branchId ? await hasBranchAccess(req, existing.branchId, 'members.pii.view') : false;
    return sendSuccess(res, pii ? { invoice } : stripPrivateContactFields({ invoice }));
  } catch (err) {
    next(err);
  }
};

const refundPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { amount, reason } = req.body || {};

    const payment = await req.tenantDb.models.Payment.findByPk(id);
    if (!payment) {
      throw createError('Payment not found', 404);
    }
    await assertPaymentMemberScope(req, payment);

    const approvalService = require('../services/approval.service');
    const accessService = require('../services/access.service');

    const organizationId = req.organizationId || req.user?.organizationId || req.tenant?.id;
    const userId = req.user.id || req.user.sub;
    const branchId = payment.branchId || req.branchId || null;
    const grants = req.grants || (await accessService.resolve(req.tenantDb, organizationId, userId, branchId));

    const ctx = {
      tenantDb: req.tenantDb,
      organizationId,
      userId,
      branchId,
      grants,
      roleKey: (grants.roleKeys || [])[0] || null,
      req,
    };

    const idempotencyKey =
      req.idempotencyKey ||
      req.headers['idempotency-key'] ||
      req.headers['x-idempotency-key'] ||
      req.body?.idempotencyKey ||
      null;

    const outcome = await approvalService.perform(
      ctx,
      'payments.refund',
      { paymentId: id, amount, reason },
      { idempotencyKey }
    );

    if (outcome.status === 'EXECUTED') {
      return sendSuccess(res, outcome.result, 'Payment refunded', 200);
    }

    return sendSuccess(
      res,
      {
        approvalRequestId: outcome.request.id,
        status: 'PENDING',
        summary: outcome.request.summary,
      },
      'Refund request submitted for approval',
      202
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getProof,
  recordPayment, listPayments, getPaymentById, verifyPayment, verifyOrReject,
  uploadProof, markPrinted, collectionAction, listInvoices, getInvoice, refundPayment,
};
