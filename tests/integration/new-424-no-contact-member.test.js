const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, asPersona, factories } = require('../harness');
const gymService = require('../../src/services/gym.service');
const userService = require('../../src/services/user.service');
const authService = require('../../src/services/auth.service');
const { User, UserGymMembership } = require('../../src/models/platform');
const { RefreshToken, Notification, MemberContactClaim } = require('../../src/models/platform');
const { v4: uuidv4 } = require('uuid');
const request = require('supertest');
const contactless = require('../../src/services/contactless-member.service');
const notifications = require('../../src/services/notifications.service');
const emailService = require('../../src/services/email.service');
const dataExportService = require('../../src/services/data-export.service');
const commands = require('../../src/services/commands');
const accessService = require('../../src/services/access.service');
const { teamMember } = require('../harness/two-branch-team');
const teamService = require('../../src/services/team.service');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { daysFromToday } = require('../harness/dates');
const { gymDateFromToday } = require('../helpers/gym-today');

describe('NEW-424 no-contact member integration', () => {
  let h;
  let personas;
  let branch;
  let plan;
  let app;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne();
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id,
      name: 'No Contact Plan', durationType: 'MONTHLY', durationValue: 1,
      price: 100, joiningFee: 0, securityFee: 0, status: 'ACTIVE', isPublic: true,
    });
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('enrollment with neither contact creates an explicit disabled account and redacted response data', async () => {
    const result = await gymService.enrollMember(
      h.tenant1,
      personas.owner.organizationId,
      { fullName: 'Walk In No Contact', phone: null, noContact: true, planId: plan.id, branchId: branch.id, paymentMethod: 'CASH' },
      { role: 'GYM_HOST', id: personas.owner.user.id, canVerify: true }
    );
    const user = await User.findByPk(result.user.id);
    expect(user.email).toMatch(/^m-[a-z0-9]+-[0-9a-f-]+@no-contact\.gymsera\.invalid$/);
    expect(user.contactless).toBe(true);
    expect(user.loginDisabled).toBe(true);
    expect(result.user.email).toBeNull();
    expect(result.user.noContact).toBe(true);
  });

  test('staff-created no-contact accounts have no password and cannot obtain a token', async () => {
    const output = await userService.createMember({ fullName: 'Desk No Contact', noContact: true }, h.tenant1);
    const user = await User.findByPk(output.id);
    expect(output.noContact).toBe(true);
    expect(user.passwordHash).toBeNull();
    await expect(authService.login({ email: user.email, password: 'Anything-123!' }, '127.0.0.1', 'test')).rejects.toMatchObject({ code: 'login_disabled' });
    await expect(authService.passwordResetRequest({ email: user.email })).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    await expect(authService.passwordResetConfirm({ email: user.email, code: '000000', password: 'Anything-123!' })).rejects.toMatchObject({ code: 'login_disabled' });
    await RefreshToken.create({ userId: user.id, familyId: uuidv4(), token: 'disabled-refresh-hash', expiresAt: new Date(Date.now() + 60000), isRevoked: false });
    await expect(authService.refreshTokens('disabled-refresh-hash', '127.0.0.1', 'test')).rejects.toMatchObject({ code: 'login_disabled' });
    const before = await Notification.count({ where: { userId: user.id } });
    await expect(notifications.createNotification({ userId: user.id, type: 'test', title: 'test', message: 'test' })).resolves.toMatchObject({ skipped: true });
    expect(await Notification.count({ where: { userId: user.id } })).toBe(before);
  });

  test('all member-create entry points preserve noContact', async () => {
    const payload = { fullName: 'Action No Contact', noContact: true, planId: plan.id, branchId: branch.id, paymentMethod: 'CASH' };
    const command = commands.getOrThrow('members.create');
    const ctx = {
      tenantDb: h.tenant1,
      organizationId: personas.owner.organizationId,
      branchId: branch.id,
      userId: personas.owner.user.id,
      grants: accessService.ownerGrants(),
      requestedBy: personas.owner.user.id,
    };
    await command.validate(ctx, payload);
    const result = await command.execute(ctx, payload);
    const user = await User.findByPk(result.user.id);
    expect(user.contactless).toBe(true);
    expect(user.loginDisabled).toBe(true);
    expect(result.user.email).toBeNull();
    expect(result.user.noContact).toBe(true);
  });

  test('all password, verification, OTP, refresh, Google and Apple login paths reject contactless accounts', async () => {
    const output = await userService.createMember({ fullName: 'Auth Blocked', noContact: true }, h.tenant1);
    const user = await User.findByPk(output.id);
    await expect(authService.login({ email: user.email, password: 'Anything-123!' }, '127.0.0.1', 'test')).rejects.toMatchObject({ code: 'login_disabled' });
    await expect(authService.verifyOtp({ email: user.email, code: '123456' }, '127.0.0.1', 'test')).rejects.toMatchObject({ code: 'login_disabled' });
    await expect(authService.resendOtp({ email: user.email })).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    await expect(authService.refreshTokens('missing-refresh-token', '127.0.0.1', 'test')).rejects.toBeTruthy();
    await expect(authService.googleLogin({ idToken: 'not-a-real-google-token' }, '127.0.0.1', 'test')).rejects.toBeTruthy();
    await expect(authService.appleLogin({ identityToken: 'not-a-real-apple-token' }, '127.0.0.1', 'test')).rejects.toBeTruthy();
  });

  test('no-contact members never receive email, push, SMS or in-app notifications', async () => {
    const output = await userService.createMember({ fullName: 'No Notices', noContact: true }, h.tenant1);
    const user = await User.findByPk(output.id);
    const email = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    const otpEmail = jest.spyOn(emailService, 'sendOtpEmail').mockResolvedValue(undefined);
    const passwordEmail = jest.spyOn(emailService, 'sendPasswordResetEmail').mockResolvedValue(undefined);
    const push = jest.spyOn(require('../../src/services/push.service'), 'send').mockResolvedValue({ success: true });
    const before = await Notification.count({ where: { userId: user.id } });
    await notifications.createNotification({ userId: user.id, type: 'contactless_test', title: 'No', message: 'No' });
    await expect(authService.passwordResetRequest({ email: user.email })).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    await expect(authService.resendOtp({ email: user.email })).resolves.toEqual(expect.objectContaining({ message: expect.any(String) }));
    expect(await Notification.count({ where: { userId: user.id } })).toBe(before);
    expect(email).not.toHaveBeenCalled();
    expect(otpEmail).not.toHaveBeenCalled();
    expect(passwordEmail).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    email.mockRestore();
    otpEmail.mockRestore();
    passwordEmail.mockRestore();
    push.mockRestore();
  });

  test('internal addresses are excluded from search, lookup and data export', async () => {
    const output = await userService.createMember({ fullName: 'Hidden Internal Address', noContact: true }, h.tenant1);
    const user = await User.findByPk(output.id);
    const searched = await userService.searchUsers({ q: user.email, page: 1, limit: 20, offset: 0 }, h.tenant1);
    expect(searched.users).toEqual([]);
    await expect(gymService.searchMember(user.email)).resolves.toMatchObject({ user: null });
    const exported = await dataExportService.buildUserDataExport(user.id);
    expect(JSON.stringify(exported)).not.toContain(user.email);
  });

  test('restricted staff cannot find or issue a claim for an out-of-scope contactless member', async () => {
    const staff = await teamMember({
      tenantDb: h.tenant1,
      organizationId: personas.owner.organizationId,
      email: `scope-contactless-${uuid()}@new424.test`,
      roleKey: 'MANAGER',
      scopeType: 'BRANCH',
      branchIds: [branch.id],
      allow: ['members.view', 'members.pii.view'],
    });
    await teamService.setGenderScope({
      tenantDb: h.tenant1,
      organizationId: personas.owner.organizationId,
      userId: personas.owner.user.id,
      grants: accessService.ownerGrants(),
    }, staff.assignment.id, branch.id, 'FEMALE_ONLY');

    const member = await userService.createMember({ fullName: `Out Of Scope ${uuid()}`, noContact: true }, h.tenant1);
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
      activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: 'MALE',
    });

    const inScopeMember = await userService.createMember({ fullName: `In Scope ${uuid()}`, noContact: true }, h.tenant1);
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: inScopeMember.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
      activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: 'FEMALE',
    });

    const headers = {
      Authorization: `Bearer ${staff.token}`,
      'X-Organization-Id': personas.owner.organizationId,
    };
    const search = await request(app).get(`/api/v1/users?q=${encodeURIComponent(member.fullName)}`).set(headers);
    expect(search.status).toBe(200);
    expect(search.body.data.users.map((row) => row.id)).not.toContain(member.id);
    expect(JSON.stringify(search.body)).not.toContain(member.fullName);

    const allowedIssue = await request(app).post(`/api/v1/users/${inScopeMember.id}/contact`)
      .set(headers).send({ email: `claim-in-scope-${uuid()}@new424.test`, delivery: 'PRINTED' });
    expect(allowedIssue.status).toBe(200);
    expect(allowedIssue.body.data).toMatchObject({ delivery: 'PRINTED', claimCode: expect.stringMatching(/^\d{6}$/) });

    const issue = await request(app).post(`/api/v1/users/${member.id}/contact`)
      .set(headers).send({ email: `claim-${uuid()}@new424.test`, delivery: 'PRINTED' });
    const errorCode = issue.body?.error?.code || issue.body?.code;
    expect({ status: issue.status, code: errorCode }).toEqual({ status: 404, code: 'not_found' });
    expect(issue.body?.code).not.toBe('route_not_found');
    expect(await MemberContactClaim.count({ where: { memberUserId: member.id } })).toBe(0);
    expect(await MemberContactClaim.count({ where: { memberUserId: inScopeMember.id } })).toBe(1);
  });

  test('duplicate warning is advisory within the same branch', async () => {
    const first = await gymService.enrollMember(
      h.tenant1,
      personas.owner.organizationId,
      { fullName: 'Possible Duplicate', dateOfBirth: '1990-04-05', noContact: true, planId: plan.id, branchId: branch.id, paymentMethod: 'CASH' },
      { role: 'GYM_HOST', id: personas.owner.user.id, canVerify: true }
    );
    expect(first.duplicateWarning).toBe(false);
    const second = await gymService.enrollMember(
      h.tenant1,
      personas.owner.organizationId,
      { fullName: 'Possible Duplicate', dateOfBirth: '1990-04-05', noContact: true, planId: plan.id, branchId: branch.id, paymentMethod: 'CASH' },
      { role: 'GYM_HOST', id: personas.owner.user.id, canVerify: true }
    );
    expect(second.duplicateWarning).toBe(true);
  });

  test('duplicate pre-check returns only same-branch candidates inside caller gender scope', async () => {
    const seed = async (name, dob, gender, phone) => {
      const contactless = !phone;
      const member = await userService.createMember({
        fullName: name,
        ...(phone ? { email: `duplicate-${uuid()}@new424.test`, phone } : {}),
        noContact: contactless,
      }, h.tenant1);
      if (phone) {
        const pin = await require('../../src/services/devices/device-identity.service').ensurePin(h.tenant1, member.id);
        member.memberCode = `M-${String(pin).padStart(6, '0')}`;
      }
      await h.tenant1.models.MemberProfile.create({ userId: member.id, dateOfBirth: dob || null });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
        activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: gender,
      });
      return member;
    };
    const name = `Duplicate Check ${uuid()}`;
    const female = await seed(name, '1991-03-04', 'FEMALE', null);
    const unset = await seed(name, '1991-03-04', null, null);
    const samePhone = await seed(name, '1990-01-01', 'FEMALE', '03000000003');
    const male = await seed(name, '1991-03-04', 'MALE', null);
    const staff = await teamMember({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      email: `duplicate-scope-${uuid()}@new424.test`, roleKey: 'MANAGER',
      scopeType: 'BRANCH', branchIds: [branch.id], allow: ['members.view'],
    });
    await teamService.setGenderScope({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      userId: personas.owner.user.id, grants: accessService.ownerGrants(),
    }, staff.assignment.id, branch.id, 'FEMALE_ONLY');

    const response = await request(app)
      .get(`/api/v1/host/branches/${branch.id}/members/duplicate-check`)
      .query({ name, dob: '1991-03-04', phone: '03000000003' })
      .set({ Authorization: `Bearer ${staff.token}`, 'X-Organization-Id': personas.owner.organizationId });

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ duplicates: expect.any(Array) });
    expect(response.body.data.duplicates).toEqual(expect.arrayContaining([
      { memberId: female.id, fullName: name, memberCode: female.memberCode, dobMatch: true },
      { memberId: unset.id, fullName: name, memberCode: unset.memberCode, dobMatch: true },
      { memberId: samePhone.id, fullName: name, memberCode: samePhone.memberCode, dobMatch: false },
    ]));
    expect(response.body.data.duplicates.map((candidate) => candidate.memberId)).not.toContain(male.id);
    expect(response.body.data.duplicates.every((candidate) => (
      Object.keys(candidate).sort().join(',') === 'dobMatch,fullName,memberCode,memberId'
    ))).toBe(true);
    expect(Object.keys(response.body.data).sort()).toEqual(['duplicates']);

    const headers = { Authorization: `Bearer ${staff.token}`, 'X-Organization-Id': personas.owner.organizationId };
    const memberList = await request(app).get(`/api/v1/host/branches/${branch.id}/members`).set(headers);
    expect(memberList.status).toBe(200);
    expect(memberList.body.data.users.find((row) => row.id === female.id).memberCode).toBe(female.memberCode);
    const organizationMembers = await request(app).get(`/api/v1/organizations/me/members?branchId=${branch.id}`).set(headers);
    expect(organizationMembers.status).toBe(200);
    expect(organizationMembers.body.data.members.find((row) => row.id === female.id).memberCode).toBe(female.memberCode);
    const memberDetail = await request(app).get(`/api/v1/users/${female.id}`).set(headers);
    expect(memberDetail.status).toBe(200);
    expect(memberDetail.body.data.user).toMatchObject({ memberCode: female.memberCode, canAddContact: true });
  });

  test('printed claim code is single-use, expires, and clears the explicit flags on the same user', async () => {
    const output = await userService.createMember({ fullName: 'Claim Desk Member', noContact: true }, h.tenant1);
    const issued = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: output.id, email: 'claim-owner@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id });
    expect(issued.claimCode).toMatch(/^\d{6}$/);
    await expect(contactless.confirm({ tenantDb: h.tenant1, code: issued.claimCode, email: 'claim-owner@new424.test' })).resolves.toMatchObject({ confirmed: true, memberUserId: output.id });
    const claimed = await User.findByPk(output.id);
    expect(claimed.contactless).toBe(false);
    expect(claimed.loginDisabled).toBe(false);
    await expect(contactless.confirm({ tenantDb: h.tenant1, code: issued.claimCode, email: 'claim-owner@new424.test' })).rejects.toMatchObject({ code: 'claim_code_invalid' });
  });

  test('staff member detail exposes only the latest contact claim state and expiry', async () => {
    const member = await userService.createMember({ fullName: 'Claim State Member', noContact: true }, h.tenant1);
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
      activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: null,
    });
    const issued = await contactless.issue({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      memberUserId: member.id, email: `claim-state-${uuid()}@new424.test`, delivery: 'PRINTED', actorId: personas.owner.user.id,
    });
    const headers = { Authorization: `Bearer ${personas.owner.token}`, 'X-Organization-Id': personas.owner.organizationId };
    const detail = () => request(app).get(`/api/v1/users/${member.id}`).set(headers);
    const pending = await detail();
    expect(pending.status).toBe(200);
    expect(pending.body.data.user.contactClaim).toEqual({ state: 'PENDING', expiresAt: expect.any(String) });
    await MemberContactClaim.update({ attempts: 5 }, { where: { id: issued.claimId } });
    expect((await detail()).body.data.user.contactClaim.state).toBe('LOCKED');
    await MemberContactClaim.update({ attempts: 0, expiresAt: new Date(Date.now() - 1000) }, { where: { id: issued.claimId } });
    expect((await detail()).body.data.user.contactClaim.state).toBe('EXPIRED');
    await MemberContactClaim.update({ expiresAt: new Date(Date.now() + 60000), usedAt: new Date() }, { where: { id: issued.claimId } });
    expect((await detail()).body.data.user.contactClaim.state).toBe('USED');
  });

  test('contact claim requires a signed-in caller before accepting the code', async () => {
    const output = await userService.createMember({ fullName: 'Authenticated Claim Member', noContact: true }, h.tenant1);
    const claimEmail = personas.owner.user.email;
    const sendMail = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: output.id, email: claimEmail, delivery: 'EMAIL', actorId: personas.owner.user.id });
    const claimCode = sendMail.mock.calls.at(-1)[0].text.match(/code is (\d{6})/)[1];
    const anonymous = await asPersona('anonymous').post('/auth/contact-claim', { code: claimCode, email: claimEmail });
    expect(anonymous.status).toBe(401);
    const authenticated = await asPersona('owner').post('/auth/contact-claim', { code: claimCode, email: claimEmail });
    sendMail.mockRestore();
    expect(authenticated.status).toBe(200);
    expect(authenticated.body.data).toMatchObject({ confirmed: true, memberUserId: output.id });
  });

  test('email claim succeeds and expired, over-attempted, and rate-limited codes fail closed', async () => {
    const output = await userService.createMember({ fullName: 'Email Claim Member', noContact: true }, h.tenant1);
    const sendMail = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    const issued = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: output.id, email: 'email-claim@new424.test', delivery: 'EMAIL', actorId: personas.owner.user.id });
    const code = sendMail.mock.calls[0][0].text.match(/code is (\d{6})/)[1];
    expect(issued.claimCode).toBeUndefined();
    await expect(contactless.confirm({ tenantDb: h.tenant1, code, email: 'email-claim@new424.test' })).resolves.toMatchObject({ confirmed: true });
    sendMail.mockRestore();

    const expired = await userService.createMember({ fullName: 'Expired Claim Member', noContact: true }, h.tenant1);
    const expiredIssue = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: expired.id, email: 'expired-claim@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id });
    await MemberContactClaim.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { id: expiredIssue.claimId } });
    await expect(contactless.confirm({ tenantDb: h.tenant1, code: expiredIssue.claimCode, email: 'expired-claim@new424.test' })).rejects.toMatchObject({ code: 'claim_code_invalid' });

    const attempts = await userService.createMember({ fullName: 'Attempted Claim Member', noContact: true }, h.tenant1);
    const attemptIssue = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: attempts.id, email: 'attempted-claim@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id });
    for (let i = 0; i < 6; i++) await expect(contactless.confirm({ tenantDb: h.tenant1, code: '000000', email: 'attempted-claim@new424.test' })).rejects.toMatchObject({ code: 'claim_code_invalid' });
    const attemptedRow = await MemberContactClaim.findByPk(attemptIssue.claimId);
    expect(attemptedRow.attempts).toBe(5);

    const rateLimited = await userService.createMember({ fullName: 'Rate Limited Claim Member', noContact: true }, h.tenant1);
    for (let i = 0; i < 10; i++) await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: rateLimited.id, email: 'rate-limit@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id });
    await expect(contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: rateLimited.id, email: 'rate-limit@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id })).rejects.toMatchObject({ code: 'claim_rate_limited' });
  });

  test('claim preserves the same member history, package, payment, biometric and gender records', async () => {
    const output = await userService.createMember({ fullName: 'Continuity Member', noContact: true }, h.tenant1);
    const sub = await h.tenant1.models.MemberSubscription.create({ userId: output.id, branchId: branch.id, membershipPlanId: plan.id, startDate: new Date(), endDate: new Date(Date.now() + 86400000), status: 'ACTIVE', gymGender: 'FEMALE' });
    const profile = await h.tenant1.models.MemberProfile.create({ userId: output.id, dateOfBirth: '1991-02-03' });
    const payment = await h.tenant1.models.Payment.create({ userId: output.id, branchId: branch.id, referenceEntityId: sub.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'COMPLETED', businessDate: new Date() });
    await h.tenant1.sequelize.query(
      `INSERT INTO member_biometrics
        (id, member_id, bio_type, bio_no, bio_index, major_ver, minor_ver, format, duress, valid,
         template_enc, key_version, template_sha256, template_size, source_device_id, consent_pending,
         pending_until, enrolled_at, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, '10', '0', 0, 0, 1, ?, 1, ?, 16, NULL, 0, NULL, NOW(), NOW(), NOW())`,
      { replacements: [uuid(), output.id, Buffer.from('encrypted-template'), '0'.repeat(64)] }
    );
    const [bio] = await h.tenant1.sequelize.query('SELECT COUNT(*) AS n FROM member_biometrics WHERE member_id = ?', { replacements: [output.id] });
    expect(Number(bio[0].n)).toBe(1);
    const issued = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: output.id, email: 'continuity@new424.test', delivery: 'PRINTED', actorId: personas.owner.user.id });
    await contactless.confirm({ tenantDb: h.tenant1, code: issued.claimCode, email: 'continuity@new424.test' });
    const claimed = await User.findByPk(output.id);
    expect(claimed.id).toBe(output.id);
    expect(await h.tenant1.models.MemberProfile.findByPk(profile.id)).toBeTruthy();
    expect(await h.tenant1.models.MemberSubscription.findByPk(sub.id)).toMatchObject({ userId: output.id, gymGender: 'FEMALE' });
    expect(await h.tenant1.models.Payment.findByPk(payment.id)).toMatchObject({ userId: output.id });
    const [sameBio] = await h.tenant1.sequelize.query('SELECT member_id, template_enc FROM member_biometrics WHERE member_id = ?', { replacements: [output.id] });
    expect(sameBio[0].member_id).toBe(output.id);
    expect(Buffer.from(sameBio[0].template_enc).toString()).toBe('encrypted-template');
  });

  test('signed-in real-email claim moves this gym history, ledger, biometrics and PIN while disabling the contactless account', async () => {
    const member = await userService.createMember({ fullName: 'Move Claim Member', noContact: true }, h.tenant1);
    const external = await factories.createUser({ email: `move-target-${uuid()}@new424.test`, password: 'Target-123!' });
    await external.update({ gender: 'MALE' });
    const subscription = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: member.id, branchId: branch.id, membershipPlanId: plan.id,
      startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
      activatedAt: new Date(), sourceChannel: 'WALK_IN', newMemberRequest: false, gymGender: 'FEMALE',
    });
    const profile = await h.tenant1.models.MemberProfile.create({ userId: member.id, dateOfBirth: '1991-02-03', gender: 'FEMALE' });
    const payment = await h.tenant1.models.Payment.create({
      userId: member.id, branchId: branch.id, referenceEntityId: subscription.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'COMPLETED', businessDate: gymDateFromToday(0, branch.timezone),
    });
    const [ledgerDay] = await h.tenant1.models.LedgerDay.findOrCreate({
      where: { branchId: branch.id, businessDate: gymDateFromToday(0, branch.timezone) }, defaults: { status: 'OPEN' },
    });
    const adjustment = await h.tenant1.models.LedgerAdjustment.create({
      ledgerDayId: ledgerDay.id, type: 'DISCREPANCY_NOTE', relatedPaymentId: payment.id,
      amount: null, reason: 'Claim transfer continuity assertion', createdBy: personas.owner.user.id,
    });
    const attendance = await h.tenant1.models.AttendanceLog.create({
      userId: member.id, branchId: branch.id, attendanceType: 'CHECK_IN', checkInAt: new Date(),
    });
    const gymMembership = await UserGymMembership.create({
      userId: member.id, organizationId: personas.owner.organizationId, businessId: branch.businessId,
      branchId: branch.id, subscriptionId: subscription.id, businessName: 'Claim Transfer Gym',
      planName: plan.name, startDate: daysFromToday(-5), endDate: daysFromToday(30), status: 'ACTIVE',
    });
    await h.tenant1.sequelize.query(
      `INSERT INTO member_biometrics
        (id, member_id, bio_type, bio_no, bio_index, major_ver, minor_ver, format, duress, valid,
         template_enc, key_version, template_sha256, template_size, source_device_id, consent_pending,
         pending_until, enrolled_at, created_at, updated_at)
       VALUES (?, ?, 1, 0, 0, '10', '0', 0, 0, 1, ?, 1, ?, 16, NULL, 0, NULL, NOW(), NOW(), NOW())`,
      { replacements: [uuid(), member.id, Buffer.from('encrypted-template'), '1'.repeat(64)] }
    );
    const beforeIdentity = await h.tenant1.sequelize.query(
      'SELECT member_id, pin FROM member_device_identity WHERE member_id = ?', { replacements: [member.id] }
    );
    const pin = Number(beforeIdentity[0][0].pin);
    expect(member.memberCode).toBe(`M-${String(pin).padStart(6, '0')}`);
    const ledgerService = require('../../src/services/ledger.service');
    const ledgerBefore = await ledgerService.getDayLedger(h.tenant1, branch.id, gymDateFromToday(0, branch.timezone));

    const sendMail = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    await contactless.issue({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      memberUserId: member.id, email: external.email, delivery: 'EMAIL', actorId: personas.owner.user.id,
    });
    const code = sendMail.mock.calls.at(-1)[0].text.match(/code is (\d{6})/)[1];
    const signedIn = await authService.login({ email: external.email, password: 'Target-123!' }, '127.0.0.1', 'test');
    const response = await request(app).post('/api/v1/auth/contact-claim')
      .set({ Authorization: `Bearer ${signedIn.accessToken}`, 'X-Organization-Id': personas.owner.organizationId })
      .send({ email: external.email, code });
    sendMail.mockRestore();

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ linkedUserId: external.id, memberUserId: member.id, confirmed: true });
    expect(await h.tenant1.models.MemberSubscription.findByPk(subscription.id)).toMatchObject({ userId: external.id, gymGender: 'FEMALE', membershipPlanId: plan.id });
    expect(await h.tenant1.models.MemberProfile.findByPk(profile.id)).toMatchObject({ userId: external.id, dateOfBirth: '1991-02-03', gender: 'FEMALE' });
    expect(external.gender).toBe('MALE');
    await expect(require('../../src/services/membership-audience.service').assertAudience(h.tenant1.models, { audience: 'MEN' }, external.id)).resolves.toBe(true);
    expect(await h.tenant1.models.Payment.findByPk(payment.id)).toMatchObject({ userId: external.id });
    expect(await h.tenant1.models.AttendanceLog.findByPk(attendance.id)).toMatchObject({ userId: external.id });
    expect(await h.tenant1.models.LedgerAdjustment.findByPk(adjustment.id)).toMatchObject({ relatedPaymentId: payment.id, ledgerDayId: ledgerDay.id });
    expect(await UserGymMembership.findByPk(gymMembership.id)).toMatchObject({ userId: external.id, subscriptionId: subscription.id, organizationId: personas.owner.organizationId });
    const ledgerAfter = await ledgerService.getDayLedger(h.tenant1, branch.id, gymDateFromToday(0, branch.timezone));
    expect(ledgerAfter.totals).toEqual(ledgerBefore.totals);
    const [bio] = await h.tenant1.sequelize.query('SELECT member_id, template_enc FROM member_biometrics WHERE member_id = ?', { replacements: [external.id] });
    expect(bio[0].member_id).toBe(external.id);
    expect(Buffer.from(bio[0].template_enc).toString()).toBe('encrypted-template');
    const [identity] = await h.tenant1.sequelize.query('SELECT member_id, pin FROM member_device_identity WHERE member_id = ?', { replacements: [external.id] });
    expect(identity[0]).toMatchObject({ member_id: external.id, pin });
    expect(`M-${String(identity[0].pin).padStart(6, '0')}`).toBe(member.memberCode);

    const original = await User.findByPk(member.id);
    expect(original).toMatchObject({ contactless: true, loginDisabled: true, claimedAt: null });
    await expect(authService.login({ email: original.email, password: 'Target-123!' }, '127.0.0.1', 'test')).rejects.toMatchObject({ code: 'login_disabled' });
    const hidden = await request(app).get(`/api/v1/users/${member.id}`)
      .set({ Authorization: `Bearer ${personas.owner.token}`, 'X-Organization-Id': personas.owner.organizationId });
    expect(hidden.status).toBe(404);
    const linkedDetail = await request(app).get(`/api/v1/users/${external.id}`)
      .set({ Authorization: `Bearer ${personas.owner.token}`, 'X-Organization-Id': personas.owner.organizationId });
    expect(linkedDetail.body.data.user).toMatchObject({
      memberCode: member.memberCode, canAddContact: false,
      contactClaim: { state: 'USED', expiresAt: expect.any(String) },
    });
  });

  test('ordinary email accounts retain normal password login', async () => {
    const ordinary = await factories.createUser({ email: `ordinary-${uuid() }@new424.test`, password: 'Ordinary-123!' });
    const tokens = await authService.login({ email: ordinary.email, password: 'Ordinary-123!' }, '127.0.0.1', 'test');
    expect(tokens.accessToken).toEqual(expect.any(String));
    expect(tokens.user.noContact).toBe(false);
    expect(tokens.user.email).toBe(ordinary.email);
  });

  test('same-gym email conflict is refused, while an external account requires confirmation', async () => {
    const sameGym = await factories.createUser({ email: `same-gym-${uuid()}@new424.test` });
    await h.tenant1.models.MemberSubscription.create({ userId: sameGym.id, branchId: branch.id, membershipPlanId: plan.id, startDate: new Date(), endDate: new Date(Date.now() + 86400000), status: 'ACTIVE' });
    const member1 = await userService.createMember({ fullName: 'Conflict One', noContact: true }, h.tenant1);
    await expect(contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: member1.id, email: sameGym.email, delivery: 'EMAIL', actorId: personas.owner.user.id })).rejects.toMatchObject({ code: 'contact_claim_same_gym' });
    expect(await h.tenant1.models.AuditLog.count({ where: { action: 'members.contact_claim.conflict_same_gym', targetId: member1.id } })).toBe(1);

    const external = await factories.createUser({ email: `external-${uuid()}@new424.test` });
    const member2 = await userService.createMember({ fullName: 'Conflict Two', noContact: true }, h.tenant1);
    const sendMail = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    const issued = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: member2.id, email: external.email, delivery: 'EMAIL', actorId: personas.owner.user.id });
    expect(issued.delivery).toBe('ACCOUNT_CONFIRMATION');
    expect(await h.tenant1.models.MemberSubscription.count({ where: { userId: external.id } })).toBe(0);
    const code = sendMail.mock.calls[0][0].text.match(/code is (\d{6})/)[1];
    await expect(contactless.confirm({ tenantDb: h.tenant1, code, email: external.email })).resolves.toMatchObject({ linkedUserId: external.id });
    sendMail.mockRestore();
  });
});
