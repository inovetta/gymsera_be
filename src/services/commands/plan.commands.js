/**
 * Approvable commands for the Plans module.
 */
const { register } = require('./index');
const { createError } = require('../../utils/response.utils');
const { moneyText } = require('../../utils/currency.utils');

/**
 * plans.create.
 *
 * Mirrors the host's own POST /membership-plans exactly — same service call —
 * so a plan created through an approval has no way to diverge from one an
 * Org Admin creates directly.
 */
register({
  actionKey: 'plans.create',

  summarize: (payload) => {
    const price = payload.price != null ? moneyText(payload.price, payload.currency) : '';
    return [payload.name || 'Plan', price].filter(Boolean).join(' — ');
  },

  validate: async (ctx, payload) => {
    if (!payload || !payload.name || !payload.durationType || !payload.durationValue) {
      throw createError('A plan needs a name, a duration type and a duration value', 400);
    }
    if (payload.price == null || Number(payload.price) < 0) {
      throw createError('A plan needs a non-negative price', 400);
    }
    if (payload.branchId) {
      const { Branch } = ctx.tenantDb.models;
      const branch = await Branch.findOne({ where: { id: payload.branchId, status: 'ACTIVE' } });
      if (!branch) throw createError('That branch no longer exists or is inactive', 409);
    }
  },

  execute: async (ctx, payload) => {
    const membershipPlanService = require('../membership-plan.service');
    return membershipPlanService.createPlan(ctx.tenantDb, {
      ...payload,
      branchId: payload.branchId || ctx.branchId,
    });
  },
});

const planForWrite = async (ctx, payload) => {
  const plan = await ctx.tenantDb.models.MembershipPlan.findByPk(payload.planId);
  if (!plan) throw createError('Plan not found', 404, 'not_found');
  return plan;
};

const executePlanWrite = async (ctx, payload) => {
  const service = require('../membership-plan.service');
  const id = payload.planId;
  switch (payload.operation) {
    case 'update': return service.updatePlan(ctx.tenantDb, id, { ...payload.patch, actorId: ctx.userId });
    case 'status': return service.toggleStatus(ctx.tenantDb, id);
    case 'public': return service.togglePublic(ctx.tenantDb, id);
    case 'featured': return service.setFeatured(ctx.tenantDb, id);
    case 'posterUrl': return service.setPosterUrl(ctx.tenantDb, id, payload.posterUrl);
    default: throw createError('Unknown plan operation', 422, 'validation_failed');
  }
};

for (const actionKey of ['plans.update', 'plans.price.update']) {
  register({
    actionKey,
    summarize: (payload) => `Edit plan ${payload.planId}`,
    validate: async (ctx, payload) => {
      if (!payload?.planId || !payload.operation) throw createError('A plan and operation are required', 400);
      await planForWrite(ctx, payload);
    },
    execute: executePlanWrite,
  });
}

register({
  actionKey: 'plans.archive',
  summarize: (payload) => `Archive plan ${payload.planId}`,
  validate: async (ctx, payload) => { await planForWrite(ctx, payload); },
  execute: (ctx, payload) => require('../membership-plan.service').deletePlan(ctx.tenantDb, payload.planId),
});
