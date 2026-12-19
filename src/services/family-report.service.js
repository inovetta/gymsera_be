const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');

const inRange = (date, from, to) => {
  const value = new Date(date).toISOString().slice(0, 10);
  return (!from || value >= from) && (!to || value <= to);
};

const report = async (req, query = {}) => {
  const { branchId = null, from = null, to = null, groupBy = 'status' } = query;
  if (!['plan', 'status'].includes(groupBy)) throw createError('groupBy must be plan or status', 422, 'validation_failed');
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) || (from && to && from > to)) {
    throw createError('from and to must be ordered YYYY-MM-DD dates', 422, 'validation_failed');
  }
  const { FamilySubscription, FamilyMember, FamilyMembershipPlan, MemberSubscription, Payment } = req.tenantDb.models;
  const permitted = req.familyReportBranchIds;
  const where = {};
  if (branchId) where.branchId = branchId;
  else if (Array.isArray(permitted)) where.branchId = { [Op.in]: permitted };
  const families = await FamilySubscription.findAll({ where, order: [['createdAt', 'DESC'], ['id', 'ASC']] });
  const familyRows = [];
  for (const family of families) {
    if (!inRange(family.createdAt, from, to)) continue;
    const members = await FamilyMember.findAll({
      where: { familySubscriptionId: family.id, branchId: family.branchId, state: { [Op.notIn]: ['REMOVED', 'REPLACED'] } },
      order: [['slotNumber', 'ASC'], ['id', 'ASC']],
    });
    let visible = true;
    for (const member of members) {
      try {
        await require('./member-gender-scope.service').assertInScope(req.tenantDb, {
          memberId: member.userId || member.contactlessMemberId, branchId: family.branchId,
          genderScope: req.familyReportGenderScopes?.[family.branchId] || 'BOTH',
        });
      } catch (err) {
        if (err.statusCode === 404 || err.status === 404) { visible = false; break; }
        throw err;
      }
    }
    if (!visible) continue;
    const primary = members.find((member) => Number(member.slotNumber) === 1);
    const subscription = primary?.memberSubscriptionId && await MemberSubscription.findOne({ where: { id: primary.memberSubscriptionId, branchId: family.branchId }, order: [['id', 'ASC']] });
    const payments = subscription ? await Payment.findAll({
      where: { referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', status: { [Op.in]: ['PENDING', 'STAFF_COLLECTED', 'COMPLETED'] } },
      order: [['createdAt', 'ASC'], ['id', 'ASC']],
    }) : [];
    const plan = await FamilyMembershipPlan.findOne({ where: { id: family.familyPlanId, branchId: family.branchId }, order: [['id', 'ASC']] });
    familyRows.push({ family, members, plan, payments });
  }

  const groups = new Map();
  for (const row of familyRows) {
    const key = groupBy === 'status' ? row.family.status : row.family.familyPlanId;
    const label = groupBy === 'status' ? row.family.status : (row.plan?.name || String(row.family.familyPlanId));
    const aggregate = groups.get(key) || { key, label, familySubscriptions: 0, memberCount: 0, paymentCount: 0, collectedMinor: 0, pendingMinor: 0 };
    aggregate.familySubscriptions += 1;
    aggregate.memberCount += row.members.length;
    aggregate.paymentCount += row.payments.length;
    for (const payment of row.payments) {
      if (['STAFF_COLLECTED', 'COMPLETED'].includes(payment.status)) aggregate.collectedMinor += toMinorUnits(payment.amount);
      else if (payment.status === 'PENDING') aggregate.pendingMinor += toMinorUnits(payment.amount);
    }
    groups.set(key, aggregate);
  }
  const rows = [...groups.values()].map(({ collectedMinor, pendingMinor, ...row }) => ({
    ...row, collectedAmount: Number(fromMinorUnits(collectedMinor)), pendingAmount: Number(fromMinorUnits(pendingMinor)),
  })).sort((a, b) => String(a.key).localeCompare(String(b.key)));
  return {
    familySubscriptions: familyRows.length,
    memberCount: familyRows.reduce((count, row) => count + row.members.length, 0),
    paymentCount: familyRows.reduce((count, row) => count + row.payments.length, 0),
    collectedAmount: Number(fromMinorUnits(rows.reduce((sum, row) => sum + toMinorUnits(row.collectedAmount), 0))),
    pendingAmount: Number(fromMinorUnits(rows.reduce((sum, row) => sum + toMinorUnits(row.pendingAmount), 0))),
    rows,
  };
};

module.exports = { report };
