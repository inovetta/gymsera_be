const request = require('supertest');
const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, factories,
} = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { teamMember } = require('../harness/two-branch-team');
const { signToken } = require('../../src/utils/jwt.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addPlanDuration } = require('../../src/utils/business-date.utils');
const { GymListing, User, UserGymMembership } = require('../../src/models/platform');

describe('NEW-426 real HTTP permission matrix', () => {
  let h; let app; let personas; let branchA; let branchB; let plan;
  let memberA; let memberToken; let subA; let paymentA; let custom; let approvalViewToken; let branchAdminToken;
  const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');

  const auth = (token, method, path) => request(app)[method](`/api/v1${path}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Organization-Id', personas.owner.organizationId);

  const makeMember = async (branchId, suffix) => {
    const user = await factories.createUser({ role: 'MEMBER', email: `gender-${suffix}-${uuid()}@gymseratest.com` });
    const sub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: user.id, branchId, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1),
      status: 'PENDING', sourceChannel: 'WALK_IN', newMemberRequest: true,
    });
    return { user, sub };
  };

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    const listing = await GymListing.findOne({ where: { organizationId: personas.owner.organizationId } });
    branchA = await h.tenant1.models.Branch.findOne({ where: { businessId: listing.id } });
    branchB = await factories.createBranch(h.tenant1, listing.id, { name: 'Gender Matrix Branch' });
    plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: listing.id, branchId: branchA.id, name: 'Gender Matrix Plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 0, securityFee: 0,
      status: 'ACTIVE', isPublic: true,
    });
    ({ user: memberA, sub: subA } = await makeMember(branchA.id, 'a'));
    await subA.update({ status: 'ACTIVE' });
    memberToken = signToken({
      sub: memberA.id, id: memberA.id, email: memberA.email, role: 'MEMBER',
      isVerified: true, organizationId: personas.owner.organizationId,
    });
    paymentA = await h.tenant1.models.Payment.create({
      id: uuid(), userId: memberA.id, branchId: branchA.id, referenceEntityId: subA.id,
      paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', businessDate: today(),
    });
    custom = {
      manage: (await teamMember({
        tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
        email: `gender-manage-${uuid()}@gymseratest.com`, roleKey: 'CLEANER',
        scopeType: 'BRANCH', branchIds: [branchA.id],
        allow: ['members.view', 'members.create', 'members.create.direct', 'payments.record', 'payments.verify', 'subscriptions.view', 'members.gender.manage'],
      })).token,
      view: (await teamMember({
        tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
        email: `gender-view-${uuid()}@gymseratest.com`, roleKey: 'CLEANER',
        scopeType: 'BRANCH', branchIds: [branchA.id],
        allow: ['members.view', 'members.create', 'payments.record', 'payments.verify', 'subscriptions.view', 'approvals.decide', 'members.gender.view'],
      })).token,
      neither: (await teamMember({
        tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
        email: `gender-neither-${uuid()}@gymseratest.com`, roleKey: 'CLEANER',
        scopeType: 'BRANCH', branchIds: [branchA.id],
        allow: ['members.view', 'members.create', 'members.create.direct', 'payments.record', 'payments.verify', 'subscriptions.view'],
      })).token,
    };
    const approvalView = await teamMember({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      email: `gender-approval-view-${uuid()}@gymseratest.com`, roleKey: 'MANAGER',
      scopeType: 'ORGANIZATION',
      // The approve route requires decide; the approval inbox and the command
      // execution fixture also need view/create. Deliberately omit both gender
      // permissions: this is the no-view approver control.
      allow: ['approvals.view', 'approvals.decide', 'members.create'],
    });
    await h.tenant1.models.AssignmentOverride.bulkCreate([
      { assignmentId: approvalView.assignment.id, permissionKey: 'members.gender.view', effect: 'DENY', createdBy: approvalView.user.id },
      { assignmentId: approvalView.assignment.id, permissionKey: 'members.gender.manage', effect: 'DENY', createdBy: approvalView.user.id },
    ]);
    approvalViewToken = approvalView.token;
    branchAdminToken = (await teamMember({
      tenantDb: h.tenant1, organizationId: personas.owner.organizationId,
      email: `gender-branch-admin-${uuid()}@gymseratest.com`, roleKey: 'BR_ADMIN',
      scopeType: 'BRANCH', branchIds: [branchA.id], allow: [],
    })).token;
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test.each([
    ['owner', () => personas.owner.token, true],
    ['orgAdmin', () => personas.orgAdmin.token, true],
    ['manager', () => personas.manager.token, true],
    ['frontDesk', () => personas.frontDesk.token, true],
  ])('%s can list and see the field when members.gender.view is present', async (_name, token, expected) => {
    const response = await auth(token(), 'get', `/host/branches/${branchA.id}/members`);
    expect(response.status).toBe(200);
    expect(response.body.data.users[0]).toHaveProperty('gymGender');
    expect(response.body.data.users[0]).toHaveProperty('canViewGender', expected);
    expect(response.body.data.users[0]).toHaveProperty('canEditGender');
  });

  test.each([
    ['custom manage-only', () => custom.manage],
    ['custom neither', () => custom.neither],
  ])('%s can use the base member surfaces but receives no gender field or count', async (_name, token) => {
    const list = await auth(token(), 'get', `/host/branches/${branchA.id}/members`);
    expect(list.status).toBe(200);
    expect(list.body.data.users[0]).not.toHaveProperty('gymGender');
    const summary = await auth(token(), 'get', `/host/branches/${branchA.id}/members/summary`);
    expect(summary.status).toBe(200);
    expect(JSON.stringify(summary.body)).not.toContain('byGender');
  });

  test('manage-only can edit, while view-only and neither are denied without mutation', async () => {
    const allowed = await auth(custom.manage, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`)
      .send({ gymGender: 'MALE' });
    expect(allowed.status).toBe(200);
    expect((await subA.reload()).gymGender).toBe('MALE');

    for (const token of [custom.view, custom.neither]) {
      const denied = await auth(token, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`)
        .send({ gymGender: 'FEMALE' });
      expect(denied.status).toBe(403);
      expect(denied.body.error.code).toBe('permission_denied');
      expect((await subA.reload()).gymGender).toBe('MALE');
    }
  });

  test('invalid edit is 422 before mutation and clear returns NULL', async () => {
    const invalid = await auth(personas.owner.token, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`)
      .send({ gymGender: 'UNKNOWN' });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.code).toBe('validation_error');
    expect(invalid.body.error.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'gymGender', code: 'invalid_gender' }),
    ]));
    expect((await subA.reload()).gymGender).toBe('MALE');
    const clear = await auth(personas.owner.token, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`)
      .send({ gymGender: null });
    expect(clear.status).toBe(200);
    expect((await subA.reload()).gymGender).toBeNull();
  });

  test('payment action with denied gymGender records neither money nor gender', async () => {
    const before = await paymentA.reload();
    const denied = await auth(custom.view, 'post', `/payments/${paymentA.id}/action`)
      .send({ action: 'collect', method: 'CASH', gymGender: 'FEMALE' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code || denied.body.code).toBe('permission_denied');
    expect((await paymentA.reload()).status).toBe(before.status);
    expect((await subA.reload()).gymGender).toBeNull();
  });

  test.each(['collect', 'recordCollection', 'collectAndVerify', 'verify', 'reject'])('payment %s response never carries gymGender', async (action) => {
    const callers = [personas.owner.token, custom.neither];
    for (const token of callers) {
      const fixture = await makeMember(branchA.id, `payment-${action.slice(0, 3)}`);
      const payment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: fixture.user.id, branchId: branchA.id, referenceEntityId: fixture.sub.id,
        paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 100, status: 'PENDING', businessDate: today(),
      });
      if (['verify', 'reject'].includes(action)) {
        await payment.update({ status: 'STAFF_COLLECTED', collectedAt: new Date(), collectedBy: personas.frontDesk.user.id });
      }
      const response = await auth(token, 'post', `/payments/${payment.id}/action`).send({ action, method: 'CASH' });
      expect([200, 409]).toContain(response.status);
      expect(JSON.stringify(response.body)).not.toContain('gymGender');
    }
  });

  test('manual create gates gymGender before creating a member', async () => {
    const allowedEmail = `manual-gender-${uuid()}@gymseratest.com`;
    const allowed = await auth(custom.manage, 'post', `/host/branches/${branchA.id}/members`)
      .send({ fullName: 'Manual Gender', email: allowedEmail, planId: plan.id, gymGender: 'FEMALE' });
    expect([200, 201, 202]).toContain(allowed.status);
    const allowedUser = await User.findOne({ where: { email: allowedEmail } });
    expect(allowedUser).toBeTruthy();
    const allowedSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: allowedUser.id }, order: [['createdAt', 'DESC']] });
    expect(allowedSub.gymGender).toBe('FEMALE');

    const deniedEmail = `manual-gender-denied-${uuid()}@gymseratest.com`;
    const denied = await auth(custom.view, 'post', `/host/branches/${branchA.id}/members`)
      .send({ fullName: 'Denied Manual Gender', email: deniedEmail, planId: plan.id, gymGender: 'MALE' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code || denied.body.code).toBe('permission_denied');
    const deniedUser = await User.findOne({ where: { email: deniedEmail } });
    expect(deniedUser).toBeNull();
    // The permission check runs before command execution, so there is no
    // member row on which a refused gymGender could be persisted.

    const hiddenEmail = `manual-gender-hidden-${uuid()}@gymseratest.com`;
    const hidden = await auth(custom.neither, 'post', `/host/branches/${branchA.id}/members`)
      .send({ fullName: 'Hidden Manual Gender', email: hiddenEmail, planId: plan.id });
    expect([200, 201, 202]).toContain(hidden.status);
    expect(JSON.stringify(hidden.body)).not.toContain('gymGender');
    const hiddenUser = await User.findOne({ where: { email: hiddenEmail } });
    const hiddenSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: hiddenUser.id }, order: [['createdAt', 'DESC']] });
    expect(hiddenSub.gymGender).toBeNull();
  });

  test('approval stores gymGender, approval rows expose only caller flags, and denied approval mutates nothing', async () => {
    const email = `approval-gender-${uuid()}@gymseratest.com`;
    const requested = await auth(personas.frontDesk.token, 'post', '/actions/members.create')
      .send({ branchId: branchA.id, payload: { branchId: branchA.id, fullName: 'Approval Gender', email, planId: plan.id, paymentMethod: 'CASH' } });
    expect(requested.status).toBe(202);
    const requestId = requested.body.data.requestId;
    const rows = await auth(personas.owner.token, 'get', '/approvals');
    expect(rows.status).toBe(200);
    const row = (rows.body.data || rows.body).find((item) => item.id === requestId || item.requestId === requestId);
    expect(row).toEqual(expect.objectContaining({ canViewGender: true, canEditGender: true }));
    const approved = await auth(personas.owner.token, 'post', `/approvals/${requestId}/approve`)
      .send({ gymGender: 'FEMALE' });
    expect(approved.status).toBe(200);
    const user = await User.findOne({ where: { email } });
    const subscription = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: user.id }, order: [['createdAt', 'DESC']] });
    expect(subscription.gymGender).toBe('FEMALE');

    const deniedEmail = `approval-gender-denied-${uuid()}@gymseratest.com`;
    const deniedRequest = await auth(personas.frontDesk.token, 'post', '/actions/members.create')
      .send({ branchId: branchA.id, payload: { branchId: branchA.id, fullName: 'Denied Approval Gender', email: deniedEmail, planId: plan.id, paymentMethod: 'CASH' } });
    expect(deniedRequest.status).toBe(202);
    const denied = await auth(approvalViewToken, 'post', `/approvals/${deniedRequest.body.data.requestId}/approve`)
      .send({ gymGender: 'MALE' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code || denied.body.code).toBe('permission_denied');
    expect(await User.findOne({ where: { email: deniedEmail } })).toBeNull();
  });

  test('members.create approve and reject work for the exact no-view approver grant set', async () => {
    const makeRequest = async (email) => {
      const response = await auth(personas.frontDesk.token, 'post', '/actions/members.create')
        .send({ branchId: branchA.id, payload: { branchId: branchA.id, fullName: 'No View Approver', email, planId: plan.id, paymentMethod: 'CASH' } });
      expect(response.status).toBe(202);
      return response.body.data.requestId;
    };

    const approvedRequestId = await makeRequest(`no-view-approve-${uuid()}@gymseratest.com`);
    const approved = await auth(approvalViewToken, 'post', `/approvals/${approvedRequestId}/approve`).send({});
    expect(approved.status).toBe(200);
    expect(JSON.stringify(approved.body)).not.toContain('gymGender');

    const rejectedEmail = `no-view-reject-${uuid()}@gymseratest.com`;
    const rejectedRequestId = await makeRequest(rejectedEmail);
    const rejected = await auth(approvalViewToken, 'post', `/approvals/${rejectedRequestId}/reject`)
      .send({ reason: 'No-view approval regression' });
    expect(rejected.status).toBe(200);
    expect(JSON.stringify(rejected.body)).not.toContain('gymGender');
    expect(await User.findOne({ where: { email: rejectedEmail } })).toBeNull();
  });

  test('subscription approval commands execute and reject through HTTP without leaking gymGender', async () => {
    await plan.update({ freezeLimitDays: 60 });
    const makeActiveSubscription = async (suffix) => {
      const created = await makeMember(branchA.id, `cmd-${suffix}-${uuid().replaceAll('-', '').slice(0, 8)}`);
      await created.sub.update({ status: 'ACTIVE', newMemberRequest: false, gymGender: 'FEMALE' });
      await UserGymMembership.create({
        userId: created.user.id, organizationId: personas.owner.organizationId, businessId: branchA.businessId,
        branchId: branchA.id, subscriptionId: created.sub.id, businessName: 'Gender Matrix', planName: plan.name,
        startDate: created.sub.startDate, endDate: created.sub.endDate, status: 'ACTIVE',
      });
      return created;
    };
    const planChangePlan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: branchA.businessId || branchA.businessId, branchId: branchA.id,
      name: 'Approval Command Change Plan', durationType: 'MONTHLY', durationValue: 1,
      price: 120, joiningFee: 0, securityFee: 0, status: 'ACTIVE', isPublic: true,
    });
    const cases = [
      {
        key: 'subscriptions.create',
        payload: async () => {
          const row = await makeActiveSubscription('renew');
          return { branchId: branchA.id, subscriptionId: row.sub.id, memberUserId: row.user.id };
        },
        approveWith: approvalViewToken,
      },
      {
        key: 'subscriptions.plan.change',
        payload: async () => {
          const row = await makeActiveSubscription('plan');
          return { branchId: branchA.id, subscriptionId: row.sub.id, memberUserId: row.user.id, newPlanId: planChangePlan.id, isUpgrade: false };
        },
        approveWith: personas.owner.token,
      },
      {
        key: 'subscriptions.pause',
        payload: async () => {
          const row = await makeActiveSubscription('pause');
          return { branchId: branchA.id, subscriptionId: row.sub.id, memberUserId: row.user.id, freezeFrom: today(), freezeTo: addPlanDuration(today(), 'MONTHLY', 1) };
        },
        approveWith: personas.owner.token,
      },
      {
        key: 'subscriptions.cancel',
        payload: async () => {
          const row = await makeActiveSubscription('cancel');
          return { branchId: branchA.id, subscriptionId: row.sub.id, memberUserId: row.user.id };
        },
        approveWith: personas.owner.token,
      },
    ];

    for (const item of cases) {
      const payload = await item.payload();
      const submitted = await auth(personas.frontDesk.token, 'post', `/actions/${item.key}`).send({ branchId: branchA.id, payload });
      expect(submitted.status).toBe(202);
      const approved = await auth(item.approveWith, 'post', `/approvals/${submitted.body.data.requestId}/approve`).send({});
      expect(approved.status).toBe(200);

      const rejectedPayload = await item.payload();
      const rejectedRequest = await auth(personas.frontDesk.token, 'post', `/actions/${item.key}`).send({ branchId: branchA.id, payload: rejectedPayload });
      expect(rejectedRequest.status).toBe(202);
      const rejected = await auth(approvalViewToken, 'post', `/approvals/${rejectedRequest.body.data.requestId}/reject`).send({ reason: 'Gender redaction control' });
      expect(rejected.status).toBe(200);
      expect(JSON.stringify(rejected.body)).not.toContain('gymGender');
    }
  });

  test('members.create approval preserves legacy notes, with and without gymGender, and rejects invalid gender before execution', async () => {
    const approve = async (email, body) => {
      const requested = await auth(personas.frontDesk.token, 'post', '/actions/members.create')
        .send({ branchId: branchA.id, payload: { branchId: branchA.id, fullName: 'Legacy Approval', email, planId: plan.id, paymentMethod: 'CASH' } });
      expect(requested.status).toBe(202);
      return auth(personas.owner.token, 'post', `/approvals/${requested.body.data.requestId}/approve`).send(body);
    };
    const withoutGender = await approve(`approval-no-gender-${uuid()}@gymseratest.com`, { notes: 'Legacy review note' });
    expect(withoutGender.status).toBe(200);
    expect(withoutGender.body).toEqual(expect.objectContaining({ success: true, data: expect.any(Object) }));
    const withGender = await approve(`approval-with-gender-${uuid()}@gymseratest.com`, { notes: 'Legacy review note', gymGender: 'MALE' });
    expect(withGender.status).toBe(200);
    expect(withGender.body).toEqual(expect.objectContaining({ success: true, data: expect.any(Object) }));

    const invalidEmail = `approval-invalid-gender-${uuid()}@gymseratest.com`;
    const requested = await auth(personas.frontDesk.token, 'post', '/actions/members.create')
      .send({ branchId: branchA.id, payload: { branchId: branchA.id, fullName: 'Invalid Approval', email: invalidEmail, planId: plan.id, paymentMethod: 'CASH' } });
    expect(requested.status).toBe(202);
    const invalid = await auth(personas.owner.token, 'post', `/approvals/${requested.body.data.requestId}/approve`)
      .send({ notes: 'Legacy review note', gymGender: 'UNKNOWN' });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.code).toBe('validation_error');
    expect(invalid.body.error.details).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'gymGender', code: 'invalid_gender' }),
    ]));
    expect(await User.findOne({ where: { email: invalidEmail } })).toBeNull();
  });

  test('staff list/detail, lookup and statements omit gymGender without view', async () => {
    await subA.update({ status: 'ACTIVE', gymGender: 'MALE' });
    for (const token of [custom.neither, custom.manage]) {
      const list = await auth(token, 'get', `/subscriptions/staff?branchId=${branchA.id}`);
      expect(list.status).toBe(200);
      expect(JSON.stringify(list.body)).not.toContain('gymGender');
      const detail = await auth(token, 'get', `/subscriptions/staff/${subA.id}`);
      expect(detail.status).toBe(200);
      expect(JSON.stringify(detail.body)).not.toContain('gymGender');
      const lookup = await auth(token, 'get', `/host/branches/${branchA.id}/members/lookup?email=${encodeURIComponent(memberA.email)}`);
      expect(lookup.status).toBe(200);
      expect(lookup.body.data.user).not.toHaveProperty('gymGender');
      const statement = await auth(token, 'get', `/users/${memberA.id}/account-statement`);
      expect([200, 403]).toContain(statement.status);
      if (statement.status === 200) expect(JSON.stringify(statement.body)).not.toContain('gymGender');
      const exported = await auth(token, 'get', `/users/${memberA.id}/account-statement/export`);
      expect(exported.status).toBe(200);
      expect(exported.headers['content-type']).toMatch(/^application\/pdf/);
      expect(exported.body.toString('utf8')).not.toContain('gymGender');
    }
    const viewed = await auth(personas.owner.token, 'get', `/subscriptions/staff/${subA.id}`);
    expect(viewed.status).toBe(200);
    expect(viewed.body.data.subscription).toHaveProperty('gymGender', 'MALE');
    const lookupViewed = await auth(personas.owner.token, 'get', `/host/branches/${branchA.id}/members/lookup?email=${encodeURIComponent(memberA.email)}`);
    expect(lookupViewed.body.data.user).toHaveProperty('gymGender', 'MALE');
  });

  test('managed flag is top-level and present without profiles across the requested staff read routes', async () => {
    const linked = await factories.createUser({ email: `linked-flag-${uuid()}@gymseratest.com`, gender: null });
    const linkedSub = await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: linked.id, branchId: branchA.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(),
      sourceChannel: 'WALK_IN', newMemberRequest: false,
    });
    // Account gender is empty while the tenant has an old value: the account still owns eligibility.
    await h.tenant1.models.MemberProfile.create({ userId: linked.id, gender: 'FEMALE' });
    const linkedDetail = await auth(personas.owner.token, 'get', `/users/${linked.id}`);
    expect(linkedDetail.status).toBe(200);
    expect(linkedDetail.body.data.user).toHaveProperty('genderManagedByAccount', true);
    expect(linkedDetail.body.data.user.profile).toHaveProperty('gender', 'FEMALE');
    expect(linkedDetail.body.data.user).not.toHaveProperty('claimedAt');
    expect(linkedDetail.body.data.user).not.toHaveProperty('deletedAt');

    const noProfileLinked = await factories.createUser({ email: `linked-no-profile-${uuid()}@gymseratest.com` });
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: noProfileLinked.id, branchId: branchA.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(),
      sourceChannel: 'WALK_IN', newMemberRequest: false,
    });
    const linkedWithoutProfile = await auth(personas.owner.token, 'get', `/users/${noProfileLinked.id}`);
    expect(linkedWithoutProfile.status).toBe(200);
    expect(linkedWithoutProfile.body.data.user.profile).toBeNull();
    expect(linkedWithoutProfile.body.data.user).toHaveProperty('genderManagedByAccount', true);

    const contactless = await factories.createUser({
      email: `contactless-flag-${uuid()}@gymseratest.com`, fullName: 'Contactless Flag Member',
      passwordHash: null, contactless: true, loginDisabled: true, claimedAt: null,
    });
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: contactless.id, branchId: branchA.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(),
      sourceChannel: 'WALK_IN', newMemberRequest: false,
    });
    const noProfileContactless = await auth(personas.owner.token, 'get', `/users/${contactless.id}`);
    expect(noProfileContactless.status).toBe(200);
    expect(noProfileContactless.body.data.user.profile).toBeNull();
    expect(noProfileContactless.body.data.user).toHaveProperty('genderManagedByAccount', false);

    const deleted = await factories.createUser({ email: `deleted-flag-${uuid()}@gymseratest.com` });
    await h.tenant1.models.MemberSubscription.create({
      id: uuid(), userId: deleted.id, branchId: branchA.id, membershipPlanId: plan.id,
      startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(),
      sourceChannel: 'WALK_IN', newMemberRequest: false,
    });
    await deleted.update({ status: 'DELETED', deletedAt: new Date(), gender: null });
    const deletedDetail = await auth(personas.owner.token, 'get', `/users/${deleted.id}`);
    expect(deletedDetail.status).toBe(200);
    expect(deletedDetail.body.data.user).toHaveProperty('genderManagedByAccount', false);

    const list = await auth(personas.owner.token, 'get', `/host/branches/${branchA.id}/members`);
    expect(list.status).toBe(200);
    const linkedListRow = list.body.data.users.find((row) => row.id === noProfileLinked.id);
    const contactlessListRow = list.body.data.users.find((row) => row.id === contactless.id);
    expect(linkedListRow).toHaveProperty('genderManagedByAccount', true);
    expect(contactlessListRow).toHaveProperty('genderManagedByAccount', false);
    expect(linkedListRow).not.toHaveProperty('claimedAt');
    expect(linkedListRow).not.toHaveProperty('deletedAt');
    expect(contactlessListRow).not.toHaveProperty('claimedAt');
    expect(contactlessListRow).not.toHaveProperty('deletedAt');

    const lookup = await auth(personas.owner.token, 'get', `/host/branches/${branchA.id}/members/lookup?email=${encodeURIComponent(contactless.email)}`);
    expect(lookup.status).toBe(200);
    expect(lookup.body.data.user).toHaveProperty('genderManagedByAccount', false);
    expect(lookup.body.data.user).not.toHaveProperty('claimedAt');
    expect(lookup.body.data.user).not.toHaveProperty('deletedAt');

    const search = await auth(personas.owner.token, 'get', `/organizations/me/members/search?email=${encodeURIComponent(linked.email)}`);
    expect(search.status).toBe(200);
    expect(search.body.data.user).toHaveProperty('genderManagedByAccount', true);
    expect(search.body.data.user).not.toHaveProperty('claimedAt');
    expect(search.body.data.user).not.toHaveProperty('deletedAt');

    const orgList = await auth(personas.owner.token, 'get', `/organizations/me/members?branchId=${branchA.id}&limit=100`);
    expect(orgList.status).toBe(200);
    const linkedOrgRow = orgList.body.data.members.find((row) => row.id === noProfileLinked.id);
    const contactlessOrgRow = orgList.body.data.members.find((row) => row.id === contactless.id);
    expect(linkedOrgRow).toHaveProperty('genderManagedByAccount', true);
    expect(contactlessOrgRow).toHaveProperty('genderManagedByAccount', false);
    expect(linkedOrgRow).not.toHaveProperty('claimedAt');
    expect(linkedOrgRow).not.toHaveProperty('deletedAt');
    expect(contactlessOrgRow).not.toHaveProperty('claimedAt');
    expect(contactlessOrgRow).not.toHaveProperty('deletedAt');

    const updated = await auth(personas.owner.token, 'put', `/users/${contactless.id}`).send({ fullName: 'Contactless Flag Member Updated' });
    expect(updated.status).toBe(200);
    expect(updated.body.data.user).toHaveProperty('genderManagedByAccount', false);
    expect(updated.body.data.user).not.toHaveProperty('claimedAt');
    expect(updated.body.data.user).not.toHaveProperty('deletedAt');
    expect(updated.body.data.user.profile).toBeNull();
    expect(updated.body.data.user.fullName).toBe('Contactless Flag Member Updated');

    await contactless.update({ contactless: false, loginDisabled: false, claimedAt: new Date() });
    const claimed = await auth(personas.owner.token, 'get', `/users/${contactless.id}`);
    expect(claimed.status).toBe(200);
    expect(claimed.body.data.user).toHaveProperty('genderManagedByAccount', true);

    await linkedSub.reload();
  });

  test('managed flag adds no per-row SQL on branch member lists (5 vs 50 members)', async () => {
    const TenantDbManager = require('../../src/database/TenantDbManager');
    const tenantConnection = await TenantDbManager.getConnection(personas.owner.organizationId, h.tenant1.encryptedConnStr);
    const prefix = `managed-query-${uuid()}`;
    let nextNumber = 0;
    const seedMembers = async (count) => {
      const users = Array.from({ length: count }, () => {
        nextNumber += 1;
        return {
          id: uuid(), email: `managed-query-${nextNumber}-${uuid()}@gymseratest.com`, fullName: `${prefix} ${nextNumber}`,
          phone: null, passwordHash: null, role: 'MEMBER', status: 'ACTIVE', isVerified: true,
          contactless: false, loginDisabled: false,
        };
      });
      await User.bulkCreate(users);
      await h.tenant1.models.MemberSubscription.bulkCreate(users.map((user) => ({
        id: uuid(), userId: user.id, branchId: branchA.id, membershipPlanId: plan.id,
        startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(),
        sourceChannel: 'WALK_IN', newMemberRequest: false,
      })));
    };
    const countQueries = async () => {
      const counts = { platform: 0, tenant: 0 };
      const priorPlatformLogging = User.sequelize.options.logging;
      const priorTenantLogging = tenantConnection.sequelize.options.logging;
      User.sequelize.options.logging = () => { counts.platform += 1; };
      tenantConnection.sequelize.options.logging = () => { counts.tenant += 1; };
      try {
        const response = await auth(personas.owner.token, 'get', `/host/branches/${branchA.id}/members?q=${encodeURIComponent(prefix)}&limit=100`);
        expect(response.status).toBe(200);
        return { ...counts, total: counts.platform + counts.tenant };
      } finally {
        User.sequelize.options.logging = priorPlatformLogging;
        tenantConnection.sequelize.options.logging = priorTenantLogging;
      }
    };

    await seedMembers(5);
    const five = await countQueries();
    await seedMembers(45);
    const fifty = await countQueries();
    console.log(`genderManagedByAccount SQL query counts, 5 vs 50 members: ${JSON.stringify({ five, fifty })}`);
    expect(five.total).toBeGreaterThan(0);
    expect(fifty).toEqual(five);
  });

  test('organization enroll and allowed activation accept gymGender', async () => {
    const email = `org-enroll-gender-${uuid()}@gymseratest.com`;
    const enrolled = await auth(personas.owner.token, 'post', '/organizations/me/members/enroll')
      .send({ branchId: branchA.id, fullName: 'Org Enroll Gender', email, planId: plan.id, gymGender: 'FEMALE' });
    expect([200, 201, 202]).toContain(enrolled.status);
    const user = await User.findOne({ where: { email } });
    expect(user).toBeTruthy();
    const enrolledSub = await h.tenant1.models.MemberSubscription.findOne({ where: { userId: user.id }, order: [['createdAt', 'DESC']] });
    expect(enrolledSub.gymGender).toBe('FEMALE');

    const activation = await makeMember(branchA.id, 'allowed-activation');
    const activated = await auth(personas.owner.token, 'post', `/subscriptions/staff/${activation.sub.id}/activate`)
      .send({ gymGender: 'MALE' });
    expect(activated.status).toBe(200);
    expect((await activation.sub.reload()).gymGender).toBe('MALE');
  });

  test('activation with denied gymGender changes neither subscription nor gender', async () => {
    await subA.update({ gymGender: null });
    const before = (await subA.reload()).toJSON();
    const denied = await auth(custom.view, 'post', `/subscriptions/staff/${subA.id}/activate`)
      .send({ gymGender: 'MALE' });
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code || denied.body.code).toBe('permission_denied');
    expect((await subA.reload()).toJSON()).toEqual(expect.objectContaining({ status: before.status, gymGender: null }));
  });

  test('activation without gender permission never echoes stored gymGender', async () => {
    await subA.update({ status: 'PENDING', gymGender: 'FEMALE' });
    const response = await auth(custom.neither, 'post', `/subscriptions/staff/${subA.id}/activate`).send({});
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain('gymGender');
    expect((await subA.reload()).gymGender).toBe('FEMALE');
  });

  test('filter and counts use the same registered-member population across branches', async () => {
    const other = await makeMember(branchB.id, 'b');
    await other.sub.update({ status: 'ACTIVE', gymGender: 'FEMALE' });
    await subA.update({ status: 'ACTIVE', gymGender: 'MALE' });
    const list = await auth(personas.owner.token, 'get', `/organizations/me/members?gymGender=male&branchId=${branchA.id}`);
    expect(list.status).toBe(200);
    expect(list.body.data.members.every((row) => row.gymGender === 'MALE')).toBe(true);
    const summary = await auth(personas.owner.token, 'get', '/organizations/me/members/summary');
    expect(summary.status).toBe(200);
    const counts = summary.body.data.byGender;
    expect(counts.total).toBe(counts.male + counts.female + counts.notSet);
  });

  test('profile gender and gym gender remain isolated', async () => {
    await subA.update({ gymGender: 'MALE' });
    await h.tenant1.models.MemberProfile.upsert({ userId: memberA.id, gender: 'MALE' });
    const profile = await auth(memberToken, 'patch', '/me/profile').send({ gender: 'FEMALE' });
    expect([200, 204]).toContain(profile.status);
    expect((await subA.reload()).gymGender).toBe('MALE');
    const edit = await auth(personas.owner.token, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`)
      .send({ gymGender: 'FEMALE' });
    expect(edit.status).toBe(200);
    const profileRecord = await h.tenant1.models.MemberProfile.findOne({ where: { userId: memberA.id } });
    expect(profileRecord.gender).toBe('MALE');
  });

  test('old-client calls without gymGender remain accepted', async () => {
    const response = await auth(personas.owner.token, 'get', `/host/branches/${branchA.id}/members`);
    expect(response.status).toBe(200);
    const create = await auth(personas.owner.token, 'post', `/host/branches/${branchA.id}/members`)
      .send({ fullName: `Old Client ${uuid()}`, email: `old-${uuid()}@gymseratest.com`, planId: plan.id });
    expect([200, 201, 202]).toContain(create.status);
  });

  test('Branch Admin gender access is allowed only on the assigned branch', async () => {
    const ownList = await auth(branchAdminToken, 'get', `/host/branches/${branchA.id}/members?gymGender=unset`);
    expect(ownList.status).toBe(200);
    expect(ownList.body.data.users).toEqual(expect.any(Array));
    expect(ownList.body.data.users[0]).toEqual(expect.objectContaining({ canViewGender: true, canEditGender: true }));

    const ownSummary = await auth(branchAdminToken, 'get', `/host/branches/${branchA.id}/members/summary`);
    expect(ownSummary.status).toBe(200);
    expect(ownSummary.body.data.byGender).toBeDefined();
    const ownLookup = await auth(branchAdminToken, 'get', `/host/branches/${branchA.id}/members/lookup?email=${encodeURIComponent(memberA.email)}`);
    expect(ownLookup.status).toBe(200);
    expect(ownLookup.body.data.user).toHaveProperty('gymGender');
    const ownEdit = await auth(branchAdminToken, 'patch', `/host/branches/${branchA.id}/members/${memberA.id}/gender`).send({ gymGender: 'FEMALE' });
    expect(ownEdit.status).toBe(200);

    for (const [method, path] of [
      ['get', `/host/branches/${branchB.id}/members`],
      ['get', `/host/branches/${branchB.id}/members/summary`],
      ['get', `/host/branches/${branchB.id}/members/lookup?email=${encodeURIComponent(memberA.email)}`],
      ['patch', `/host/branches/${branchB.id}/members/${memberA.id}/gender`],
    ]) {
      const response = method === 'patch'
        ? await auth(branchAdminToken, method, path).send({ gymGender: 'MALE' })
        : await auth(branchAdminToken, method, path);
      expect([403, 404]).toContain(response.status);
    }
    expect((await subA.reload()).gymGender).toBe('FEMALE');
  });
});
