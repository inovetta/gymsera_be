const service = require('../services/referral.service');
const { sendSuccess, createError } = require('../utils/response.utils');
const { hasAllBranches } = require('../utils/branchAccess.utils');

const requirePermission = async (req, permission, branchId = null) => {
  if (await hasAllBranches(req)) return true;
  const access = require('../services/access.service');
  const grants = await access.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, branchId);
  if (!grants.has(permission)) throw createError('Not found.', 404, 'not_found');
  return true;
};
const assertPartnerGenderScope = async (req, partner) => {
  if (!partner.userId) return true;
  const scopeService = require('../services/member-gender-scope.service');
  const visibleBranches = partner.branchId ? [partner.branchId]
    : (req.permittedBranchIds === null || req.permittedBranchIds === undefined
      ? (await req.tenantDb.models.Branch.findAll({ where: { status: 'ACTIVE' }, attributes: ['id'] })).map((row) => row.id)
      : req.permittedBranchIds);
  for (const branchId of visibleBranches) {
    try {
      const access = require('../services/access.service');
      const grants = await access.resolve(req.tenantDb, req.tenantDb.organizationId || req.user.organizationId, req.user.id || req.user.sub, branchId);
      await scopeService.assertInScope(req.tenantDb, { memberId: partner.userId, branchId, genderScope: grants.genderScope });
      return true;
    } catch (err) {
      if (err.statusCode !== 404 && err.code !== 'not_found') throw err;
    }
  }
  throw createError('Not found.', 404, 'not_found');
};
const businessId = async (models) => (await models.Gym.findOne({ attributes: ['id'], order: [['id', 'ASC']] }))?.id;
const handler = (fn, status = 200) => async (req, res, next) => {
  try { return sendSuccess(res, await fn(req), 'Success', status); } catch (err) { return next(err); }
};

const getProgramme = handler(async (req) => {
  const { branchId = null } = req.query;
  if (branchId) await requirePermission(req, 'referrals.view', branchId);
  else await requirePermission(req, 'referrals.view');
  return service.readProgramme(req.tenantDb.models, { branchId });
});
const putProgramme = handler(async (req) => {
  const branchId = req.body.branchId || null;
  await requirePermission(req, 'referrals.manage', branchId);
  return service.saveProgramme(req.tenantDb, req.user.id || req.user.sub, req.body);
});
const getPartners = handler(async (req) => {
  const { branchId = null, status = null, limit = 50, cursor = null } = req.query;
  if (branchId) await requirePermission(req, 'referrals.view', branchId);
  else await requirePermission(req, 'referrals.view');
  const visibleBranchIds = req.permittedBranchIds;
  const page = await service.listPartners(req.tenantDb.models, { businessId: await businessId(req.tenantDb.models), branchId, branchIds: visibleBranchIds, status, cursor, limit });
  const visible = [];
  for (const row of page.rows) {
    try { await assertPartnerGenderScope(req, row.partner); visible.push({ ...row.partner, counts: row.counts }); } catch (err) { if (err.statusCode !== 404) throw err; }
  }
  return { partners: visible, nextCursor: page.nextCursor };
});
const postPartner = handler(async (req) => {
  await requirePermission(req, 'referrals.manage', req.body.branchId || null);
  if (req.body.memberId) {
    const partner = { userId: req.body.memberId, branchId: req.body.branchId || null };
    await assertPartnerGenderScope(req, partner);
  }
  return service.createPartner(req.tenantDb, req.user.id || req.user.sub, req.body);
}, 201);
const getPartner = handler(async (req) => {
  const partner = await req.tenantDb.models.ReferralPartner.findByPk(req.params.partnerId);
  if (!partner) throw createError('Not found.', 404, 'not_found');
  await requirePermission(req, 'referrals.view', partner.branchId);
  await assertPartnerGenderScope(req, partner);
  return service.getPartner(req.tenantDb.models, req.params.partnerId, { businessId: partner.businessId, branchId: partner.branchId, cursor: req.query.cursor, limit: req.query.limit });
});
const patchPartner = handler(async (req) => {
  const partner = await req.tenantDb.models.ReferralPartner.findByPk(req.params.partnerId);
  if (!partner) throw createError('Not found.', 404, 'not_found');
  await requirePermission(req, 'referrals.manage', partner.branchId);
  await assertPartnerGenderScope(req, partner);
  return service.updatePartner(req.tenantDb, req.user.id || req.user.sub, req.params.partnerId, req.body);
});
const partnerStatus = (status) => handler(async (req) => {
  const partner = await req.tenantDb.models.ReferralPartner.findByPk(req.params.partnerId);
  if (!partner) throw createError('Not found.', 404, 'not_found');
  await requirePermission(req, 'referrals.manage', partner.branchId);
  await assertPartnerGenderScope(req, partner);
  return service.changePartnerStatus(req.tenantDb, req.user.id || req.user.sub, req.params.partnerId, status, req.body.reason);
});
const me = handler(async (req) => service.getPartnerForUser(req.tenantDb, req.user.id || req.user.sub));
const createMyInvitation = handler(async (req) => service.createInvitation(req.tenantDb, req.user.id || req.user.sub, req.body, { selfService: true }), 201);
const staffInvitation = handler(async (req) => {
  const partner = await req.tenantDb.models.ReferralPartner.findByPk(req.params.partnerId);
  if (!partner) throw createError('Not found.', 404, 'not_found');
  await requirePermission(req, 'referrals.manage', partner.branchId);
  await assertPartnerGenderScope(req, partner);
  return service.createInvitation(req.tenantDb, req.user.id || req.user.sub, { ...req.body, partnerId: partner.id }, { selfService: false });
}, 201);
const cancelInvitation = handler(async (req) => {
  const invitation = await req.tenantDb.models.ReferralInvitation.findByPk(req.params.invitationId);
  if (!invitation) throw createError('Not found.', 404, 'not_found');
  const partner = await req.tenantDb.models.ReferralPartner.findByPk(invitation.partnerId);
  if (!partner) throw createError('Not found.', 404, 'not_found');
  const branchId = invitation.branchId || partner.branchId;
  await requirePermission(req, 'referrals.manage', branchId);
  await assertPartnerGenderScope(req, { ...partner.get({ plain: true }), branchId: branchId || null });
  return service.cancelInvitation(req.tenantDb, req.user.id || req.user.sub, invitation.id, req.body.reason);
});
const getOffer = handler(async (req) => service.getOffer(req.tenantDb, req.user.id || req.user.sub, req.query));
const report = handler(async (req) => {
  if (req.query.branchId) await requirePermission(req, 'referrals.view', req.query.branchId);
  else await requirePermission(req, 'referrals.view');
  const result = await service.report(req.tenantDb, req.query, req.permittedBranchIds);
  const rows = [];
  for (const row of result.rows) {
    const partner = await req.tenantDb.models.ReferralPartner.findByPk(row.partnerId);
    if (!partner) continue;
    try { await assertPartnerGenderScope(req, partner); rows.push(row); } catch (err) { if (err.statusCode !== 404) throw err; }
  }
  const totals = rows.reduce((sum, row) => ({ invitationCount: sum.invitationCount + row.invitedCount + row.reservedCount + row.confirmedCount + row.expiredCount + row.releasedCount,
    discountTotal: sum.discountTotal + row.discountTotal, referredRevenue: sum.referredRevenue + row.referredRevenue, currency: sum.currency || row.currency }),
  { invitationCount: 0, discountTotal: 0, referredRevenue: 0, currency: null });
  return { rows, totals };
});

module.exports = { getProgramme, putProgramme, getPartners, postPartner, getPartner, patchPartner, suspendPartner: partnerStatus('SUSPENDED'), endPartner: partnerStatus('ENDED'), me, createMyInvitation, staffInvitation, cancelInvitation, getOffer, report };
