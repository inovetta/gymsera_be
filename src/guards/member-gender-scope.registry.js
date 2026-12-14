/** Every staff-facing member-returning surface is an explicit NEW-427 review point. */
module.exports = Object.freeze([
  'gyms.members.list', 'gyms.members.summary', 'gyms.members.search',
  'host.members.lookup', 'host.members.list', 'host.members.summary', 'host.members.gender.update',
  'users.member.detail', 'users.member.history', 'users.member.statement',
  'attendance.member.history', 'reports.member.exports', 'devices.member.push',
  'approvals.list',
  // Last-slice routes are explicit crawl entries. Keys are stable review IDs;
  // a new member-returning handler must be added here and to the crawl table.
  'users.member.search',
  'attendance.list', 'attendance.today', 'attendance.range', 'attendance.report',
  'reports.dashboard', 'reports.monthly', 'reports.monthly.print', 'reports.monthly.pdf',
  'reports.yearly', 'reports.weekly-attendance', 'reports.branch',
  'devices.member.status', 'devices.member.remove', 'devices.member.enroll',
  'devices.branch.access-events',
  'approvals.mine',
]);
