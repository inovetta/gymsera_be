const familyInvitations = require('../services/family-invitation.service');
const familyPurchase = require('../services/family-purchase.service');
const { familyBranchGrants } = require('../services/family-access.service');
const { sendSuccess, parsePagination, buildPagination } = require('../utils/response.utils');

const parseFamilyPage = (req, errorCode) => {
  const parsed = parsePagination(req.query, 20, 100);
  if (req.query?.offset === undefined) return parsed;
  if (!/^(0|[1-9]\d*)$/.test(String(req.query.offset))) {
    throw require('../utils/response.utils').createError('Family list offset is invalid.', 422, errorCode);
  }
  const offset = Number(req.query.offset);
  if (!Number.isSafeInteger(offset)) throw require('../utils/response.utils').createError('Family list offset is invalid.', 422, errorCode);
  if (req.query.page !== undefined && offset !== parsed.offset) {
    throw require('../utils/response.utils').createError('Use either page or offset for family lists.', 422, errorCode);
  }
  return { page: Math.floor(offset / parsed.limit) + 1, limit: parsed.limit, offset };
};

const createDraft = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.createDraft(req, req.body), 'Family draft created', 201); } catch (err) { return next(err); }
};
const invite = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.invite(req, req.params.familyId, req.body), 'Invitation sent', 202); } catch (err) { return next(err); }
};
const addContactlessSibling = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.addContactlessSibling(req, req.params.familyId, req.body), 'Family member details saved for desk completion', 201); } catch (err) { return next(err); }
};
const list = async (req, res, next) => {
  try {
    const pagination = parseFamilyPage(req, 'family_invitation_list_window_exceeded');
    const result = await familyInvitations.listInvitations(req, { ...pagination, cursor: req.query?.cursor });
    return sendSuccess(res, { invitations: result.invitations, partial: req.familyTenantListMeta?.partial === true, hasMore: result.hasMore, nextCursor: result.nextCursor, totalCapped: result.totalCapped,
      skippedInactiveTenantCount: req.familyTenantListMeta?.skippedInactiveTenantCount || 0,
      skippedUnprovisionedTenantCount: req.familyTenantListMeta?.skippedUnprovisionedTenantCount || 0 },
      'OK', 200, result.cursorMode ? { total: result.total, limit: result.limit } : buildPagination(result.total, result.page, result.limit));
  } catch (err) { return next(err); }
};
const listFamilies = async (req, res, next) => {
  try {
    const pagination = parseFamilyPage(req, 'family_list_window_exceeded');
    const result = await familyInvitations.listFamilies(req, { ...pagination, cursor: req.query?.cursor });
    return sendSuccess(res, { families: result.families, partial: req.familyTenantListMeta?.partial === true, hasMore: result.hasMore, nextCursor: result.nextCursor, totalCapped: result.totalCapped,
      skippedInactiveTenantCount: req.familyTenantListMeta?.skippedInactiveTenantCount || 0,
      skippedUnprovisionedTenantCount: req.familyTenantListMeta?.skippedUnprovisionedTenantCount || 0 }, 'OK', 200,
      result.cursorMode ? { total: result.total, limit: result.limit } : buildPagination(result.total, result.page, result.limit));
  } catch (err) { return next(err); }
};
const getFamily = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.getFamily(req, req.params.familyId)); } catch (err) { return next(err); }
};
const accept = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.decide(req, req.params.invitationId, 'accept')); } catch (err) { return next(err); }
};
const decline = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.decide(req, req.params.invitationId, 'decline')); } catch (err) { return next(err); }
};
const remove = async (req, res, next) => {
  try { return sendSuccess(res, await familyInvitations.remove(req, req.params.familyId, req.params.invitationId)); } catch (err) { return next(err); }
};
const quote = async (req, res, next) => {
  try { return sendSuccess(res, await familyPurchase.quote(req, req.body), 'Family quote created'); } catch (err) { return next(err); }
};
const checkout = async (req, res, next) => {
  try { return sendSuccess(res, await familyPurchase.checkout(req, req.body), 'Family checkout created', 201); } catch (err) { return next(err); }
};
const staffQuote = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-staff.service').quote(req, req.body), 'Staff family quote created'); } catch (err) { return next(err); }
};
const staffCheckout = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-staff.service').checkout(req, req.body), 'Staff family checkout created', 200); } catch (err) { return next(err); }
};
const discardFamilyDraft = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-staff.service').discardDraft(req, req.params.familyId), 'Family draft discarded', 200); } catch (err) { return next(err); }
};
const familyRenewQuote = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-renewal.service').quote(req, req.params.familyId, req.body), 'Family renewal quote created'); } catch (err) { return next(err); }
};
const renewFamily = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-renewal.service').createPendingPayment(req, req.params.familyId, req.body), 'Family renewal payment created'); } catch (err) { return next(err); }
};
const freezeFamilyMember = async (req, res, next) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (reason.length < 10 || reason.length > 500) throw require('../utils/response.utils').createError('reason must contain 10 to 500 characters', 422, 'validation_failed');
    const result = await require('../services/subscription.service').staffFreeze(
      req.tenantDb, req.familyMember.memberSubscriptionId,
      { ...req.body, familySubscriptionId: req.family.id, familyMemberId: req.familyMember.id },
      { tenantDb: req.tenantDb, userId: req.user.id || req.user.sub, branchId: req.family.branchId, organizationId: req.tenantDb.organizationId },
    );
    await require('../services/family-lifecycle.service').refreshFamilyStateForSubscription(req.tenantDb, req.familyMember.memberSubscriptionId);
    if (result.status === 'FROZEN') await require('../services/family-notifications.service').notifyFamilyEvent(req.tenantDb, req.family.id, 'family_member_frozen', {
      familyMemberId: req.familyMember.id, memberSubscriptionId: req.familyMember.memberSubscriptionId,
    });
    return sendSuccess(res, { familyId: req.family.id, familyMemberId: req.familyMember.id, subscription: result }, 'Family member frozen', 200);
  } catch (err) { return next(err); }
};
const cancelFamilyAsPayer = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-cancel.service').cancelAsPayer(req, req.params.familyId, req.body.reason), 'Family cancellation requested', 200); } catch (err) { return next(err); }
};
const cancelFamilyAsStaff = async (req, res, next) => {
  try {
    const { family, primary } = await require('../services/family-cancel.service').loadFamily(req.tenantDb, req.params.familyId);
    const { User } = require('../models/platform');
    const primarySubscription = await req.tenantDb.models.MemberSubscription.findOne({ where: { id: primary.memberSubscriptionId, branchId: family.branchId }, order: [['id', 'ASC']] });
    if (!primarySubscription) throw require('../utils/response.utils').createError('Family payer subscription is missing.', 409, 'family_primary_subscription_missing');
    const member = await User.findByPk(primarySubscription.userId, { attributes: ['fullName'] });
    const approvalService = require('../services/approval.service');
    const organizationId = req.tenantDb.organizationId || req.user.organizationId;
    const userId = req.user.id || req.user.sub;
    const outcome = await approvalService.perform({
      tenantDb: req.tenantDb, organizationId, userId, branchId: family.branchId, grants: req.grants,
      roleKey: (req.grants.roleKeys || [])[0] || null, req,
    }, 'subscriptions.cancel', {
      subscriptionId: primarySubscription.id, memberName: member?.fullName || null,
      familySubscriptionId: family.id, reason: req.body.reason,
    }, { idempotencyKey: req.headers['idempotency-key'] || null });
    if (outcome.status === 'EXECUTED') return sendSuccess(res, { status: 'EXECUTED', familyId: family.id, state: outcome.result.state }, 'Family cancelled', 200);
    return sendSuccess(res, { status: 'PENDING', requestId: outcome.request.id }, 'Sent for approval.', 202);
  } catch (err) { return next(err); }
};
const familyRefundQuote = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-refund.service').quote(req, req.params.familyId)); } catch (err) { return next(err); }
};
const addDeskMember = async (req, res, next) => {
  try {
    const family = await req.tenantDb.models.FamilySubscription.findOne({ where: { id: req.params.familyId }, order: [['id', 'ASC']] });
    if (!family) return next(require('../utils/response.utils').createError('Family not found.', 404, 'family_not_found'));
    const grants = await familyBranchGrants(req, family.branchId);
    if (!grants.has('family.manage') || !grants.has('members.create.direct')) return next(require('../utils/response.utils').createError('Family management and direct member creation permissions are required.', 403, 'permission_denied'));
    req.grants = grants;
    const data = await familyInvitations.addDeskMember(req, family.id, { ...req.body, branchId: family.branchId }, req.user.id || req.user.sub);
    return sendSuccess(res, data, 'Family member added with desk consent', 201);
  } catch (err) { return next(err); }
};

const getFamilyMemberQr = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-qr.service').getMemberQr(req, req.params.familyId, req.params.memberId)); } catch (err) { return next(err); }
};
const printFamilyMemberCard = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-qr.service').getPrintCard(req, req.params.familyId, req.params.memberId)); } catch (err) { return next(err); }
};
const completeFamilyDeskIdentity = async (req, res, next) => {
  try {
    const result = await require('../services/family-desk-identity.service').completeDeskIdentity(req, req.params.familyId, req.params.memberId, req.body);
    return sendSuccess(res, result, 'Family member desk identity completed', 200);
  } catch (err) { return next(err); }
};
const searchFamilyPayers = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-payer-search.service').search(req)); } catch (err) { return next(err); }
};
const listHostFamilies = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-roster.service').list(req, req.query)); } catch (err) { return next(err); }
};
const getHostFamily = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-roster.service').detail(req, req.params.familyId)); } catch (err) { return next(err); }
};
const previewFamilyMemberRemoval = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').previewRemove(req, req.params.familyId, req.params.memberId)); } catch (err) { return next(err); }
};
const removeFamilyMember = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').removeMember(req, req.params.familyId, req.params.memberId, req.body)); } catch (err) { return next(err); }
};
const previewFamilyMemberReplacement = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').quoteReplaceMember(req, req.params.familyId, req.params.memberId, req.body)); } catch (err) { return next(err); }
};
const replaceFamilyMember = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').applyAddMember(req, req.params.familyId, req.body)); } catch (err) { return next(err); }
};
const quoteFamilyMemberAdd = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').quoteAddMember(req, req.params.familyId, req.body), 'Family member add quote created'); } catch (err) { return next(err); }
};
const applyFamilyMemberAdd = async (req, res, next) => {
  try { return sendSuccess(res, await require('../services/family-members.service').applyAddMember(req, req.params.familyId, req.body), 'Family member add applied', 200); } catch (err) { return next(err); }
};

module.exports = { createDraft, listFamilies, getFamily, invite, addContactlessSibling, list, accept, decline, remove, quote, checkout, staffQuote, staffCheckout, discardFamilyDraft, familyRenewQuote, renewFamily, freezeFamilyMember, cancelFamilyAsPayer, cancelFamilyAsStaff, familyRefundQuote, addDeskMember, getFamilyMemberQr, printFamilyMemberCard, completeFamilyDeskIdentity, searchFamilyPayers, listHostFamilies, getHostFamily, previewFamilyMemberRemoval, removeFamilyMember, previewFamilyMemberReplacement, replaceFamilyMember, quoteFamilyMemberAdd, applyFamilyMemberAdd };
