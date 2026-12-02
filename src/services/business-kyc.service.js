'use strict';

/**
 * NEW-303 M2: business KYC documents, approval requirements and the verified badge
 * (enterprise D10 / D11, API contract A1 G4, A2 H3, J11).
 *
 * Documents live in `business_listings.kyc_documents_json`, files in the one private store
 * (`kyc-storage.service.js`, R-27). Clients only ever see `{ id, type, status, uploadedAt, reviewedAt,
 * rejectionReason }`: never the storage key, file name or a URL.
 */

const { PlatformAuditLog, Tenant } = require('../models/platform');
const kycStorage = require('./kyc-storage.service');
const { createError } = require('../utils/response.utils');
const { KycDocumentType } = require('../constants/subscription-status');

const BUSINESS_DOCUMENT_TYPES = [KycDocumentType.BUSINESS_REGISTRATION, KycDocumentType.PROOF_OF_PREMISES];
const MIN_PHOTOS = 3;

const parseJson = (v) => {
  if (!v) return null;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (_) { return null; } }
  return v;
};

const documentsOf = (listing) => {
  const docs = parseJson(listing.kycDocumentsJson);
  return Array.isArray(docs) ? docs : [];
};

/** The one public document shape (H3). */
const publicDocument = (d) => ({
  id: d.documentId,
  type: d.documentType,
  status: d.status || 'PENDING',
  uploadedAt: d.uploadedAt || null,
  reviewedAt: d.reviewedAt || null,
  rejectionReason: d.rejectionReason || null,
});

const publicDocuments = (listing) => documentsOf(listing).map(publicDocument);

/** Approved = admin approved AND live. The one rule behind the 409 and traveller visibility (enterprise §1.4). */
const isApproved = (listing) => !!listing && listing.status === 'ACTIVE' && listing.kycStatus === 'APPROVED';

const photoUrls = (listing) => {
  const draft = parseJson(listing.firstBranchDraft) || {};
  const urls = [listing.coverImageUrl, ...(parseJson(listing.imagesJson) || []), ...(draft.imagesJson || [])];
  return [...new Set(urls.filter((u) => typeof u === 'string' && u.trim()))];
};

/** What an approval still lacks (D10): the list sent as `missing` in 422 `business_requirements_missing`. */
const missingForApproval = (listing) => {
  const missing = [];
  const proof = documentsOf(listing).some((d) => d.documentType === KycDocumentType.PROOF_OF_PREMISES && d.status !== 'REJECTED');
  if (!proof) missing.push('PROOF_OF_PREMISES');
  if (photoUrls(listing).length < MIN_PHOTOS) missing.push('PHOTOS_MIN_3');
  return missing;
};

const hasRegistration = (listing) => documentsOf(listing).some((d) => d.documentType === KycDocumentType.BUSINESS_REGISTRATION);

const audit = (actorUserId, action, listing, details = {}) =>
  PlatformAuditLog.create({
    actorUserId,
    action,
    targetType: 'GymListing',
    targetId: listing.id,
    details,
    createdAt: new Date(),
  });

const uploadDocuments = async ({ listing, files, type, userId }) => {
  if (!BUSINESS_DOCUMENT_TYPES.includes(type)) {
    throw createError('Choose which document this is: business registration or proof of premises.', 422, 'invalid_document_type');
  }
  if (!files || files.length === 0) throw createError('At least one document file is required', 422);
  const added = [];
  for (const file of files) {
    const d = await kycStorage.uploadKycDocument({
      buffer: file.buffer,
      mimetype: file.mimetype,
      organizationId: listing.organizationId,
      originalName: file.originalname,
      documentType: type,
    });
    added.push({ ...d, status: 'PENDING', reviewedAt: null, reviewedBy: null, rejectionReason: null });
  }
  const now = new Date();
  const fields = { kycDocumentsJson: [...documentsOf(listing), ...added] };
  if (listing.kycStatus === 'NOT_SUBMITTED' || listing.kycStatus === 'REJECTED') {
    fields.kycStatus = 'PENDING';
    fields.kycSubmittedAt = now;
  }
  await listing.update(fields);
  await audit(userId, 'BUSINESS_KYC_DOCUMENT_UPLOADED', listing, { type, documentIds: added.map((d) => d.documentId) });
  require('./review-queue-events.service').publish({
    kind: 'BUSINESS', change: 'document_uploaded', organizationId: listing.organizationId, businessId: listing.id,
    documentIds: added.map((d) => d.documentId), documentType: type,
  });
  return added.map(publicDocument);
};

const findDocument = (listing, documentId) => {
  const doc = documentsOf(listing).find((d) => d.documentId === documentId);
  if (!doc) throw createError('KYC document not found', 404);
  return doc;
};

const streamDocument = async ({ listing, documentId, userId, isPlatformAdmin, reqInfo }) => {
  const doc = findDocument(listing, documentId);
  await audit(userId, 'BUSINESS_KYC_DOCUMENT_ACCESSED', listing, {
    documentId, type: doc.documentType, ip: reqInfo?.ip, userAgent: reqInfo?.userAgent, isPlatformAdmin: !!isPlatformAdmin,
  });
  const { stream, contentType, contentLength } = await kycStorage.getKycStream(doc.key);
  return { stream, doc, contentType: doc.mimetype || contentType || 'application/octet-stream', contentLength };
};

/** Admin approves or rejects one document. Approving a registration sets the badge (D11). */
const reviewDocument = async ({ listing, documentId, decision, reason, adminUserId }) => {
  const docs = documentsOf(listing);
  const doc = docs.find((d) => d.documentId === documentId);
  if (!doc) throw createError('KYC document not found', 404);
  if (decision === 'REJECTED' && !(reason && String(reason).trim())) {
    throw createError('A reason is required to reject a document', 422, 'reason_required');
  }
  const now = new Date();
  const updated = docs.map((d) => (d.documentId === documentId
    ? { ...d, status: decision, reviewedAt: now.toISOString(), reviewedBy: adminUserId, rejectionReason: decision === 'REJECTED' ? String(reason).trim() : null }
    : d));
  const fields = { kycDocumentsJson: updated };
  if (doc.documentType === KycDocumentType.BUSINESS_REGISTRATION) {
    if (decision === 'APPROVED') {
      fields.verifiedAt = now;
      fields.verifiedBy = adminUserId;
    } else if (listing.verifiedAt && !updated.some((d) => d.documentType === KycDocumentType.BUSINESS_REGISTRATION && d.status === 'APPROVED')) {
      fields.verifiedAt = null;
      fields.verifiedBy = null;
    }
  }
  await listing.update(fields);
  await audit(adminUserId, decision === 'APPROVED' ? 'BUSINESS_KYC_DOCUMENT_APPROVED' : 'BUSINESS_KYC_DOCUMENT_REJECTED', listing, { documentId, type: doc.documentType });
  if (fields.verifiedAt) await audit(adminUserId, 'business.verify', listing, { documentId });
  await notifyDocumentReviewed({ listing, doc, decision, reason: decision === 'REJECTED' ? String(reason).trim() : null });
  require('./review-queue-events.service').publish({
    kind: 'BUSINESS', change: 'document_reviewed', organizationId: listing.organizationId, businessId: listing.id,
    documentIds: [documentId], documentType: doc.documentType, status: decision,
  });
  return publicDocument(updated.find((d) => d.documentId === documentId));
};

const DOCUMENT_LABEL = {
  [KycDocumentType.PROOF_OF_PREMISES]: 'proof of premises',
  [KycDocumentType.BUSINESS_REGISTRATION]: 'business registration',
};

/** The user who hears about a business: its host, else the organization's owner. */
const hostUserIdOf = async (listing) => {
  if (listing.hostId) return listing.hostId;
  const tenant = await Tenant.findByPk(listing.organizationId, { attributes: ['id', 'ownerUserId'] });
  return tenant ? tenant.ownerUserId : null;
};

/**
 * NEW-319: the host hears about every document decision, in the app (row), live (socket) and by push, through
 * notifications.service#createNotification, the path `organization_approved` uses. A failure to notify never
 * undoes the decision (logged).
 */
const notifyDocumentReviewed = async ({ listing, doc, decision, reason }) => {
  try {
    const hostUserId = await hostUserIdOf(listing);
    if (!hostUserId) return;
    const label = DOCUMENT_LABEL[doc.documentType] || 'document';
    const approved = decision === 'APPROVED';
    await require('./notifications.service').createNotification({
      userId: hostUserId,
      role: 'host',
      type: approved ? 'business_document_approved' : 'business_document_rejected',
      title: approved ? 'Document Approved' : 'Document Not Accepted',
      message: approved
        ? `Your ${label} for "${listing.name}" has been approved.`
        : `Your ${label} for "${listing.name}" was not accepted: ${reason}. Please upload a new one.`,
      priority: 'high',
      deepLink: `/host/businesses/${listing.id}/documents`,
      metadataJson: {
        event: 'business_updated',
        organizationId: listing.organizationId,
        businessId: listing.id,
        documentId: doc.documentId,
        documentType: doc.documentType,
        status: decision,
        ...(reason && { reason }),
      },
    });
  } catch (err) {
    console.error('[business-kyc] Document notification error:', err.message);
  }
};

/**
 * NEW-350: the host hears when the verified badge is given or removed, on the same three channels as
 * `business_approved`. A failure to notify never undoes the decision (logged).
 */
const notifyBadgeChanged = async (listing, verified) => {
  const type = verified ? 'business_verified' : 'business_unverified';
  try {
    const hostUserId = await hostUserIdOf(listing);
    if (!hostUserId) return;
    await require('./notifications.service').createNotification({
      userId: hostUserId,
      role: 'host',
      type,
      title: verified ? 'Business Verified' : 'Verification Removed',
      message: verified
        ? `Your business "${listing.name}" is now verified.`
        : `The verified badge was removed from your business "${listing.name}". Please upload your business registration again.`,
      priority: 'high',
      deepLink: `/host/businesses/${listing.id}`,
      metadataJson: { event: 'business_updated', organizationId: listing.organizationId, businessId: listing.id, status: listing.status },
    });
  } catch (err) {
    console.error(`[business-kyc] ${type} notification error:`, err.message);
  }
};

/** POST /admin/businesses/:id/verify: needs an uploaded registration (422 registration_missing). */
const verify = async ({ listing, adminUserId }) => {
  if (!hasRegistration(listing)) throw createError('Upload a business registration document first', 422, 'registration_missing');
  const docs = documentsOf(listing).map((d) => (d.documentType === KycDocumentType.BUSINESS_REGISTRATION && d.status !== 'APPROVED'
    ? { ...d, status: 'APPROVED', reviewedAt: new Date().toISOString(), reviewedBy: adminUserId, rejectionReason: null }
    : d));
  const wasVerified = !!listing.verifiedAt;
  await listing.update({ verifiedAt: new Date(), verifiedBy: adminUserId, kycDocumentsJson: docs });
  await audit(adminUserId, 'business.verify', listing);
  if (!wasVerified) await notifyBadgeChanged(listing, true);
  return listing;
};

/** DELETE /admin/businesses/:id/verify: revocable (D11); rejects the registration document with "Verification revoked". */
const unverify = async ({ listing, adminUserId }) => {
  const now = new Date();
  const docs = documentsOf(listing).map((d) => (
    d.documentType === KycDocumentType.BUSINESS_REGISTRATION && d.status !== 'REJECTED'
      ? { ...d, status: 'REJECTED', reviewedAt: now.toISOString(), reviewedBy: adminUserId, rejectionReason: 'Verification revoked' }
      : d
  ));
  const wasVerified = !!listing.verifiedAt;
  await listing.update({ verifiedAt: null, verifiedBy: null, kycDocumentsJson: docs });
  await audit(adminUserId, 'business.unverify', listing);
  if (wasVerified) await notifyBadgeChanged(listing, false);
  return listing;
};

module.exports = {
  BUSINESS_DOCUMENT_TYPES,
  MIN_PHOTOS,
  documentsOf,
  publicDocument,
  publicDocuments,
  isApproved,
  missingForApproval,
  hasRegistration,
  uploadDocuments,
  streamDocument,
  reviewDocument,
  verify,
  unverify,
  audit,
};
