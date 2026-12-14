/** Every staff-facing member-returning surface is an explicit NEW-427 review point. */
module.exports = Object.freeze([
  'gyms.members.list', 'gyms.members.summary', 'gyms.members.search',
  'host.members.lookup', 'host.members.duplicate-check', 'host.members.list', 'host.members.summary', 'host.members.gender.update',
  'users.member.detail', 'users.member.history', 'users.member.statement',
  'attendance.member.history', 'reports.member.exports', 'devices.member.push',
  'approvals.list',
]);
