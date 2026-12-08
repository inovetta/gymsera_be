const request = require('supertest');
const { v4: uuid } = require('uuid');
const {
  setupTestDatabases, teardownTestDatabases, setupPersonas, factories,
} = require('../harness');
const { buildTwoBranchTeam, teamMember } = require('../harness/two-branch-team');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { addDays, addPlanDuration } = require('../../src/utils/business-date.utils');
const { computeBusinessDate } = require('../../src/services/ledger.service');

/** Shared real-HTTP fixture for the five NEW-425 caller slices. */
const runRoleSlice = ({ name, roleKey, allow = [], scopeType = 'BRANCH', tokenFor }) => {
  describe(`NEW-425 role slice — ${name}`, () => {
    let h; let app; let team; let plan; let actor;
    const today = () => computeBusinessDate(new Date(), 'Asia/Karachi');
    const reason = 'Member provided a documented delayed start';

    beforeAll(async () => {
      h = await setupTestDatabases();
      const personas = await setupPersonas(h);
      team = await buildTwoBranchTeam(h, personas);
      actor = tokenFor
        ? tokenFor({ h, team, personas })
        : (await teamMember({
          tenantDb: h.tenant1, organizationId: team.organizationId,
          email: `${roleKey.toLowerCase()}-${uuid()}@new425.test`, roleKey,
          scopeType, branchIds: scopeType === 'BRANCH' ? [team.branchA.id] : [], allow,
        })).token;
      if (actor && typeof actor.then === 'function') actor = await actor;
      plan = await h.tenant1.models.MembershipPlan.create({
        id: uuid(), businessId: team.branchA.businessId, branchId: team.branchA.id,
        name: `NEW-425 ${name}`, durationType: 'MONTHLY', durationValue: 1,
        price: 100, joiningFee: 20, securityFee: 10, status: 'ACTIVE', isPublic: true,
      });
      h.tenant1.sequelize.connectionManager.pool.max = 3;
    });

    afterAll(async () => {
      await stopTestServer();
      await teardownTestDatabases();
    });

    const fixture = async (suffix) => {
      const member = await factories.createUser({ role: 'MEMBER', email: `member${uuid()}@new425.test` });
      const sub = await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: member.id, branchId: team.branchA.id, membershipPlanId: plan.id,
        startDate: today(), endDate: addPlanDuration(today(), 'MONTHLY', 1),
        status: 'PENDING', sourceChannel: 'WALK_IN', newMemberRequest: true,
      });
      const payment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: member.id, branchId: team.branchA.id, referenceEntityId: sub.id,
        paymentFor: 'MEMBERSHIP', method: 'CASH', amount: 130, status: 'PENDING', businessDate: today(),
        periodStartDate: today(), periodEndDate: addPlanDuration(today(), 'MONTHLY', 1),
      });
      return { member, sub, payment };
    };

    const auth = (method, path) => request(app)[method](path)
      .set('Authorization', `Bearer ${actor}`)
      .set('X-Organization-Id', team.organizationId);

    beforeAll(async () => { app = await startTestServer(); });

    test('detail contract matches the real collection and collected-payment endpoints', async () => {
      const f = await fixture('pending');
      const detail = await auth('get', `/api/v1/subscriptions/staff/${f.sub.id}`);
      expect(detail.status).toBe(200);
      const actions = detail.body.data.allowedActions;
      for (const key of ['recordCollection', 'collectAndVerify', 'verify', 'reject', 'activateWithoutPayment', 'cancel', 'waiveJoiningFee', 'setStartDate']) {
        expect(actions[key]).toEqual(expect.objectContaining({ allowed: expect.any(Boolean) }));
      }

      const before = (await f.payment.reload()).toJSON();
      const collect = await auth('post', `/api/v1/payments/${f.payment.id}/action`).send({ action: 'collect', method: 'CASH' });
      expect(collect.status === 200).toBe(actions.recordCollection.allowed);
      if (!actions.recordCollection.allowed) {
        expect(collect.body.error.code).toBe('permission_denied');
        expect((await f.payment.reload()).toJSON()).toEqual(before);
        return;
      }
      expect((await f.payment.reload()).status).toBe('STAFF_COLLECTED');

      const collectedDetail = await auth('get', `/api/v1/subscriptions/staff/${f.sub.id}`);
      expect(collectedDetail.body.data.allowedActions.recordCollection).toEqual({ allowed: false, reason: 'already_collected' });
      expect(collectedDetail.body.data.allowedActions.collectAndVerify).toEqual({ allowed: false, reason: 'already_collected' });
      expect(collectedDetail.body.data.allowedActions.verify).toEqual(expect.objectContaining({ allowed: expect.any(Boolean) }));
      expect(collectedDetail.body.data.allowedActions.reject).toEqual(expect.objectContaining({ allowed: expect.any(Boolean) }));
    });

    test.each([
      ['today', today()], ['one_day_back', addDays(today(), -1)], ['thirty_days_back', addDays(today(), -30)],
      ['thirty_one_days_back', addDays(today(), -31)], ['period_ended', addDays(today(), -60)],
    ])('preview permission/date cell %s × waive off/on', async (_label, startDate) => {
      const f = await fixture(`preview-${_label}`);
      const detail = await auth('get', `/api/v1/subscriptions/staff/${f.sub.id}`);
      const actions = detail.body.data.allowedActions;
      for (const waive of [false, true]) {
        const response = await auth('post', `/api/v1/subscriptions/staff/${f.sub.id}/collection-preview`)
          .send({ waiveJoiningFee: waive, startDate, reason });
        // The controller gates the presence of startDate, including today;
        // this preserves the exact endpoint contract for clients sending it.
        const needsPermission = !actions.setStartDate.allowed
          || (waive && !actions.waiveJoiningFee.allowed);
        if (needsPermission) {
          expect(response.status).toBe(403);
          expect(response.body.error.code).toBe('permission_denied');
        } else if (startDate !== today() && startDate < addDays(today(), -30)) {
          expect(response.status).toBe(422);
          expect(['start_date_too_old', 'period_already_ended']).toContain(response.body.error.code);
        } else {
          expect(response.status).toBe(200);
          expect(response.body.data.endDate).toBe(addPlanDuration(response.body.data.startDate, 'MONTHLY', 1));
        }
      }
    });
  });
};

module.exports = { runRoleSlice };
