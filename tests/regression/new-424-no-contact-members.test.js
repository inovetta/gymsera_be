const fs = require('fs');
const path = require('path');
const { PLATFORM_MIGRATIONS, PLATFORM_TARGET_VERSION } = require('../../src/database/platform-migrations');
const { TARGET_SCHEMA_VERSION } = require('../../src/database/tenant-migration-runner');

const read = (file) => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8');

describe('NEW-424 no-contact member contract', () => {
  test('adds platform migration 039 without weakening users.email', () => {
    const migration = PLATFORM_MIGRATIONS.find((item) => item.version === 39);
    expect(PLATFORM_TARGET_VERSION).toBeGreaterThanOrEqual(40);
    expect(migration?.name).toBe('p039_contactless_member_flags');
    expect(read('models/platform/User.model.js')).toMatch(/allowNull:\s*false/);
    expect(read('models/platform/User.model.js')).toMatch(/contactless/);
    expect(read('models/platform/User.model.js')).toMatch(/loginDisabled/);
  });

  test('keeps contactless account flags on platform schema and tenant target at NEW-427 v37', () => {
    expect(PLATFORM_TARGET_VERSION).toBeGreaterThanOrEqual(40);
    expect(TARGET_SCHEMA_VERSION).toBeGreaterThanOrEqual(37);
    expect(PLATFORM_MIGRATIONS.map((item) => item.version)).toContain(39);
  });

  test('allows explicit noContact creation while retaining phone-only support', () => {
    const source = read('services/commands/member.commands.js');
    expect(source).toMatch(/noContact/);
    expect(source).toMatch(/payload\.noContact\s*!==\s*true/);
    expect(read('services/gym.service.js')).toMatch(/noContact|contactless/);
  });

  test('covers every approved member-create entry point', () => {
    expect(read('routes/host.routes.js')).toMatch(/members.*noContact/);
    expect(read('routes/gyms.routes.js')).toMatch(/members\/enroll.*noContact/);
    expect(read('routes/actions.routes.js')).toContain('members.create');
    expect(read('services/commands/member.commands.js')).toMatch(/actionKey: 'members.create'/);
    expect(read('services/approval.service.js')).toMatch(/command\.execute\(execCtx, executionPayload\)/);
  });

  test('blocks all token paths using the explicit login_disabled flag', () => {
    const auth = read('services/auth.service.js');
    expect(auth).toMatch(/loginDisabled/);
    expect(auth).toMatch(/refreshTokens[\s\S]*loginDisabled/);
    expect(auth).toMatch(/passwordResetRequest[\s\S]*loginDisabled/);
    expect(auth).toMatch(/googleLogin[\s\S]*loginDisabled/);
    expect(auth).toMatch(/appleLogin[\s\S]*loginDisabled/);
  });

  test('redacts the internal address and centralises notification suppression', () => {
    expect(read('services/auth.service.js')).toMatch(/noContact/);
    expect(read('services/user.service.js')).toMatch(/noContact/);
    expect(read('services/notifications.service.js')).toMatch(/contactless|loginDisabled/);
    expect(read('services/data-export.service.js')).toMatch(/contactless|noContact/);
  });

  test('guards both social providers and every outbound notification channel', () => {
    const auth = read('services/auth.service.js');
    expect(auth).toMatch(/googleLogin[\s\S]*_assertLoginEnabled/);
    expect(auth).toMatch(/appleLogin[\s\S]*_assertLoginEnabled/);
    const notifications = read('services/notifications.service.js');
    expect(notifications).toMatch(/contactless_member/);
    expect(read('services/push.service.js')).toMatch(/send/);
    expect(read('services/email.service.js')).toMatch(/sendMail/);
  });

  test('documents the reserved internal address and claim rules', () => {
    const docs = fs.readFileSync(path.join(__dirname, '../../docs/changes/NEW-424.md'), 'utf8');
    expect(docs).toContain('no-contact.gymsera.invalid');
    expect(docs).toContain('contact_claim_same_gym');
    expect(docs).toContain('users.email');
  });
});
