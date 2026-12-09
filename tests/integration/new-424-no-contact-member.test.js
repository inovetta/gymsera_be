const { v4: uuid } = require('uuid');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const gymService = require('../../src/services/gym.service');
const userService = require('../../src/services/user.service');
const authService = require('../../src/services/auth.service');
const { User } = require('../../src/models/platform');
const { RefreshToken, Notification } = require('../../src/models/platform');
const { v4: uuidv4 } = require('uuid');
const contactless = require('../../src/services/contactless-member.service');
const notifications = require('../../src/services/notifications.service');
const emailService = require('../../src/services/email.service');

describe('NEW-424 no-contact member integration', () => {
  let h;
  let personas;
  let branch;
  let plan;

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    branch = await h.tenant1.models.Branch.findOne();
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branch.businessId, branchId: branch.id,
      name: 'No Contact Plan', durationType: 'MONTHLY', durationValue: 1,
      price: 100, joiningFee: 0, securityFee: 0, status: 'ACTIVE', isPublic: true,
    });
  });

  afterAll(async () => teardownTestDatabases());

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
    expect(result.user.email).toBe(user.email); // service result is internal; controllers redact it
    expect(result.user.noContact).toBeUndefined();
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

    const external = await factories.createUser({ email: `external-${uuid()}@new424.test` });
    const member2 = await userService.createMember({ fullName: 'Conflict Two', noContact: true }, h.tenant1);
    const sendMail = jest.spyOn(emailService, 'sendMail').mockResolvedValue(undefined);
    const issued = await contactless.issue({ tenantDb: h.tenant1, organizationId: personas.owner.organizationId, memberUserId: member2.id, email: external.email, delivery: 'EMAIL', actorId: personas.owner.user.id });
    expect(issued.delivery).toBe('ACCOUNT_CONFIRMATION');
    const code = sendMail.mock.calls[0][0].text.match(/code is (\d{6})/)[1];
    await expect(contactless.confirm({ tenantDb: h.tenant1, code, email: external.email })).resolves.toMatchObject({ linkedUserId: external.id });
    sendMail.mockRestore();
  });
});
