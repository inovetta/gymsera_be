const { Tenant } = require('../models/platform');
const TenantDbManager = require('../database/TenantDbManager');
const membershipService = require('../services/membership.service');
const links = require('../services/family-tenant-link.service');
const { sendError } = require('../utils/response.utils');

const tenantNotFound = (res) => sendError(res, 404, 'Family or gym not found.', 'family_not_found');
const lookupUnavailable = (res) => sendError(res, 503, 'Family gym lookup is temporarily unavailable.', 'family_tenant_lookup_unavailable');

const activeTenant = async (organizationId) => Tenant.findOne({
  where: { id: organizationId, status: 'ACTIVE' },
  attributes: ['id', 'connectionStringEncrypted', 'status'],
});

const connectTenant = async (req, organizationId) => {
  const tenant = await activeTenant(organizationId);
  if (!tenant) return null;
  if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
    const error = new Error('Family gym database is not available yet.');
    error.statusCode = 503;
    error.code = 'tenant_not_provisioned';
    throw error;
  }
  const db = await TenantDbManager.getConnection(organizationId, tenant.connectionStringEncrypted);
  db.organizationId = organizationId;
  req.tenantDb = db;
  req.organizationId = organizationId;
  req.tenantRelation = null;
  if (req.user) req.user.organizationId = organizationId;
  return db;
};

const entityOrganization = async (userId, familyId, invitationId) => {
  const [familyOrg, invitationOrg] = await Promise.all([
    familyId ? links.findOrganization(userId, 'FAMILY', familyId) : null,
    invitationId ? links.findOrganization(userId, 'INVITATION', invitationId) : null,
  ]);
  if ((familyId && !familyOrg) || (invitationId && !invitationOrg)) return null;
  if (familyOrg && invitationOrg && familyOrg !== invitationOrg) return null;
  return familyOrg || invitationOrg || null;
};

const prepareListTenants = async (req) => {
  const userId = req.user?.id || req.user?.sub;
  const organizationIds = await links.listOrganizations(userId);
  const tenants = await Tenant.findAll({
    where: { id: organizationIds, status: 'ACTIVE' },
    attributes: ['id', 'connectionStringEncrypted'],
    order: [['id', 'ASC']],
  });
  const byId = new Map(tenants.map((tenant) => [tenant.id, tenant]));
  req.familyTenantDbs = [];
  let skippedUnprovisionedTenantCount = 0;
  for (const organizationId of organizationIds) {
    const tenant = byId.get(organizationId);
    if (!tenant) continue;
    if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') { skippedUnprovisionedTenantCount += 1; continue; }
    const db = await TenantDbManager.getConnection(organizationId, tenant.connectionStringEncrypted);
    db.organizationId = organizationId;
    req.familyTenantDbs.push(db);
  }
  req.familyTenantListMeta = {
    linkedTenantCount: organizationIds.length,
    queriedTenantCount: req.familyTenantDbs.length,
    skippedInactiveTenantCount: organizationIds.length - tenants.length,
    skippedUnprovisionedTenantCount,
    partial: organizationIds.length !== req.familyTenantDbs.length,
  };
};

const familyTenantContext = ({ allowDraftBranch = false, listAcross = false } = {}) => async (req, res, next) => {
  try {
    const userId = req.user?.id || req.user?.sub;
    if (!userId) return sendError(res, 401, 'Authentication required.', 'unauthorized');
    if (req.body && req.body.organizationId !== undefined) delete req.body.organizationId;

    if (allowDraftBranch) {
      const organizationId = await membershipService.resolveTenantForBranch(req.body?.branchId);
      if (!organizationId || (req.headers['x-organization-id'] && req.headers['x-organization-id'] !== organizationId)) return tenantNotFound(res);
      const db = await connectTenant(req, organizationId);
      if (!db) return tenantNotFound(res);
      return next();
    }

    const familyId = req.params?.familyId || req.body?.familyId;
    const invitationId = req.params?.invitationId;
    const headerOrganizationId = req.headers['x-organization-id'];

    if (listAcross && !headerOrganizationId && !familyId && !invitationId) {
      await prepareListTenants(req);
      return next();
    }

    let organizationId = null;
    if (familyId || invitationId) {
      organizationId = await entityOrganization(userId, familyId, invitationId);
      if (!organizationId || (headerOrganizationId && headerOrganizationId !== organizationId)) return tenantNotFound(res);
    } else if (headerOrganizationId) {
      if (!await links.hasOrganization(userId, headerOrganizationId)) return tenantNotFound(res);
      organizationId = headerOrganizationId;
    }
    if (!organizationId) return sendError(res, 400, 'Choose a gym to continue.', 'missing_tenant_context');
    const db = await connectTenant(req, organizationId);
    if (!db) return tenantNotFound(res);
    return next();
  } catch (err) {
    if (err.code === 'family_tenant_limit_exceeded') return sendError(res, 503, err.message, err.code);
    if (err.code === 'tenant_not_provisioned') return sendError(res, 503, err.message, err.code);
    if (err.name === 'SequelizeConnectionError' || err.name === 'SequelizeHostNotFoundError') return lookupUnavailable(res);
    return lookupUnavailable(res);
  }
};

module.exports = {
  forFamilyRoutes: familyTenantContext(),
  forFamilyDraftRoutes: familyTenantContext({ allowDraftBranch: true }),
  forFamilyListRoutes: familyTenantContext({ listAcross: true }),
};
