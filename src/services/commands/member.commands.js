/**
 * Approvable commands for the Members module.
 */
const { register } = require('./index');
const { createError } = require('../../utils/response.utils');
const accessService = require('../access.service');

const WAIVE = 'payments.waive_joining_fee';

/**
 * NEW-360: a waiver belongs to whoever asked for it. The branch is the one the
 * member is enrolled at, which the payload may name.
 */
const requesterMayWaive = (ctx, payload) => accessService.can(
  ctx.tenantDb, ctx.organizationId, ctx.requestedBy, WAIVE, payload.branchId || ctx.branchId
);

/** On approval, a waiver whose requester lacks the permission is dropped. */
const withRequesterWaiver = async (ctx, payload) => {
  if (!ctx.approvalId || payload.waiveJoiningFee !== true) return payload;
  return (await requesterMayWaive(ctx, payload)) ? payload : { ...payload, waiveJoiningFee: false };
};

/**
 * members.create — walk-in enrolment.
 *
 * The action behind your "add member directly, or it goes to the host" toggle.
 * Front Desk holds `members.create` only, so this runs on approval; a Branch Admin
 * also holds `members.create.direct`, so it runs immediately. Identical code path.
 */
register({
  actionKey: 'members.create',

  summarize: (payload) => {
    const name = payload.fullName || payload.name || payload.email || 'New member';
    return payload.planName ? `${name} — ${payload.planName}` : String(name);
  },

  validate: async (ctx, payload) => {
    if (payload?.accountOnly === true) {
      if (!ctx.branchId) throw createError('A branch is required to create a member account', 400);
      const branch = await ctx.tenantDb.models.Branch.findOne({ where: { id: ctx.branchId, status: 'ACTIVE' } });
      if (!branch) throw createError('That branch no longer exists or is inactive', 409);
      if (!payload.fullName || (!payload.email && !payload.phone && payload.noContact !== true)) {
        throw createError('A member needs a name and an email address or phone number', 422, 'validation_failed');
      }
      return;
    }
    if (payload?.familyMemberReplaceQuoteId) {
      const quote = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.familyMemberReplaceQuoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      const familyId = quote?.pricingSnapshot?.familyId;
      const family = familyId && await ctx.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, branchId: ctx.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
      const reason = String(payload.reason || '').trim();
      if (!quote || quote.pricingSnapshot?.operation !== 'FAMILY_MEMBER_REPLACE' || !family) throw createError('Family replacement quote not found at this branch.', 404, 'family_quote_not_found');
      if (reason.length < 10 || reason.length > 500) throw createError('A 10 to 500 character replacement reason is required.', 422, 'validation_failed');
      if (!ctx.grants?.has('family.manage')) throw createError('Family management permission is required.', 403, 'permission_denied');
      return;
    }
    if (payload?.familyMemberAddQuoteId) {
      const quote = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.familyMemberAddQuoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      const familyId = quote?.pricingSnapshot?.familyId;
      const family = familyId && await ctx.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, branchId: ctx.branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
      if (!quote || quote.pricingSnapshot?.operation !== 'FAMILY_MEMBER_ADD' || !family) throw createError('Family member quote not found at this branch.', 404, 'family_quote_not_found');
      if (!ctx.grants?.has('family.manage')) throw createError('Family management permission is required.', 403, 'permission_denied');
      return;
    }
    if (payload?.familyQuoteId) {
      if (typeof payload.paymentCollected !== 'undefined' && typeof payload.paymentCollected !== 'boolean') throw createError('paymentCollected must be a boolean.', 422, 'validation_failed');
      if (payload.collectionMethod && !['CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'POS'].includes(payload.collectionMethod)) throw createError('Invalid family collection method.', 422, 'validation_failed');
      const quote = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.familyQuoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      const familyId = quote?.pricingSnapshot?.familyId;
      const family = familyId && await ctx.tenantDb.models.FamilySubscription.findOne({ where: { id: familyId, branchId: ctx.branchId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
      if (!quote || !family) throw createError('Family quote not found at this branch.', 404, 'family_quote_not_found');
      if (payload.paymentCollected === true && !ctx.grants?.has('payments.record')) throw createError('Payment recording permission is required.', 403, 'permission_denied');
      return;
    }
    if (payload?.familyDraftId) {
      const note = String(payload.deskConsent?.note || '').trim();
      if (payload.noContact !== true || !payload.fullName || payload.email || payload.phone || payload.deskConsent?.confirmed !== true || note.length < 10 || note.length > 500) {
        throw createError('A contactless family addition requires name and affirmative desk consent with a 10-character note.', 422, 'consent_required');
      }
      if (!ctx.branchId || (payload.branchId && payload.branchId !== ctx.branchId) || !Number.isInteger(Number(payload.slotNumber)) || Number(payload.slotNumber) < 2 || !payload.relationship) {
        throw createError('Family member fields are invalid for this branch.', 400, 'validation_failed');
      }
      const family = await ctx.tenantDb.models.FamilySubscription.findOne({
        where: {
          id: payload.familyDraftId, branchId: ctx.branchId,
          status: { [require('sequelize').Op.in]: ['PENDING', 'ACTIVE'] },
        },
        order: [['id', 'ASC']],
      });
      if (!family) throw createError('Family not found at this branch.', 404, 'family_not_found');
      return;
    }
    if (!payload || (!payload.email && !payload.phone && payload.noContact !== true)) {
      throw createError('A member needs at least an email address or a phone number', 400);
    }
    if (payload.noContact === true && !payload.fullName) throw createError('Full name is required for a no-contact member', 422, 'name_required');
    if (!ctx.branchId) {
      throw createError('A branch is required to enrol a member', 400);
    }
    if (payload.startDate) {
      const branch = await ctx.tenantDb.models.Branch.findByPk(payload.branchId || ctx.branchId, { attributes: ['id', 'timezone'] });
      const today = require('../ledger.service').computeBusinessDate(new Date(), branch?.timezone);
      const isRequestTier = !ctx.approvalId && ctx.grants?.tierFor?.('members.create') === 'REQUEST';
      if (payload.startDate < today && !isRequestTier
        && !ctx.grants?.isOwner && !ctx.grants?.has?.('subscriptions.set_start_date')) {
        throw createError('You do not have permission to set a past membership start date.', 403, 'permission_denied');
      }
    }
    if (!payload.planId) {
      throw createError('A membership plan is required', 400);
    }
    if (payload.waiveJoiningFee !== undefined && typeof payload.waiveJoiningFee !== 'boolean') {
      throw createError('waiveJoiningFee must be true or false', 422, 'validation_error');
    }
    if (payload.gymGender !== undefined && payload.gymGender !== null && !['MALE', 'FEMALE'].includes(String(payload.gymGender).toUpperCase())) {
      throw createError('gymGender must be MALE, FEMALE, or null', 422, 'invalid_gender');
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'gymGender') && !ctx.approvalId && !ctx.grants.isOwner && !ctx.grants.has('members.gender.manage')) {
      throw createError('You do not have permission to manage gym gender at this branch', 403, 'permission_denied');
    }
    // Sending the request: the caller is the requester. Approving it: an
    // unpermitted requester's waiver is dropped, so the approver needs nothing for it.
    if ((await withRequesterWaiver(ctx, payload)).waiveJoiningFee === true) {
      require('../joining-fee-waiver.service').validateReason(payload.reason);
      const branchId = payload.branchId || ctx.branchId;
      const permitted = !ctx.approvalId && branchId !== ctx.branchId
        ? await accessService.can(ctx.tenantDb, ctx.organizationId, ctx.userId, WAIVE, branchId)
        : ctx.grants.has(WAIVE);
      if (!permitted) {
        throw createError('You do not have permission to waive the joining fee here', 403, 'permission_denied');
      }
    }

    // Re-checked at approval time: the plan may have been archived between the
    // request and the decision. `enrollMember` itself re-derives this same plan,
    // so the field name and the ACTIVE check must match it exactly, or a request
    // that passes validation here could still fail — or worse, silently pass a
    // plan this check never actually looked at — when execute() runs.
    const { MembershipPlan } = ctx.tenantDb.models;
    const plan = await MembershipPlan.findOne({ where: { id: payload.planId, status: 'ACTIVE' } });
    if (!plan) throw createError('That membership plan no longer exists or is inactive', 409);
  },

  execute: async (ctx, payload) => {
    if (payload.accountOnly === true) {
      return require('../user.service').createMember(payload, ctx.tenantDb);
    }
    if (payload.familyMemberReplaceQuoteId) {
      const quote = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.familyMemberReplaceQuoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      const familyId = quote?.pricingSnapshot?.familyId;
      const actorId = ctx.approvalId ? ctx.requestedBy : ctx.userId;
      const result = await require('../family-members.service').applyAddMember({
        tenantDb: ctx.tenantDb, user: { id: actorId }, grants: ctx.grants,
      }, familyId, {
        quoteId: payload.familyMemberReplaceQuoteId,
        reason: payload.reason,
        idempotencyKey: ctx.approvalId || ctx.idempotencyKey || `family-replace-${payload.familyMemberReplaceQuoteId}-${actorId}`,
      }, { approvedRequest: Boolean(ctx.approvalId) || ctx.grants?.has('members.create.direct') === true });
      return { ...result, id: result.payment?.id || result.memberSubscription.id };
    }
    if (payload.familyMemberAddQuoteId) {
      const quote = await ctx.tenantDb.models.MembershipPriceQuote.findOne({ where: { quoteId: payload.familyMemberAddQuoteId, membershipType: 'FAMILY' }, order: [['quoteId', 'ASC']] });
      const familyId = quote?.pricingSnapshot?.familyId;
      const actorId = ctx.approvalId ? ctx.requestedBy : ctx.userId;
      const result = await require('../family-members.service').applyAddMember({
        tenantDb: ctx.tenantDb, user: { id: actorId }, grants: ctx.grants,
      }, familyId, {
        quoteId: payload.familyMemberAddQuoteId,
        idempotencyKey: ctx.approvalId || ctx.idempotencyKey || `family-add-${payload.familyMemberAddQuoteId}-${actorId}`,
      }, { approvedRequest: Boolean(ctx.approvalId) || ctx.grants?.has('members.create.direct') === true });
      return { ...result, id: result.payment?.id || result.memberSubscription.id };
    }
    if (payload.familyQuoteId) {
      const actorId = ctx.approvalId ? ctx.userId : ctx.userId;
      const result = await require('../family-staff.service').checkout({
        tenantDb: ctx.tenantDb, user: { id: actorId }, grants: ctx.grants, branchId: ctx.branchId,
      }, {
        quoteId: payload.familyQuoteId,
        idempotencyKey: ctx.approvalId || `family-${payload.familyQuoteId}-${actorId}`,
        paymentCollected: payload.paymentCollected,
        collectionMethod: payload.collectionMethod,
      });
      return { ...result, id: result.payment.id };
    }
    if (payload.familyDraftId) {
      const actorId = ctx.approvalId ? ctx.requestedBy : ctx.userId;
      return require('../family-invitation.service').addDeskMember({
        tenantDb: ctx.tenantDb,
        user: { id: actorId },
      }, payload.familyDraftId, {
        ...payload,
        branchId: payload.branchId || ctx.branchId,
        contactlessMember: {
          fullName: payload.fullName,
          dateOfBirth: payload.dateOfBirth,
          gender: payload.gender,
          noContact: payload.noContact,
        },
      }, actorId);
    }
    const gymService = require('../gym.service');
    // enrollMember destructures branchId straight off this object — it is not
    // a separate argument the way ctx.branchId is here. The engine keeps
    // branch and payload apart everywhere else (the POST body sends them as
    // sibling keys), so this merge is the one place it has to happen, or
    // branchId arrives as undefined and every WHERE clause inside
    // enrollMember that filters by it fails with exactly that error.
    const allowedPayload = await withRequesterWaiver(ctx, payload);
    const enrollPayload = { ...allowedPayload, branchId: payload.branchId || ctx.branchId };

    // The enrolling identity is the approver on the approval path and the
    // actor on the direct path; either way it is someone who holds the
    // permission, so `enrollMember` is told it is always a host-level enroller.
    //
    // ctx.collectedBy is set only when this ran through decide() on a request
    // someone already marked collected (see approval.service.js#markCollected)
    // — never present on the direct-tier path, since there's no approval gap
    // to pre-collect against there. When it is, enrollMember attributes the
    // resulting payment to the real collector instead of ctx.userId (who, on
    // this path, is the approver).
    const requestCollected = payload.paymentCollected === true
      || payload.collected === true
      || payload.payment?.collected === true;
    const collection = ctx.collectedBy
      ? { collectedBy: ctx.collectedBy, collectedAt: ctx.collectedAt, collectionMethod: ctx.collectionMethod }
      : requestCollected
        ? {
          collectedBy: ctx.approvalId ? ctx.requestedBy : ctx.userId,
          collectedAt: new Date(),
          collectionMethod: payload.collectionMethod || payload.paymentMethod || 'CASH',
        }
        : null;

    const canVerify = Boolean(ctx.grants?.isOwner || ctx.grants?.has?.('payments.verify'));
    const enrolled = await gymService.enrollMember(
      ctx.tenantDb,
      ctx.organizationId,
      enrollPayload,
      {
        // Approval is only authorization to create the member. It must never
        // turn an uncollected request, or staff-collected cash, into verified
        // money; verification is a separate payments.verify action.
        // Keep the legacy enrollment attribution shape for callers.  The
        // explicit canVerify flag, not the role label, controls whether the
        // payment may be verified.
        role: 'GYM_HOST',
        id: ctx.userId,
        canVerify: ctx.approvalId ? false : canVerify,
      },
      collection
    );
    // The generic engine keys audit entries and approval_requests.resultRef off
    // a top-level `.id` (see approval.service.js) — enrollMember's own return
    // has none. The payment is what a viewer of this result actually needs to
    // act on next (it may still be STAFF_COLLECTED, awaiting verify), so that's
    // what `id` points to here, not the subscription or the user.
    return { ...enrolled, id: enrolled.payment.id };
  },
});

/**
 * members.update — edit a member's own details (name / email / phone / notes).
 *
 * Scoped to `ctx.branchId`: the target must already have some subscription
 * there, so this can't be used as a back door to edit a member who has never
 * actually been part of the branch the caller holds this permission on.
 */
register({
  actionKey: 'members.update',

  summarize: (payload) => `Edit — ${payload.fullName || payload.memberUserId || 'member'}`,

  validate: async (ctx, payload) => {
    if (!payload || !payload.memberUserId) {
      throw createError('A member is required', 400);
    }
    if (!ctx.branchId) {
      throw createError('A branch is required to edit a member', 400);
    }
    if (payload.contactClaim === true) {
      const member = await ctx.tenantDb.models.MemberSubscription.findOne({ where: { userId: payload.memberUserId, branchId: ctx.branchId } });
      if (!member) throw createError('That member is not part of this branch', 404);
      if (!payload.email) throw createError('An email address is required', 422, 'validation_failed');
      return;
    }
    const hasAnyField = [
      'fullName', 'email', 'phone', 'notes', 'gender', 'dateOfBirth', 'heightCm', 'weightKg',
      'fitnessGoal', 'medicalNotes', 'emergencyContactName', 'emergencyContactPhone',
    ].some((k) => payload[k] !== undefined);
    if (!hasAnyField) {
      throw createError('Nothing to update', 400);
    }

    const { MemberSubscription } = ctx.tenantDb.models;
    const belongs = await MemberSubscription.findOne({
      where: { userId: payload.memberUserId, branchId: ctx.branchId },
    });
    if (!belongs) throw createError('That member is not part of this branch', 404);
  },

  execute: async (ctx, payload) => {
    if (payload.contactClaim === true) {
      return require('../contactless-member.service').issue({
        tenantDb: ctx.tenantDb,
        organizationId: ctx.organizationId,
        memberUserId: payload.memberUserId,
        email: payload.email,
        delivery: payload.delivery,
        actorId: ctx.approvalId ? ctx.requestedBy : ctx.userId,
      });
    }
    const gymService = require('../gym.service');
    const user = await gymService.updateMemberProfile(ctx.tenantDb, payload.memberUserId, {
      fullName: payload.fullName,
      email: payload.email,
      phone: payload.phone,
      notes: payload.notes ?? payload.medicalNotes,
    });
    const profile = Object.fromEntries([
      'gender', 'dateOfBirth', 'heightCm', 'weightKg', 'fitnessGoal', 'emergencyContactName', 'emergencyContactPhone',
    ].filter((key) => payload[key] !== undefined).map((key) => [key, payload[key]]));
    if (Object.keys(profile).length) {
      const { MemberProfile } = ctx.tenantDb.models;
      const [row] = await MemberProfile.findOrCreate({ where: { userId: payload.memberUserId }, defaults: { userId: payload.memberUserId } });
      await row.update(profile);
    }
    return require('../user.service').getUserById(user.id, ctx.tenantDb);
  },
});
