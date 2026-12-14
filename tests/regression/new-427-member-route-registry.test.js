const fs = require('fs');
const path = require('path');
const registry = require('../../src/guards/member-gender-scope.registry');

const root = path.resolve(__dirname, '../../src/routes');
const directRoutes = (name) => (fs.readFileSync(path.join(root, name), 'utf8').match(/router\.(?:get|post|put|patch|delete)\s*\(/g) || []).length;
const helperRoutes = (name) => (fs.readFileSync(path.join(root, name), 'utf8').match(/^view\(/gm) || []).length;

describe('NEW-427 member route registry guard', () => {
  test('every registered route has a tested or reasoned not-applicable classification', () => {
    expect(Object.keys(registry.classification).sort()).toEqual([...registry].sort());
    for (const [route, classification] of Object.entries(registry.classification)) {
      expect({ route, kind: classification.kind, reason: Boolean(classification.reason) }).toMatchObject({
        route,
        kind: expect.stringMatching(/^(scoped|not_applicable)$/),
        reason: true,
      });
    }
  });

  test('contact claims enforce the same scoped member not-found rule', () => {
    expect(registry).toContain('users.member.contact');
    expect(registry.classification['users.member.contact']).toMatchObject({
      kind: 'scoped',
      reason: expect.stringContaining('404'),
    });
  });

  test('route-source inventories stay explicit so adding a handler requires registry review', () => {
    const inventory = {
      'attendance.routes.js': [directRoutes('attendance.routes.js'), 11],
      'reports.routes.js': [directRoutes('reports.routes.js'), 8],
      'approvals.routes.js': [directRoutes('approvals.routes.js'), 8],
      'notifications.routes.js': [directRoutes('notifications.routes.js'), 8],
      'host-device-push.routes.js': [directRoutes('host-device-push.routes.js'), 8],
      'host-devices.routes.js': [directRoutes('host-devices.routes.js'), 20],
      'host-devices view handlers': [helperRoutes('host-devices.routes.js'), 11],
      'users.routes.js': [directRoutes('users.routes.js'), 10],
    };
    for (const [source, [actual, classified]] of Object.entries(inventory)) {
      expect({ source, actual, classified }).toEqual({ source, actual: classified, classified });
    }
  });
});
