const request = require('supertest');
const { setupTestDatabases, teardownTestDatabases, setupPersonas, factories } = require('../harness');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');

let h; let app; let team; let plan; let frontDesk; let manager; let owner;
const auth = (method, path, token) => request(app)[method](path)
  .set('Authorization', `Bearer ${token}`)
  .set('X-Organization-Id', team.organizationId);

beforeAll(async () => {
  h = await setupTestDatabases();
  const personas = await setupPersonas(h);
  owner = personas.owner.user;
  team = await buildTwoBranchTeam(h, personas);
  frontDesk = await teamMember({ tenantDb: h.tenant1, organizationId: team.organizationId,
    email: 'waiver-fd@frontdesk.test', roleKey: 'DESK', scopeType: 'BRANCH', branchIds: [team.branchA.id],
    allow: ['payments.record'] });
  await h.tenant1.models.AssignmentOverride.create({ assignmentId: frontDesk.assignment.id, permissionKey: 'subscriptions.view', effect: 'DENY', createdBy: frontDesk.user.id });
  manager = await teamMember({ tenantDb: h.tenant1, organizationId: team.organizationId,
    email: 'waiver-manager@frontdesk.test', roleKey: 'MANAGER', scopeType: 'BRANCH', branchIds: [team.branchA.id] });
  plan = await h.tenant1.models.MembershipPlan.create({ businessId: team.branchA.businessId, branchId: team.branchA.id,
    name: 'Collection request test', price: 2500, joiningFee: 1500, durationType: 'MONTHLY', durationValue: 1, status: 'ACTIVE' });
  app = await startTestServer();
});
afterAll(async () => { await stopTestServer(); await teardownTestDatabases(); });

const makeNewMemberRequest = async () => {
  const member = await factories.createUser({ role: 'MEMBER', email: `request-${Date.now()}-${Math.random()}@example.test` });
  const today = computeBusinessDate(new Date(), 'Asia/Karachi');
  const subscription = await h.tenant1.models.MemberSubscription.create({ userId: member.id, branchId: team.branchA.id,
    membershipPlanId: plan.id, startDate: today, endDate: addPlanDuration(today, 'MONTHLY', 1), status: 'PENDING',
    sourceChannel: 'WALK_IN', newMemberRequest: true });
  const payment = await h.tenant1.models.Payment.create({ userId: member.id, branchId: team.branchA.id,
    referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 4000, status: 'PENDING',
    businessDate: today, periodStartDate: today, periodEndDate: addPlanDuration(today, 'MONTHLY', 1) });
  const invoice = await h.tenant1.models.Invoice.create({ userId: member.id, invoiceNo: `FD-WAIVER-${Date.now()}-${Math.random()}`,
    invoiceType: 'MEMBERSHIP', referenceEntityId: subscription.id, branchId: team.branchA.id, subtotal: 4000,
    discountAmount: 0, taxAmount: 0, totalAmount: 4000, status: 'ISSUED' });
  await h.tenant1.models.InvoiceLine.bulkCreate([
    { invoiceId: invoice.id, type: 'MEMBERSHIP', description: 'Monthly membership', quantity: 1, unitAmount: 2500, amount: 2500, currency: 'PKR' },
    { invoiceId: invoice.id, type: 'JOINING_FEE', description: 'Joining fee', quantity: 1, unitAmount: 1500, amount: 1500, currency: 'PKR' },
  ]);
  return { member, subscription, payment, invoice };
};

describe('Front Desk collection access on a new-member request', () => {
  test('record permission gets a coded 403 for subscription detail and preview; Owner and Branch Manager can preview the same request', async () => {
    const [migration] = await h.tenant1.sequelize.query('SELECT version FROM schema_migrations WHERE version = 45');
    expect(migration).toHaveLength(1);
    const row = await makeNewMemberRequest();
    const fdDetail = await auth('get', `/api/v1/subscriptions/staff/${row.subscription.id}`, frontDesk.token);
    expect(fdDetail.status).toBe(403);
    expect(fdDetail.body.error).toMatchObject({ code: 'permission_denied', message: expect.any(String) });
    expect(fdDetail.body.error.message).not.toMatch(/not found/i);
    expect(fdDetail.body.error).not.toHaveProperty('details');
    for (const privateValue of [row.member.id, row.member.email, row.member.phone, row.payment.id, row.invoice.id]) {
      expect(JSON.stringify(fdDetail.body)).not.toContain(privateValue);
    }
    const fdVerify = await auth('post', `/api/v1/payments/${row.payment.id}/action`, frontDesk.token).send({ action: 'verify' });
    expect(fdVerify.status).toBe(403);
    expect(fdVerify.body.error.code).toBe('permission_denied');
    const fdQueue = await auth('get', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token);
    expect(fdQueue.status).toBe(403);
    expect(fdQueue.body.error.code).toBe('permission_denied');

    const fdPreview = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(fdPreview.status).toBe(200);
    expect(fdPreview.body.data.total).toBe(4000);
    expect(fdPreview.body.data.allowedActions.requestJoiningFeeWaiver).toEqual({ allowed: true, reasonCode: null });
    expect(fdPreview.body.data.allowedActions.waiveJoiningFee).toEqual({ allowed: false, reasonCode: 'permission_denied' });
    for (const privateValue of [row.member.id, row.member.email, row.member.phone, row.payment.id, row.invoice.id]) {
      expect(JSON.stringify(fdPreview.body)).not.toContain(privateValue);
    }
    const fdDirectWaive = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, frontDesk.token)
      .send({ waiveJoiningFee: true, reason: 'Front desk cannot directly waive.' });
    expect(fdDirectWaive.status).toBe(403);
    expect(fdDirectWaive.body.error.code).toBe('permission_denied');

    const ownerPreview = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, team.ownerToken).send({});
    expect(ownerPreview.status).toBe(200);
    expect(ownerPreview.body.data.total).toBe(4000);
    expect(ownerPreview.body.data.allowedActions.waiveJoiningFee.allowed).toBe(true);
    expect(ownerPreview.body.data.allowedActions.requestJoiningFeeWaiver.reasonCode).toBe('direct_waiver_available');
    const managerPreview = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, manager.token).send({});
    expect(managerPreview.status).toBe(200);
    expect(managerPreview.body.data.total).toBe(4000);

    const shortReason = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: '  too short  ' });
    expect(shortReason.status).toBe(422);
    expect(shortReason.body.error.code).toBe('joining_fee_waiver_reason_required');
    const onlineTarget = await makeNewMemberRequest();
    await onlineTarget.payment.update({ method: 'ONLINE', gatewayTransactionId: 'fake-gateway-transaction' });
    const onlineRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: onlineTarget.payment.id, reason: 'Offline only request reason.' });
    expect(onlineRequest.status).toBe(422);
    expect(onlineRequest.body.error.code).toBe('joining_fee_waiver_not_allowed_online');
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'Member has a documented hardship.' });
    expect(created.status).toBe(201);
    expect(created.body.data.request).toMatchObject({ status: 'PENDING', requestedBy: frontDesk.user.id, joiningFeeAmount: 1500 });
    const notice = await require('../../src/models/platform').Notification.findOne({ where: { userId: owner.id, type: 'approval_request' }, order: [['createdAt', 'DESC']] });
    expect(notice?.metadataJson).toMatchObject({ deepLinkTarget: { type: 'PAYMENT', id: row.payment.id }, deepLink: { branchId: team.branchA.id } });
    expect(String((await row.payment.reload()).amount)).toBe('4000.00');
    const duplicate = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'Another reason, but still open.' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('waiver_request_already_open');
    const pending = await auth('get', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', team.ownerToken);
    expect(pending.status).toBe(200);
    const pendingRow = pending.body.data.requests.find((requestRow) => requestRow.id === created.body.data.request.id);
    expect(pendingRow).toMatchObject({ memberName: row.member.fullName, planName: plan.name, branchName: team.branchA.branchName, currency: 'PKR' });
    const pendingPreview = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(pendingPreview.body.data.waiverRequest).toMatchObject({ status: 'PENDING', decidedAt: null, cancelReason: null });
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE', decisionNote: 'Reviewed at the desk.' });
    expect(approved.status).toBe(200);
    const duplicateAfterApproval = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'Still one request per waiting payment.' });
    expect(duplicateAfterApproval.status).toBe(409);
    expect(duplicateAfterApproval.body.error.code).toBe('waiver_already_approved');
    const automaticPreview = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(automaticPreview.status).toBe(200);
    expect(automaticPreview.body.data.total).toBe(2500);
    expect(automaticPreview.body.data.waiverRequest).toMatchObject({
      status: 'APPROVED', requester: { id: frontDesk.user.id }, approvedBy: { id: expect.any(String) }, reason: 'Member has a documented hardship.',
    });
    expect(String((await row.payment.reload()).amount)).toBe('4000.00');

    const recorded = await auth('post', `/api/v1/payments/${row.payment.id}/action`, frontDesk.token).send({ action: 'collect', method: 'CASH' });
    expect(recorded.status).toBe(200);
    expect(recorded.body.data.payment.status).toBe('STAFF_COLLECTED');
    expect(recorded.body.data.payment.targetType).toBe('PAYMENT');
    expect(recorded.body.data.payment.allowedActions).toHaveProperty('requestJoiningFeeWaiver');
    expect(recorded.body.data.joiningFeeWaiver).toMatchObject({ requester: { id: frontDesk.user.id }, reason: 'Member has a documented hardship.' });
    const verified = await auth('post', `/api/v1/payments/${row.payment.id}/action`, team.ownerToken).send({ action: 'verify' });
    expect(verified.status).toBe(200);
    expect(verified.body.data.joiningFeeWaiver).toMatchObject({
      requester: { id: frontDesk.user.id }, approvedBy: { id: expect.any(String) }, reason: 'Member has a documented hardship.',
    });
  });

  test.each([
    ['joining-fee quote', async (row) => {
      await plan.update({ joiningFee: 1700 });
      await row.payment.update({ amount: 4200 });
      await row.invoice.update({ totalAmount: 4200 });
      await h.tenant1.models.InvoiceLine.update({ amount: 1700, unitAmount: 1700 }, {
        where: { invoiceId: row.invoice.id, type: 'JOINING_FEE' },
      });
    }, 'QUOTE_CHANGED_AT_COLLECTION'],
    ['payment method', async (row) => row.payment.update({ method: 'BANK_TRANSFER' }), 'PAYMENT_METHOD_CHANGED'],
    ['subscription start date', async (row) => row.subscription.update({ startDate: '2027-01-05' }), 'START_DATE_CHANGED'],
  ])('refuses an approved waiver when the %s changes after request validation', async (_label, mutate, cancelReason) => {
    const row = await makeNewMemberRequest();
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'The approved quote must remain exact.' });
    expect(created.status).toBe(201);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);

    const requests = require('../../src/services/joining-fee-waiver-request.service');
    const validate = requests.effectiveForPayment;
    requests.effectiveForPayment = async (...args) => {
      const result = await validate(...args);
      await mutate(row);
      return result;
    };
    let collected;
    try {
      collected = await auth('post', `/api/v1/payments/${row.payment.id}/action`, frontDesk.token)
        .send({ action: 'collect', method: 'CASH' });
    } finally {
      requests.effectiveForPayment = validate;
    }

    expect(collected.status).toBe(409);
    expect(collected.body.error).toMatchObject({ code: 'waiver_request_quote_changed_at_collection' });
    await row.payment.reload();
    expect(row.payment.status).toBe('PENDING');
    expect(Number(row.payment.amount)).toBe(cancelReason === 'QUOTE_CHANGED_AT_COLLECTION' ? 4200 : 4000);
    const stored = await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(created.body.data.request.id);
    expect(stored).toMatchObject({ status: 'CANCELLED', cancelReason });
    expect(await h.tenant1.models.AuditLog.count({ where: { action: 'payments.waive_joining_fee', targetId: row.payment.id } })).toBe(0);
    if (cancelReason === 'QUOTE_CHANGED_AT_COLLECTION') await plan.update({ joiningFee: 1500 });
  });


  test('declined request leaves normal price and an approved request is cancelled when collection method changes', async () => {
    const declinedTarget = await makeNewMemberRequest();
    const declinedRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: declinedTarget.payment.id, reason: 'Please review this family hardship.' });
    expect(declinedRequest.status).toBe(201);
    const denied = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${declinedRequest.body.data.request.id}/decision`, frontDesk.token)
      .send({ decision: 'DECLINE' });
    expect(denied.status).toBe(403);
    const declined = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${declinedRequest.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'DECLINE', decisionNote: 'The reason did not meet policy.' });
    expect(declined.status).toBe(200);
    const normal = await auth('post', `/api/v1/subscriptions/staff/${declinedTarget.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(normal.status).toBe(200);
    expect(normal.body.data.total).toBe(4000);
    expect(normal.body.data.waiverRequest).toMatchObject({ status: 'DECLINED', decisionNote: 'The reason did not meet policy.' });
    expect(String((await declinedTarget.payment.reload()).amount)).toBe('4000.00');

    const changedTarget = await makeNewMemberRequest();
    const requestRow = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: changedTarget.payment.id, reason: 'Please approve a fee waiver.' });
    expect(requestRow.status).toBe(201);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${requestRow.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);
    const recorded = await auth('post', `/api/v1/payments/${changedTarget.payment.id}/action`, frontDesk.token)
      .send({ action: 'collect', method: 'BANK_TRANSFER' });
    expect(recorded.status).toBe(200);
    expect(String(recorded.body.data.payment.amount)).toBe('4000.00');
    expect((await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(requestRow.body.data.request.id)).status).toBe('CANCELLED');
    const cancelledPreview = await auth('post', `/api/v1/subscriptions/staff/${changedTarget.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(cancelledPreview.body.data.waiverRequest).toMatchObject({ status: 'CANCELLED', cancelReason: 'PAYMENT_METHOD_CHANGED' });
    expect(await h.tenant1.models.AuditLog.count({ where: { action: 'payments.waive_joining_fee', targetId: changedTarget.payment.id } })).toBe(0);

    const staleStartTarget = await makeNewMemberRequest();
    const staleStartRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: staleStartTarget.payment.id, reason: 'Start date changed after request.' });
    expect(staleStartRequest.status).toBe(201);
    const staleStartApproved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${staleStartRequest.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(staleStartApproved.status).toBe(200);
    await staleStartTarget.subscription.update({ startDate: '2027-01-05' });
    const staleStartPreview = await auth('post', `/api/v1/subscriptions/staff/${staleStartTarget.subscription.id}/collection-preview`, frontDesk.token).send({});
    expect(staleStartPreview.status).toBe(200);
    expect(staleStartPreview.body.data.total).toBe(4000);
    expect((await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(staleStartRequest.body.data.request.id)).status).toBe('CANCELLED');
  });

  test('waiver holders use direct waiver and no requester can approve or decline their own request', async () => {
    const directTarget = await makeNewMemberRequest();
    const selfRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', team.ownerToken)
      .send({ targetType: 'PAYMENT', targetId: directTarget.payment.id, reason: 'Owner can apply a direct waiver.' });
    expect(selfRequest.status).toBe(409);
    expect(selfRequest.body.error).toMatchObject({ code: 'waiver_direct_action_required', message: expect.stringMatching(/use the direct.*waiver/i) });

    const approvalTarget = await makeNewMemberRequest();
    const approvalRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: approvalTarget.payment.id, reason: 'Please review this request.' });
    expect(approvalRequest.status).toBe(201);
    const fdApprove = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${approvalRequest.body.data.request.id}/decision`, frontDesk.token)
      .send({ decision: 'APPROVE' });
    expect(fdApprove.status).toBe(403);
    expect(fdApprove.body.error.code).toBe('permission_denied');
    await approvalTarget.payment.reload();
    await h.tenant1.models.JoiningFeeWaiverRequest.update({ requestedBy: owner.id }, { where: { id: approvalRequest.body.data.request.id } });
    const selfApprove = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${approvalRequest.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(selfApprove.status).toBe(409);
    expect(selfApprove.body.error).toMatchObject({ code: 'waiver_self_decision_forbidden', message: expect.stringMatching(/cannot approve or decline your own/i) });

    const declineTarget = await makeNewMemberRequest();
    const declineRequest = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: declineTarget.payment.id, reason: 'Please review a second request.' });
    expect(declineRequest.status).toBe(201);
    await h.tenant1.models.JoiningFeeWaiverRequest.update({ requestedBy: owner.id }, { where: { id: declineRequest.body.data.request.id } });
    const selfDecline = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${declineRequest.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'DECLINE' });
    expect(selfDecline.status).toBe(409);
    expect(selfDecline.body.error.code).toBe('waiver_self_decision_forbidden');
  });

  test('decision handler refuses an approver whose ID matches requestedBy', async () => {
    const target = await makeNewMemberRequest();
    const requestRow = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: target.payment.id, reason: 'Decision must come from another user.' });
    expect(requestRow.status).toBe(201);
    await h.tenant1.models.JoiningFeeWaiverRequest.update({ requestedBy: owner.id }, { where: { id: requestRow.body.data.request.id } });
    const decision = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${requestRow.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(decision.status).toBe(409);
    expect(decision.body.error.code).toBe('waiver_self_decision_forbidden');
  });

  test('branch member summary uses the same gender scope as the member list', async () => {
    const models = h.tenant1.models;
    await models.RoleAssignmentBranch.update({ genderScope: 'MALE_ONLY' }, { where: { assignmentId: manager.assignment.id, branchId: team.branchA.id } });
    expect((await require('../../src/services/access.service').resolve(h.tenant1, team.organizationId, manager.user.id, team.branchA.id)).genderScope).toBe('MALE_ONLY');
    const today = computeBusinessDate(new Date(), 'Asia/Karachi');
    for (const [gender, suffix] of [['MALE', 'm'], ['FEMALE', 'f']]) {
      const user = await factories.createUser({ role: 'MEMBER', email: `scope-${suffix}-${Date.now()}@example.test` });
      await models.MemberSubscription.create({ userId: user.id, branchId: team.branchA.id, membershipPlanId: plan.id,
        startDate: today, endDate: addPlanDuration(today, 'MONTHLY', 1), status: 'ACTIVE', activatedAt: new Date(), gymGender: gender });
    }
    const summary = await auth('get', `/api/v1/host/branches/${team.branchA.id}/members/summary`, manager.token);
    const listed = await auth('get', `/api/v1/host/branches/${team.branchA.id}/members?page=1&limit=100`, manager.token);
    expect(summary.status).toBe(200);
    expect(listed.status).toBe(200);
    expect(summary.body.data.byGender.total).toBe(listed.body.data.pagination.total);
    expect(summary.body.data.byGender.male).toBe(1);
    expect(listed.body.data.users.every((row) => row.gymGender === 'MALE' || row.gymGender == null)).toBe(true);
    await models.RoleAssignmentBranch.update({ genderScope: 'BOTH' }, { where: { assignmentId: manager.assignment.id, branchId: team.branchA.id } });
  });

  test('account creation and single-member desk enrollment link matching email or phone and allow a no-contact member', async () => {
    const existing = await factories.createUser({ role: 'MEMBER', email: `existing-${Date.now()}@example.test`, phone: `555${Date.now().toString().slice(-7)}` });
    const before = await require('../../src/models/platform').User.count();
    const accountLink = await require('../../src/services/user.service').createMember({
      fullName: existing.fullName, email: existing.email, phone: existing.phone,
    }, h.tenant1);
    expect(accountLink.id).toBe(existing.id);
    expect(accountLink.linkedExisting).toBe(true);
    const enrolled = await require('../../src/services/gym.service').enrollMember(h.tenant1, team.organizationId, {
      fullName: existing.fullName, phone: existing.phone, planId: plan.id, branchId: team.branchA.id, paymentMethod: 'CASH',
    }, { role: 'GYM_HOST' });
    expect(enrolled.user.id).toBe(existing.id);
    expect(await require('../../src/models/platform').User.count()).toBe(before);

    const contactless = await require('../../src/services/user.service').createMember({ fullName: 'Contactless test member', noContact: true }, h.tenant1);
    expect(contactless.noContact).toBe(true);
    expect(contactless.email).toBeNull();
    expect(await require('../../src/models/platform').User.count()).toBe(before + 1);
    const enrolledContactless = await require('../../src/services/gym.service').enrollMember(h.tenant1, team.organizationId, {
      fullName: 'Contactless desk enrollee', noContact: true, planId: plan.id, branchId: team.branchA.id, paymentMethod: 'CASH',
    }, { role: 'GYM_HOST' });
    expect(enrolledContactless.user.contactless).toBe(true);
    expect(enrolledContactless.user.email).toBeNull();
    await expect(require('../../src/services/user.service').createMember({ fullName: 'Invalid desk member', noContact: true, phone: '5551000000' }, h.tenant1))
      .rejects.toMatchObject({ statusCode: 422, code: 'contactless_identity_incomplete' });
  });

  test('staff family quote accepts a contactless sibling with desk consent and keeps payer as the only account holder', async () => {
    const { v4: uuid } = require('uuid');
    const models = h.tenant1.models;
    const payer = await factories.createUser({ role: 'MEMBER', email: `contactless-payer-${uuid()}@example.test` });
    const familyMembership = await models.MembershipPlan.create({ businessId: team.branchA.businessId, branchId: team.branchA.id,
      name: 'Contactless family test', price: 2000, joiningFee: 1500, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE' });
    const option = await models.MembershipPricingOption.create({ membershipPlanId: familyMembership.id,
      durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY', label: 'Contactless family monthly', price: 5000, status: 'ACTIVE' });
    const familyPlan = await models.FamilyMembershipPlan.create({ branchId: team.branchA.id, pricingOptionId: option.id,
      name: 'Contactless family package', capacity: 2, minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', pricingRules: [{ memberCount: 2, durationUnit: 'MONTH', durationValue: 1, amount: 5000 }], status: 'ACTIVE' });
    const quoted = await auth('post', '/api/v1/host/families/staff/quote', team.ownerToken).send({
      familyPlanId: familyPlan.id, pricingOptionId: option.id, branchId: team.branchA.id, primaryMemberId: payer.id,
      members: [{ slotNumber: 2, relationship: 'SIBLING', identityType: 'CONTACTLESS',
        contactlessMember: { fullName: 'No Contact Sibling', noContact: true },
        deskConsent: { confirmed: true, note: 'Payer confirmed sibling presence at desk.' } }],
    });
    expect(quoted.status).toBe(200);
    const badReasonQuote = await auth('post', '/api/v1/host/families/staff/quote', team.ownerToken).send({
      familyId: quoted.body.data.familyId, branchId: team.branchA.id, pricingOptionId: option.id,
      waiveJoiningFee: true, waiverReason: ' short ',
    });
    expect(badReasonQuote.status).toBe(422);
    expect(badReasonQuote.body.error.code).toBe('joining_fee_waiver_reason_required');
    const directFamilyQuote = await auth('post', '/api/v1/host/families/staff/quote', team.ownerToken).send({
      familyId: quoted.body.data.familyId, branchId: team.branchA.id, pricingOptionId: option.id,
      waiveJoiningFee: true, waiverReason: 'Owner waives the full family fee.',
    });
    expect(directFamilyQuote.status).toBe(200);
    expect(directFamilyQuote.body.data.joiningFeeWaived).toBe(true);
    const directFamilyCheckout = await auth('post', '/api/v1/host/families/staff', team.ownerToken).send({
      quoteId: directFamilyQuote.body.data.quoteId, idempotencyKey: `direct-family-${uuid()}`, collectionMethod: 'CASH',
    });
    expect(directFamilyCheckout.status).toBe(200);
    expect(Number(directFamilyCheckout.body.data.payment.amount)).toBe(5000);
    expect(directFamilyCheckout.body.data.payment).toMatchObject({ familyId: quoted.body.data.familyId, targetType: 'FAMILY' });
    const member = await models.FamilyMember.findOne({ where: { familySubscriptionId: quoted.body.data.familyId, slotNumber: 2 } });
    expect(member.state).toBe('DESK_CONSENTED');
    expect(member.userId).toBeNull();
    expect(member.contactlessMemberId).toEqual(expect.any(String));
    const contactlessAccount = await require('../../src/models/platform').User.findByPk(member.contactlessMemberId);
    expect(contactlessAccount.contactless).toBe(true);
    expect(contactlessAccount.email).toContain('@no-contact.gymsera.invalid');
    expect(contactlessAccount.phone).toBeNull();
  });

  test('Branch Manager is denied waiving, while Owner and Org Admin can apply a direct waiver', async () => {
    const row = await makeNewMemberRequest();
    const managerWaive = await auth('post', `/api/v1/payments/${row.payment.id}/action`, manager.token).send({ action: 'verify', waiveJoiningFee: true, reason: 'Not permitted to waive.' });
    expect(managerWaive.status).toBe(403);
    expect(managerWaive.body.error).toMatchObject({ code: 'permission_denied', message: expect.any(String) });
    expect(managerWaive.body.error.message).not.toMatch(/not found/i);
    for (const token of [team.ownerToken, team.orgAdmin.token]) {
      const direct = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, token)
        .send({ waiveJoiningFee: true, reason: 'Owner approved after fee review.' });
      expect(direct.status).toBe(200);
      expect(direct.body.data.total).toBe(2500);
    }
    const managerPreviewWaive = await auth('post', `/api/v1/subscriptions/staff/${row.subscription.id}/collection-preview`, manager.token)
      .send({ waiveJoiningFee: true, reason: 'Branch Manager requests a waiver.' });
    expect(managerPreviewWaive.status).toBe(403);
    expect(managerPreviewWaive.body.error.code).toBe('permission_denied');

    const directOnlineTarget = await makeNewMemberRequest();
    const directOnline = await auth('post', `/api/v1/payments/${directOnlineTarget.payment.id}/action`, team.ownerToken)
      .send({ action: 'collect', method: 'ONLINE', waiveJoiningFee: true, reason: 'Direct waivers stay offline.' });
    expect(directOnline.status).toBe(422);
    expect(directOnline.body.error.code).toBe('joining_fee_waiver_not_allowed_online');
    expect((await directOnlineTarget.payment.reload()).status).toBe('PENDING');

    const directQuoteTarget = await makeNewMemberRequest();
    const paymentService = require('../../src/services/payment.service');
    const verifyOrReject = paymentService.verifyOrRejectPayment;
    paymentService.verifyOrRejectPayment = async (...args) => {
      if (String(args[1]) === String(directQuoteTarget.payment.id)) {
        await directQuoteTarget.payment.update({ amount: 4500 });
        await directQuoteTarget.invoice.update({ totalAmount: 4500 });
        await h.tenant1.models.InvoiceLine.update({ amount: 3000, unitAmount: 3000 }, {
          where: { invoiceId: directQuoteTarget.invoice.id, type: 'MEMBERSHIP' },
        });
      }
      return verifyOrReject(...args);
    };
    let directCollected;
    try {
      directCollected = await auth('post', `/api/v1/payments/${directQuoteTarget.payment.id}/action`, team.ownerToken)
        .send({ action: 'collect', method: 'CASH', waiveJoiningFee: true, reason: 'Apply the current locked invoice lines.' });
    } finally {
      paymentService.verifyOrRejectPayment = verifyOrReject;
    }
    expect(directCollected.status).toBe(200);
    expect(Number(directCollected.body.data.payment.amount)).toBe(3000);
    const directLines = await h.tenant1.models.InvoiceLine.findAll({ where: { invoiceId: directQuoteTarget.invoice.id } });
    expect(directLines.find((line) => line.type === 'MEMBERSHIP').amount).toBe('3000.00');
    expect(directLines.find((line) => line.type === 'JOINING_FEE').amount).toBe('0.00');
  });

  test('approved family request revalidates the summed per-person lines inside collection transaction', async () => {
    const { v4: uuid } = require('uuid');
    const models = h.tenant1.models;
    const payer = await factories.createUser({ role: 'MEMBER', email: `family-race-payer-${uuid()}@example.test` });
    const sibling = await factories.createUser({ role: 'MEMBER', email: `family-race-sibling-${uuid()}@example.test` });
    const membership = await models.MembershipPlan.create({ businessId: team.branchA.businessId, branchId: team.branchA.id,
      name: 'Family transaction race', price: 2000, joiningFee: 1500, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE' });
    const option = await models.MembershipPricingOption.create({ membershipPlanId: membership.id, durationUnit: 'MONTH',
      durationValue: 1, membershipType: 'FAMILY', label: 'Family race monthly', price: 5000, status: 'ACTIVE' });
    const familyPlan = await models.FamilyMembershipPlan.create({ branchId: team.branchA.id, pricingOptionId: option.id,
      name: 'Two person race package', capacity: 2, minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION', pricingRules: [{ memberCount: 2, durationUnit: 'MONTH', durationValue: 1, amount: 5000 }], status: 'ACTIVE' });
    const family = await models.FamilySubscription.create({ branchId: team.branchA.id, familyPlanId: familyPlan.id,
      primaryUserId: payer.id, payerUserId: payer.id, status: 'PENDING', priceSnapshot: {} });
    await models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: team.branchA.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: team.branchA.id, slotNumber: 2, userId: sibling.id, relationship: 'SIBLING', state: 'ACCEPTED' },
    ]);
    const quote = await auth('post', '/api/v1/host/families/staff/quote', team.ownerToken)
      .send({ familyId: family.id, branchId: team.branchA.id, pricingOptionId: option.id });
    expect(quote.status).toBe(200);
    const checkout = await auth('post', '/api/v1/host/families/staff', team.ownerToken)
      .send({ quoteId: quote.body.data.quoteId, idempotencyKey: `family-race-${uuid()}`, collectionMethod: 'CASH' });
    expect(checkout.status).toBe(200);
    await family.reload();
    const payment = await models.Payment.findByPk(checkout.body.data.payment.id);
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'FAMILY', targetId: family.id, reason: 'Family quote must not race approval.' });
    expect(created.status).toBe(201);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);

    const requests = require('../../src/services/joining-fee-waiver-request.service');
    const validate = requests.effectiveForPayment;
    requests.effectiveForPayment = async (...args) => {
      const result = await validate(...args);
      const line = await models.InvoiceLine.findOne({ where: { invoiceId: family.invoiceId, type: 'JOINING_FEE' }, order: [['id', 'ASC']] });
      await line.update({ amount: 2000, unitAmount: 2000 });
      const invoice = await models.Invoice.findByPk(family.invoiceId);
      await invoice.update({ totalAmount: Number(invoice.totalAmount) + 500 });
      await payment.update({ amount: Number(payment.amount) + 500 });
      return result;
    };
    let collected;
    try {
      collected = await auth('post', `/api/v1/payments/${payment.id}/action`, frontDesk.token)
        .send({ action: 'collect', method: 'CASH' });
    } finally {
      requests.effectiveForPayment = validate;
    }
    expect(collected.status).toBe(409);
    expect(collected.body.error.code).toBe('waiver_request_quote_changed_at_collection');
    expect((await payment.reload()).status).toBe('PENDING');
    expect(Number(payment.amount)).toBe(8500);
    expect(await models.JoiningFeeWaiverRequest.findByPk(created.body.data.request.id)).toMatchObject({
      status: 'CANCELLED', cancelReason: 'QUOTE_CHANGED_AT_COLLECTION',
    });
  });

  test('approved family request waives the whole family joining fee once and keeps invoice lines aligned', async () => {
    const { v4: uuid } = require('uuid');
    const models = h.tenant1.models;
    const payer = await factories.createUser({ role: 'MEMBER', email: `family-payer-${uuid()}@example.test` });
    const sibling = await factories.createUser({ role: 'MEMBER', email: `family-sibling-${uuid()}@example.test` });
    const familyMembership = await models.MembershipPlan.create({ businessId: team.branchA.businessId, branchId: team.branchA.id,
      name: 'Family collection test', price: 2000, joiningFee: 1500, durationType: 'MONTHLY', durationValue: 1,
      status: 'ACTIVE', isPublic: true, isDeactivated: false, audience: 'EVERYONE' });
    const option = await models.MembershipPricingOption.create({ membershipPlanId: familyMembership.id,
      durationUnit: 'MONTH', durationValue: 1, membershipType: 'FAMILY', label: 'Family monthly', price: 5000, status: 'ACTIVE' });
    const familyPlan = await models.FamilyMembershipPlan.create({ branchId: team.branchA.id, pricingOptionId: option.id,
      name: 'Two person family', capacity: 2, minMembers: 2, maxMembers: 2, allowUnderfilledActivation: false,
      pricingMethod: 'FIXED_PACKAGE_BY_SIZE_AND_DURATION',
      pricingRules: [{ memberCount: 2, durationUnit: 'MONTH', durationValue: 1, amount: 5000 }], status: 'ACTIVE' });
    const family = await models.FamilySubscription.create({ branchId: team.branchA.id, familyPlanId: familyPlan.id,
      primaryUserId: payer.id, payerUserId: payer.id, status: 'PENDING', priceSnapshot: {} });
    await models.FamilyMember.bulkCreate([
      { familySubscriptionId: family.id, branchId: team.branchA.id, slotNumber: 1, userId: payer.id, relationship: 'PRIMARY', state: 'ACCEPTED' },
      { familySubscriptionId: family.id, branchId: team.branchA.id, slotNumber: 2, userId: sibling.id, relationship: 'SIBLING', state: 'ACCEPTED' },
    ]);
    const quoted = await auth('post', '/api/v1/host/families/staff/quote', team.ownerToken)
      .send({ familyId: family.id, branchId: team.branchA.id, pricingOptionId: option.id });
    expect(quoted.status).toBe(200);
    expect(quoted.body.data.lines.filter((line) => line.type === 'JOINING_FEE')).toHaveLength(2);
    const checkout = await auth('post', '/api/v1/host/families/staff', team.ownerToken)
      .send({ quoteId: quoted.body.data.quoteId, idempotencyKey: `family-waiver-${uuid()}`, collectionMethod: 'CASH' });
    expect(checkout.status).toBe(200);
    expect(Number(checkout.body.data.payment.amount)).toBe(8000);
    expect(checkout.body.data.payment).toMatchObject({ familyId: family.id, targetType: 'FAMILY', allowedActions: { waiveJoiningFee: { allowed: true } } });
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'FAMILY', targetId: family.id, reason: 'Waive all family joining fees after review.' });
    expect(created.status).toBe(201);
    expect(Number(created.body.data.request.joiningFeeAmount)).toBe(3000);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);
    const primaryLink = await models.FamilyMember.findOne({ where: { familySubscriptionId: family.id, slotNumber: 1 } });
    const staffDetail = await auth('get', `/api/v1/subscriptions/staff/${primaryLink.memberSubscriptionId}`, team.ownerToken);
    expect(staffDetail.body.data.subscription).toMatchObject({ familyId: family.id, targetType: 'FAMILY' });
    expect(staffDetail.body.data.payments[0]).toMatchObject({ familyId: family.id, targetType: 'FAMILY', allowedActions: { requestJoiningFeeWaiver: expect.any(Object) } });
    const preview = await auth('post', `/api/v1/subscriptions/staff/${primaryLink.memberSubscriptionId}/collection-preview`, frontDesk.token).send({});
    expect(preview.status).toBe(200);
    expect(preview.body.data.total).toBe(5000);
    await family.reload();
    const invoice = await models.Invoice.findByPk(family.invoiceId);
    expect(Number(invoice.totalAmount)).toBe(8000);
    const feeLines = await models.InvoiceLine.findAll({ where: { invoiceId: invoice.id, type: 'JOINING_FEE' } });
    expect(feeLines).toHaveLength(2);
    expect(feeLines.every((line) => Number(line.amount) === 1500)).toBe(true);
    const verified = await auth('post', `/api/v1/payments/${checkout.body.data.payment.id}/action`, team.ownerToken).send({ action: 'collect', method: 'CASH' });
    expect(verified.status).toBe(200);
    expect(Number((await models.Payment.findByPk(checkout.body.data.payment.id)).amount)).toBe(5000);
    expect(verified.body.data.joiningFeeWaiver).toMatchObject({
      requester: { id: frontDesk.user.id }, approvedBy: { id: expect.any(String) }, reason: 'Waive all family joining fees after review.',
    });
    const verification = await auth('post', `/api/v1/payments/${checkout.body.data.payment.id}/action`, team.ownerToken).send({ action: 'verify' });
    expect(verification.status).toBe(200);
    expect(verification.body.data.joiningFeeWaiver).toMatchObject({ requester: { id: frontDesk.user.id }, reason: 'Waive all family joining fees after review.' });
    expect(Number((await models.Payment.findByPk(checkout.body.data.payment.id)).amount)).toBe(5000);
    const report = await auth('get', `/api/v1/host/reports/families?branchId=${team.branchA.id}`, team.ownerToken);
    expect(report.status).toBe(200);
    expect(report.body.data.collectedAmount).toBe(5000);
  });

  test('a second collector cannot cancel an approved request already applied by the first collector', async () => {
    const row = await makeNewMemberRequest();
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'Preserve the approved waiver audit.' });
    expect(created.status).toBe(201);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);
    const approvedSnapshot = await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(created.body.data.request.id);
    const stalePayment = h.tenant1.models.Payment.build(row.payment.get({ plain: true }), { isNewRecord: false });

    const first = await auth('post', `/api/v1/payments/${row.payment.id}/action`, frontDesk.token)
      .send({ action: 'collect', method: 'CASH' });
    expect(first.status).toBe(200);
    expect(first.body.data.payment.status).toBe('STAFF_COLLECTED');

    // Simulate the lock ordering: the second collector already passed its
    // pre-transaction PENDING read, then the first collector committed. Its
    // transaction's locked read must see the committed STAFF_COLLECTED row.
    const Payment = h.tenant1.models.Payment;
    const findByPk = Payment.findByPk.bind(Payment);
    let pendingRead = true;
    const spy = jest.spyOn(Payment, 'findByPk').mockImplementation(async (id, options = {}) => {
      if (String(id) === String(row.payment.id) && !options.transaction && pendingRead) {
        pendingRead = false;
        return stalePayment;
      }
      return findByPk(id, options);
    });
    let secondError;
    try {
      await require('../../src/services/payment.service').verifyOrRejectPayment(
        h.tenant1, row.payment.id, frontDesk.user.id, 'GYM_STAFF',
        { action: 'collect', method: 'CASH', waiverRequest: approvedSnapshot, reason: approvedSnapshot.reason },
      );
    } catch (error) { secondError = error; }
    finally { spy.mockRestore(); }

    expect(secondError).toMatchObject({ statusCode: 409, code: 'payment_not_awaiting_collection' });
    await row.payment.reload();
    expect(row.payment.status).toBe('STAFF_COLLECTED');
    const applied = await h.tenant1.models.AuditLog.findAll({ where: {
      action: 'payments.waive_joining_fee', targetType: 'Payment', targetId: row.payment.id,
    } });
    expect(applied).toHaveLength(1);
    expect(applied[0].afterState.waiverRequestId).toBe(approvedSnapshot.id);
    expect(await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(approvedSnapshot.id)).toMatchObject({ status: 'APPROVED' });
  });

  test('cancel refuses a request whose waiver adjustment has already been applied', async () => {
    const row = await makeNewMemberRequest();
    const created = await auth('post', '/api/v1/subscriptions/staff/joining-fee-waiver-requests', frontDesk.token)
      .send({ targetType: 'PAYMENT', targetId: row.payment.id, reason: 'An applied waiver must remain approved.' });
    expect(created.status).toBe(201);
    const approved = await auth('post', `/api/v1/subscriptions/staff/joining-fee-waiver-requests/${created.body.data.request.id}/decision`, team.ownerToken)
      .send({ decision: 'APPROVE' });
    expect(approved.status).toBe(200);
    const collected = await auth('post', `/api/v1/payments/${row.payment.id}/action`, frontDesk.token)
      .send({ action: 'collect', method: 'CASH' });
    expect(collected.status).toBe(200);

    const requests = require('../../src/services/joining-fee-waiver-request.service');
    const appliedRequest = await h.tenant1.models.JoiningFeeWaiverRequest.findByPk(created.body.data.request.id);
    await expect(requests.cancel(h.tenant1, appliedRequest, frontDesk.user.id, 'COLLECTION_NO_LONGER_AWAITING')).resolves.toBe(false);
    expect(await appliedRequest.reload()).toMatchObject({ status: 'APPROVED' });
  });
});
