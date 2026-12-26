const { Op } = require('sequelize');
const { createError } = require('../utils/response.utils');

const maskName = (name) => String(name || '').trim().split(/\s+/).filter(Boolean)
  .map((part) => `${part[0].toUpperCase()}***`).join(' ');

const search = async (req) => {
  const q = String(req.query?.q || '').trim();
  if (q.length < 3) throw createError('q must contain at least 3 characters.', 422, 'validation_failed');
  const parsedLimit = req.query?.limit === undefined ? 10 : Number(req.query.limit);
  if (!Number.isInteger(parsedLimit) || parsedLimit < 1) throw createError('limit must be a positive integer.', 422, 'validation_failed');
  const limit = Math.min(parsedLimit, 20);
  const branchId = req.branchId;
  const genderScope = req.grants?.genderScope || 'BOTH';
  const scoped = await require('./member-gender-scope.service').findAuthoritativeSubscriptions(req.tenantDb, {
    where: { branchId }, branchId, genderScope,
    attributes: ['userId', 'branchId', 'status', 'gymGender', 'endDate', 'activatedAt', 'updatedAt'],
  });
  const visible = new Map();
  for (const sub of scoped) if (sub.userId && !visible.has(sub.userId)) visible.set(sub.userId, sub);
  if (!visible.size) return { members: [] };
  const { User } = require('../models/platform');
  const users = await User.findAll({
    where: { id: { [Op.in]: [...visible.keys()] }, role: 'MEMBER' },
    attributes: ['id', 'fullName', 'email', 'phone', 'status'],
    order: [['fullName', 'ASC'], ['id', 'ASC']],
  });
  const identities = await require('./devices/device-identity.service').identitiesOf(req.tenantDb, users.map((user) => user.id));
  const term = q.toLocaleLowerCase();
  const pii = req.grants?.has('members.pii.view') === true;
  const members = users.filter((user) => {
    const code = identities.get(user.id)?.pin;
    const codeText = code == null ? '' : `M-${String(code).padStart(6, '0')}`;
    return [user.fullName, user.email, user.phone, codeText].some((value) => String(value || '').toLocaleLowerCase().includes(term));
  }).map((user) => {
    const pin = identities.get(user.id)?.pin;
    return {
      memberId: user.id,
      displayName: pii ? user.fullName : maskName(user.fullName),
      memberCode: pin == null ? null : `M-${String(pin).padStart(6, '0')}`,
      status: visible.get(user.id)?.status || user.status,
    };
  }).slice(0, limit);
  return { members };
};

module.exports = { search, maskName };
