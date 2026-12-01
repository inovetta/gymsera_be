'use strict';

/**
 * NEW-320: one realtime event for the CMS review queue and organization / business pages.
 *
 * Socket.IO event `review_queue_updated`, sent to the room of every connected platform administrator
 * (`platform_admins`, joined at connect after a database role check; socket/index.js). Payload (API contract A4 K4):
 *
 *   { kind: 'ORGANIZATION' | 'BUSINESS',
 *     change: 'submitted' | 'document_uploaded' | 'approved' | 'rejected' | 'document_reviewed',
 *     organizationId, businessId?, documentIds?, documentType?, status?, at }
 *
 * Ids and the change only (no names, no files, no reasons): a screen that cares refetches. Publishing never throws
 * and never blocks the request that caused it.
 */

const EVENT = 'review_queue_updated';
const KINDS = ['ORGANIZATION', 'BUSINESS'];
const CHANGES = ['submitted', 'document_uploaded', 'approved', 'rejected', 'document_reviewed'];

const publish = ({ kind, change, organizationId, businessId, documentIds, documentType, status }) => {
  try {
    if (!KINDS.includes(kind) || !CHANGES.includes(change) || !organizationId) return;
    const payload = {
      kind,
      change,
      organizationId,
      ...(businessId && { businessId }),
      ...(Array.isArray(documentIds) && documentIds.length && { documentIds }),
      ...(documentType && { documentType }),
      ...(status && { status }),
      at: new Date().toISOString(),
    };
    require('../socket').emitToPlatformAdmins(EVENT, payload);
  } catch (err) {
    console.warn('[review-queue-events] publish failed:', err.message);
  }
};

module.exports = { EVENT, KINDS, CHANGES, publish };
