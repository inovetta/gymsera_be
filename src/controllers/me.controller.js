const meService = require('../services/me.service');
const accountDeletionService = require('../services/account-deletion.service');
const dataExportService = require('../services/data-export.service');
const { sendSuccess, parsePagination } = require('../utils/response.utils');
const storageService = require('../services/storage.service');
const inboxService = require('../services/inbox.service');
const { ROLE_META, getRoleLevel } = require('../constants/roles');

// ── GET /me/profile ────────────────────────────────────────────────────────────
const getProfile = async (req, res, next) => {
  try {
    const profile = await meService.getMyProfile(req.user.sub, req.tenantDb || null);
    return sendSuccess(res, { profile }, 'Profile retrieved');
  } catch (err) {
    next(err);
  }
};

// ── PUT /me/profile ────────────────────────────────────────────────────────────
const updateProfile = async (req, res, next) => {
  try {
    const profile = await meService.updateMyProfile(req.user.sub, req.body, req.tenantDb || null);
    return sendSuccess(res, { profile }, 'Profile updated');
  } catch (err) {
    next(err);
  }
};

// ── POST /me/password ──────────────────────────────────────────────────────────
const changePassword = async (req, res, next) => {
  try {
    const result = await meService.changePassword(
      req.user.sub,
      req.body.currentPassword,
      req.body.newPassword
    );
    return sendSuccess(res, null, result.message);
  } catch (err) {
    next(err);
  }
};

// ── POST /me/profile-image ─────────────────────────────────────────────────────
const uploadProfileImage = async (req, res, next) => {
  try {
    if (!req.file) {
      const err = new Error('Image file is required');
      err.statusCode = 422;
      return next(err);
    }

    const imageUrl = await storageService.uploadImage(req.file.buffer, req.file.mimetype, 'profiles', req.user.sub);
    const result = await meService.updateProfileImage(req.user.sub, imageUrl);
    return sendSuccess(res, result, 'Profile image updated');
  } catch (err) {
    next(err);
  }
};

// ── GET /me/account-statement ──────────────────────────────────────────────────
const accountStatement = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 100);
    const { from, to } = req.query;
    const result = await meService.getMyAccountStatement(
      req.user.sub,
      { page, limit, offset, from, to }
    );
    return sendSuccess(res, result, 'Account statement retrieved');
  } catch (err) {
    next(err);
  }
};

// ── GET /me/account-statement/export ──────────────────────────────────────────
const accountStatementExport = async (req, res, next) => {
  try {
    const { from, to } = req.query;
    const { subscriptions, payments } = await meService.getMyAccountStatement(
      req.user.sub,
      { page: 1, limit: 1000, offset: 0, from, to }
    );

    const PDFDocument = require('pdfkit');
    const doc = new PDFDocument({ margin: 40 });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="my-account-statement.pdf"');
    doc.pipe(res);

    doc.fontSize(18).text('My Account Statement', { align: 'center' });
    doc.moveDown();

    doc.fontSize(14).text('Memberships', { underline: true });
    doc.moveDown(0.5);
    if (!subscriptions.length) {
      doc.fontSize(11).text('No memberships found.');
    } else {
      subscriptions.forEach((s) => {
        doc.fontSize(11).text(
          `• ${s.plan?.name || 'Plan'} | ${s.startDate} → ${s.endDate} | ${s.status}`
        );
      });
    }

    doc.moveDown();
    doc.fontSize(14).text('Payments', { underline: true });
    doc.moveDown(0.5);
    if (!payments.length) {
      doc.fontSize(11).text('No payments found.');
    } else {
      payments.forEach((p) => {
        doc.fontSize(11).text(
          `• ${p.amount} ${p.currency} | ${p.method} | ${p.status} | ${p.paidAt ? new Date(p.paidAt).toLocaleDateString() : 'Pending'}`
        );
      });
    }

    doc.end();
  } catch (err) {
    next(err);
  }
};

// ── GET /me/payment-requests ───────────────────────────────────────────────────
const getPaymentRequests = async (req, res, next) => {
  try {
    const { page, limit, offset } = parsePagination(req.query, 20, 50);
    const result = await meService.getMyPaymentRequests(req.user.sub, { page, limit, offset });
    return sendSuccess(res, { payments: result.payments }, 'OK', 200, {
      total: result.total,
      page,
      limit,
      totalPages: Math.ceil(result.total / limit),
    });
  } catch (err) {
    next(err);
  }
};

const getMyServicePurchases = async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const result = await meService.getMyServicePurchases(req.user.sub, { status: req.query.status || null, page, limit });
    return sendSuccess(res, result);
  } catch (err) { return next(err); }
};

const getMyServicePurchase = async (req, res, next) => {
  try {
    return sendSuccess(res, await meService.getMyServicePurchase(req.user.sub, req.params.purchaseId));
  } catch (err) { return next(err); }
};

const createMyServiceRenewalQuote = async (req, res, next) => {
  try {
    const result = await meService.createMyServiceRenewalQuote(req.user.sub, req.params.purchaseId, req.body.optionId);
    return sendSuccess(res, result, 'Service renewal quote created');
  } catch (err) { return next(err); }
};

const renewMyServicePurchase = async (req, res, next) => {
  try {
    const result = await meService.renewMyServicePurchase(req.user.sub, req.params.purchaseId, req.body);
    return sendSuccess(res, result, 'Service renewal created', 201);
  } catch (err) { return next(err); }
};

// ── POST /me/payment-request ───────────────────────────────────────────────────
const submitPaymentRequest = async (req, res, next) => {
  try {
    const payment = await meService.submitPaymentRequest(req.user.sub, req.body);
    return sendSuccess(res, { payment }, 'Payment request submitted', 201);
  } catch (err) {
    next(err);
  }
};

// ── GET /me/attendance ─────────────────────────────────────────────────────────
const getMyAttendance = async (req, res, next) => {
  try {
    const logs = await meService.getMyAttendance(req.user.sub, req.query.subscriptionId);
    return sendSuccess(res, logs, 'Attendance logs retrieved');
  } catch (err) {
    next(err);
  }
};

// ── POST /me/payment-requests/:id/proof ───────────────────────────────────────
const uploadPaymentProof = async (req, res, next) => {
  try {
    if (!req.file) {
      const err = new Error('Proof image file is required');
      err.statusCode = 422;
      return next(err);
    }

    const result = await meService.uploadPaymentProof(req.user.sub, req.params.id, req.file);
    return sendSuccess(res, result, 'Payment proof uploaded');
  } catch (err) {
    next(err);
  }
};

// ── GET /me/saved-gyms ────────────────────────────────────────────────────────
const getSavedGyms = async (req, res, next) => {
  try {
    const businesses = await meService.getSavedGyms(req.user.sub);
    return sendSuccess(res, { businesses }, 'Saved businesses retrieved');
  } catch (err) {
    next(err);
  }
};

// ── POST /me/saved-gyms/:businessId ───────────────────────────────────────────────
const saveGym = async (req, res, next) => {
  try {
    const saved = await meService.saveGym(req.user.sub, req.params.businessId);
    return sendSuccess(res, { saved }, 'Gym saved to wishlist', 201);
  } catch (err) {
    next(err);
  }
};

// ── DELETE /me/saved-gyms/:businessId ─────────────────────────────────────────────
const unsaveGym = async (req, res, next) => {
  try {
    await meService.unsaveGym(req.user.sub, req.params.businessId);
    return sendSuccess(res, null, 'Gym removed from wishlist', 200);
  } catch (err) {
    next(err);
  }
};

// ── GET /me/deletion-preflight ────────────────────────────────────────────────
const deletionPreflight = async (req, res, next) => {
  try {
    const result = await accountDeletionService.getDeletionPreflight(req.user.sub);
    return sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// ── POST /me/request-deletion ────────────────────────────────────────────────
// AUTH-07: needs a password or a fresh Google/Apple token; starts the 30-day undo window.
const requestDeletion = async (req, res, next) => {
  try {
    const { password, provider, idToken } = req.body || {};
    const result = await accountDeletionService.requestDeletion(req.user.sub, { password, provider, idToken });
    return sendSuccess(
      res,
      { scheduledFor: result.scheduledFor, requestedAt: result.requestedAt, windowDays: accountDeletionService.DELETION_WINDOW_DAYS },
      'Account deletion requested. You can cancel it by signing in again within 30 days.',
      200
    );
  } catch (err) {
    next(err);
  }
};

// ── POST /me/cancel-deletion ─────────────────────────────────────────────────
const cancelDeletion = async (req, res, next) => {
  try {
    await accountDeletionService.cancelDeletion(req.user.sub);
    return sendSuccess(res, null, 'Account deletion cancelled', 200);
  } catch (err) {
    next(err);
  }
};

// ── GET /me/data-export ─────────────────────────────────────────────────────────
// GLB-09: everything held about the signed-in person. A download, never cached.
const dataExport = async (req, res, next) => {
  try {
    const data = await dataExportService.buildUserDataExport(req.user.sub);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `attachment; filename="gymsera-my-data-${new Date().toISOString().slice(0, 10)}.json"`);
    return sendSuccess(res, data, 'Your data export', 200);
  } catch (err) {
    next(err);
  }
};

// ── GET /me/inbox ──────────────────────────────────────────────────────────────
const listMyInbox = async (req, res, next) => {
  try {
    const conversations = await inboxService.shapeConversations(await inboxService.listTravelerConversations(req.user.sub));
    return sendSuccess(res, { conversations });
  } catch (err) {
    next(err);
  }
};

// ── GET /me/inbox/:conversationId ──────────────────────────────────────────────
const getMyConversation = async (req, res, next) => {
  try {
    const result = await inboxService.getTravelerConversationDetail(
      req.params.conversationId,
      req.user.sub
    );
    return sendSuccess(res, { ...result, conversation: await inboxService.shapeConversations(result.conversation) });
  } catch (err) {
    next(err);
  }
};

// ── POST /me/inbox/:conversationId/reply ───────────────────────────────────────
const replyToMyConversation = async (req, res, next) => {
  try {
    const message = await inboxService.replyAsUser(
      req.params.conversationId,
      req.user.sub,
      req.body.text,
      { clientMessageId: req.body.clientMessageId }
    );
    return sendSuccess(res, { message }, 'Message sent', 201);
  } catch (err) {
    next(err);
  }
};

// ── PATCH /me/inbox/:conversationId/read ───────────────────────────────────────
const markMyConversationRead = async (req, res, next) => {
  try {
    await inboxService.markTravelerRead(req.params.conversationId, req.user.sub);
    return sendSuccess(res, {}, 'Marked as read');
  } catch (err) {
    next(err);
  }
};

// ── GET /me/staff-status ───────────────────────────────────────────────────────
/**
 * Drives the traveler shell's decision to show the "Gyms" tab: does this account
 * have team access anywhere, and at which branches?
 *
 * Resolved from `user_org_index` — one indexed platform-DB read, then a tenant DB
 * connection per organization the user is actually in. Previously this scanned
 * every active tenant's `gym_staff` table on every call, which (a) got slower
 * with every tenant onboarded and (b) only ever found legacy staff rows — a team
 * member added through the current Team & Access invite flow has a
 * `role_assignments` row, not a `gym_staff` one, and was invisible here even
 * though the notification telling them about their new access had already sent.
 */
const getStaffStatus = async (req, res, next) => {
  try {
    const { Tenant } = require('../models/platform');
    const TenantDbManager = require('../database/TenantDbManager');
    const membershipService = require('../services/membership.service');

    const userId = req.user.id || req.user.sub;
    const organizations = [];

    const memberships = await membershipService.listUserTenants(userId, { activeOnly: true });

    for (const membership of memberships) {
      try {
        const tenant = await Tenant.findByPk(membership.organizationId, {
          attributes: ['id', 'firstBusinessName', 'organizationName', 'connectionStringEncrypted', 'status'],
        });
        if (!tenant || !tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
          continue;
        }

        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const { RoleAssignment, RoleAssignmentBranch, Branch } = tenantDb.models;

        const assignments = await RoleAssignment.findAll({
          where: { userId, status: 'ACTIVE' },
          include: [{ model: RoleAssignmentBranch, as: 'branchLinks', required: false }],
        });
        if (assignments.length === 0) continue;

        const isOrgScoped = assignments.some((a) => a.scopeType === 'ORG');
        const highest = [...assignments].sort((a, b) => getRoleLevel(b.roleKey) - getRoleLevel(a.roleKey))[0];
        const designation = highest.jobTitle || ROLE_META[highest.roleKey]?.displayName || highest.roleKey;

        const branchWhere = {
              id: [
                ...new Set(assignments.flatMap((a) => (a.branchLinks || []).map((l) => l.branchId))),
              ],
              status: 'ACTIVE',
            };
        if (!isOrgScoped && branchWhere.id.length === 0) continue;

        const branchRows = isOrgScoped || branchWhere.id.length === 0 ? [] : await Branch.findAll({ where: branchWhere });
        if (!isOrgScoped && branchRows.length === 0) continue;
        const businessNames = new Map();
        for (const branch of branchRows) {
          if (!businessNames.has(branch.businessId)) {
            const business = await tenantDb.models.Gym.findByPk(branch.businessId, { attributes: ['name'] });
            businessNames.set(branch.businessId, business?.name || null);
          }
        }
        organizations.push({
          organizationId: tenant.id,
          organizationName: tenant.organizationName,
          scopeType: isOrgScoped ? 'ORG' : 'BRANCH',
          roleKey: highest.roleKey,
          designation,
          branches: branchRows.map((branch) => ({
            branchId: branch.id,
            branchName: branch.branchName,
            businessId: branch.businessId,
            businessName: businessNames.get(branch.businessId),
          })),
        });
      } catch (err) {
        // One unreachable tenant must not break the whole status check.
        console.warn(`[staff-status] tenant ${membership.organizationId} unreachable:`, err.message);
      }
    }

    return sendSuccess(res, {
      isStaff: organizations.length > 0,
      organizations,
    }, 'Staff status retrieved');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  getProfile,
  updateProfile,
  changePassword,
  uploadProfileImage,
  accountStatement,
  accountStatementExport,
  getPaymentRequests,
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
  requestDeletion,
  cancelDeletion,
  deletionPreflight,
  dataExport,
  listMyInbox,
  getMyConversation,
  replyToMyConversation,
  markMyConversationRead,
  getStaffStatus,
};
