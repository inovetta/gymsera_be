const { Tenant, PlatformAuditLog } = require('../models/platform');
const { createError } = require('../utils/response.utils');

/**
 * Phase 7 P9, NEW-158 / R-84: the photos an approval would publish, so the admin can look at them,
 * remove any that is not a real photo of the gym, and confirm before approving.
 *
 * A first application (`organizationId`): the organization's logo and cover and the first branch photos it sent
 * (`firstBranchDraft.imagesJson`, which the first business holds until its own approval, NEW-303 M2d). There is no
 * compound `organizationId:businessId` id any more (audit F7); a business's photos are part of its own approval.
 */

const parseJson = (v) => {
  if (typeof v !== 'string') return v || {};
  try { return JSON.parse(v) || {}; } catch (e) { return {}; }
};

const urls = (list) => (Array.isArray(list) ? list.filter((u) => typeof u === 'string' && u) : []);

/**
 * NEW-318: one entry per photo. Become a Host sends its first photo twice, as the business `coverImageUrl` and as
 * `firstBranch.imagesJson[0]` (the first photo is the cover, A2 H2), so the cover used to be listed as "Cover" and
 * again as the first "Photo". A cover that is one of the branch photos is now that photo, labelled `cover`, in its
 * place; a cover uploaded on its own (not a branch photo) is listed before the photos as before.
 * @returns {Promise<Array<{ url: string, kind: 'logo'|'cover'|'gallery', branchId?: string }>>}
 */
const listApprovalPhotos = async (organizationId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);
  const gallery = urls(parseJson(tenant.firstBranchDraft).imagesJson);
  const cover = tenant.coverImageUrl || null;
  const coverIsPhoto = !!cover && gallery.includes(cover);
  return [
    ...(tenant.logoUrl ? [{ url: tenant.logoUrl, kind: 'logo' }] : []),
    ...(cover && !coverIsPhoto ? [{ url: cover, kind: 'cover' }] : []),
    ...[...new Set(gallery)].map((url) => ({ url, kind: url === cover ? 'cover' : 'gallery' })),
  ];
};

/** NEW-325: whether the audit log records this URL as removed from this application. */
const wasRemovedBefore = async (organizationId, imageUrl) => {
  const rows = await PlatformAuditLog.findAll({
    where: { action: 'admin.approval_photo_removed', targetType: 'Tenant', targetId: organizationId },
    attributes: ['details'],
  });
  return rows.some((r) => {
    const d = typeof r.details === 'string' ? (() => { try { return JSON.parse(r.details); } catch (_) { return {}; } })() : (r.details || {});
    return d.imageUrl === imageUrl;
  });
};

/**
 * Takes one photo off the application, from every place it is listed (NEW-318: the cover and the first branch
 * photo can be the same file; removing only the cover left the photo published with its file deleted). When the
 * cover was a branch photo, the cover becomes the new first photo, as for any branch. Audited.
 */
const removeApprovalPhoto = async (organizationId, imageUrl, adminUserId) => {
  const tenant = await Tenant.findByPk(organizationId);
  if (!tenant) throw createError('Tenant not found', 404);

  const data = parseJson(tenant.firstBranchDraft);
  const gallery = urls(data.imagesJson);
  const fields = [];
  const changes = {};
  if (tenant.logoUrl === imageUrl) {
    changes.logoUrl = null;
    fields.push('logo');
  }
  if (gallery.includes(imageUrl)) {
    const rest = gallery.filter((u) => u !== imageUrl);
    changes.firstBranchDraft = { ...data, imagesJson: rest };
    fields.push('gallery');
    if (tenant.coverImageUrl === imageUrl) {
      changes.coverImageUrl = rest[0] || null;
      fields.unshift('cover');
    }
  } else if (tenant.coverImageUrl === imageUrl) {
    changes.coverImageUrl = null;
    fields.unshift('cover');
  }
  if (!fields.length) {
    // NEW-325: a repeat of a removal that already happened (a double click, a retry after a lost answer) succeeds
    // and changes nothing; only a URL that was never on this application is 404.
    if (await wasRemovedBefore(tenant.id, imageUrl)) return { removedFrom: null, alreadyRemoved: true };
    throw createError('This photo is not on this application.', 404, 'photo_not_found');
  }
  await tenant.update(changes);

  await require('./storage.service').deleteImage(imageUrl).catch(() => {});
  const removedFrom = fields[0];
  await PlatformAuditLog.create({
    actorUserId: adminUserId,
    action: 'admin.approval_photo_removed',
    targetType: 'Tenant',
    targetId: tenant.id,
    details: { removedFrom, removedFromFields: fields, imageUrl, ...(changes.coverImageUrl !== undefined && { newCoverImageUrl: changes.coverImageUrl }) },
    createdAt: new Date(),
  });
  return { removedFrom };
};

/**
 * Records that the admin looked at the photos (R-84). Written before the approval changes anything;
 * if it cannot be written, the approval does not go ahead.
 */
const recordPhotosChecked = async (organizationId, adminUserId) => {
  const photos = await listApprovalPhotos(organizationId);
  try {
    await PlatformAuditLog.create({
      actorUserId: adminUserId,
      action: 'admin.approval_photos_checked',
      targetType: 'Tenant',
      targetId: organizationId,
      details: { photoCount: photos.length },
      createdAt: new Date(),
    });
  } catch (err) {
    throw createError('Could not record the photo check, so the gym was not approved. Please try again.', 500);
  }
};

module.exports = { listApprovalPhotos, removeApprovalPhoto, recordPhotosChecked };
