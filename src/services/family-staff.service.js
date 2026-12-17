const { createError } = require('../utils/response.utils');

const quote = async (req, input = {}) => {
  const { FamilySubscription, FamilyMember, FamilyMembershipPlan, Branch } = req.tenantDb.models;
  const branchId = input.branchId || req.branchId;
  let family;
  if (input.familyId) {
    family = await FamilySubscription.findOne({ where: { id: input.familyId, branchId, status: 'PENDING', paymentId: null }, order: [['id', 'ASC']] });
    if (!family) throw createError('Family draft not found at this branch.', 404, 'family_not_found');
  } else {
    if (!input.primaryMemberId || !input.familyPlanId || !branchId) throw createError('familyPlanId, branchId and primaryMemberId are required for a new staff family quote.', 422, 'validation_failed');
    const plan = await FamilyMembershipPlan.findOne({ where: { id: input.familyPlanId, branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    const branch = await Branch.findOne({ where: { id: branchId, status: 'ACTIVE' }, order: [['id', 'ASC']] });
    if (!plan || !branch) throw createError('Family plan not found at this branch.', 404, 'family_plan_not_found');
    const { User } = require('../models/platform');
    const primary = await User.findByPk(input.primaryMemberId, { attributes: ['id', 'status', 'contactless', 'loginDisabled'] });
    if (!primary || primary.status !== 'ACTIVE' || primary.contactless || primary.loginDisabled) throw createError('Primary member account is unavailable.', 404, 'family_primary_member_not_found');
    family = await req.tenantDb.sequelize.transaction(async (transaction) => {
      const created = await FamilySubscription.create({ branchId, familyPlanId: plan.id, primaryUserId: primary.id, payerUserId: primary.id, status: 'PENDING', priceSnapshot: {}, createdBy: req.user.id || req.user.sub, updatedBy: req.user.id || req.user.sub }, { transaction });
      await FamilyMember.create({ familySubscriptionId: created.id, branchId, slotNumber: 1, userId: primary.id, relationship: 'PRIMARY', state: 'ACCEPTED', acceptedAt: new Date(), createdBy: req.user.id || req.user.sub, updatedBy: req.user.id || req.user.sub }, { transaction });
      return created;
    });
  }
  if (input.members !== undefined && !Array.isArray(input.members)) throw createError('members must be an array.', 422, 'validation_failed');
  const seenSlots = new Set();
  for (const member of input.members || []) {
    if (!member || !Number.isInteger(Number(member.slotNumber)) || Number(member.slotNumber) < 2 || seenSlots.has(Number(member.slotNumber))) {
      throw createError('Family member slots must be unique integers beginning at 2.', 422, 'validation_failed');
    }
    seenSlots.add(Number(member.slotNumber));
    if (member.identityType === 'EXISTING_USER') {
      if (!member.email || !['SPOUSE', 'CHILD', 'PARENT', 'SIBLING', 'OTHER'].includes(member.relationship)) throw createError('Verified email and relationship are required for an account invitation.', 422, 'validation_failed');
      await require('./family-invitation.service').invite({ ...req, user: { ...req.user, id: family.primaryUserId } }, family.id, { slotNumber: Number(member.slotNumber), email: member.email, relationship: member.relationship });
    } else if (member.identityType === 'CONTACTLESS') {
      if (!req.grants?.has('members.create.direct')) throw createError('Contactless family members require the direct reception tier.', 403, 'permission_denied');
      await require('./family-invitation.service').addDeskMember(req, family.id, {
        ...member, branchId: family.branchId, slotNumber: Number(member.slotNumber),
      }, req.user.id || req.user.sub);
    } else throw createError('identityType must be EXISTING_USER or CONTACTLESS.', 422, 'validation_failed');
  }
  const result = await require('./family-purchase.service').quote(req, { familyId: family.id, pricingOptionId: input.pricingOptionId, concession: input.concession, staffContext: true });
  const canApply = req.grants?.has('members.create.direct') === true;
  const canRequest = req.grants?.has('members.create') === true;
  return {
    ...result,
    familyId: family.id,
    allowedActions: {
      apply: { allowed: canApply, reasonCode: canApply ? null : 'permission_denied' },
      request: { allowed: canRequest, reasonCode: canRequest ? null : 'permission_denied' },
    },
  };
};

module.exports = { quote };
