const request = require('supertest');
const { v4: uuid } = require('uuid');
const {
  setupTestDatabases,
  teardownTestDatabases,
  setupPersonas,
  factories,
} = require('../harness');
const { startTestServer, stopTestServer } = require('../harness/test-server');
const { GymListing } = require('../../src/models/platform');
const { teamMember } = require('../harness/two-branch-team');
const teamService = require('../../src/services/team.service');
const accessService = require('../../src/services/access.service');
const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addPlanDuration, addDays } = require('../../src/utils/business-date.utils');
const { Op } = require('sequelize');

describe('NEW-427 CMS Members page scope and subscription contract', () => {
  let h;
  let personas;
  let app;
  let branch;
  let staff;
  let maleStaff;
  let members;
  let device;
  let organizationId;

  const cmsMembers = (token, query = '') => request(app)
    .get(`/api/v1/organizations/me/members${query}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Organization-Id', organizationId);

  const cmsSummary = (token) => request(app)
    .get(`/api/v1/organizations/me/members/summary?branchId=${branch.id}`)
    .set('Authorization', `Bearer ${token}`)
    .set('X-Organization-Id', organizationId);

  beforeAll(async () => {
    h = await setupTestDatabases();
    personas = await setupPersonas(h);
    organizationId = personas.owner.organizationId;
    const listing = await GymListing.findOne({ where: { organizationId } });
    branch = await h.tenant1.models.Branch.findOne({ where: { businessId: listing.id } });
    ({ device } = await require('../../src/services/devices/device-registry.service').createDevice({
      organizationId, tenantDb: h.tenant1, branchId: branch.id, businessId: listing.id,
      name: 'NEW-427 scope test device', direction: 'in', createdBy: personas.owner.user.id,
    }));
    const plan = await h.tenant1.models.MembershipPlan.create({
      id: uuid(), businessId: listing.id, branchId: branch.id, name: 'CMS Scope Plan',
      durationType: 'MONTHLY', durationValue: 1, price: 100, joiningFee: 0, securityFee: 0,
      status: 'ACTIVE', isPublic: true,
    });
    const today = computeBusinessDate(new Date(), branch.timezone);
    const endDates = [addPlanDuration(today, 'MONTHLY', 1), addPlanDuration(today, 'MONTHLY', 2)];
    members = {};
    for (const [key, gender, endDate] of [
      ['amir', 'MALE', endDates[0]],
      ['im-amirhaider', 'MALE', endDates[1]],
      ['amir-haidertest', 'FEMALE', endDates[0]],
    ]) {
      const user = await factories.createUser({
        role: 'MEMBER', fullName: key, email: `${key}-${uuid()}@gymseratest.com`,
      });
      const subscription = await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: today, endDate, status: 'ACTIVE', activatedAt: new Date(), sourceChannel: 'WALK_IN',
        newMemberRequest: false, gymGender: null,
      });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: '2026-01-01', endDate: '2026-01-02', status: 'ACTIVE',
        activatedAt: new Date('2026-01-01T00:00:00Z'), sourceChannel: 'WALK_IN',
        newMemberRequest: false, gymGender: null,
      });
      await h.tenant1.models.MemberSubscription.create({
        id: uuid(), userId: user.id, branchId: branch.id, membershipPlanId: plan.id,
        startDate: today, endDate: endDate, status: 'PENDING',
        activatedAt: null, sourceChannel: 'WALK_IN', newMemberRequest: true, gymGender: null,
      });
      // Production-like: staff created the member first, then the gym gender was
      // changed later through the member-gender endpoint.
      await subscription.update({ gymGender: gender });
      const payment = await h.tenant1.models.Payment.create({
        id: uuid(), userId: user.id, branchId: branch.id, referenceEntityId: subscription.id,
        paymentFor: 'MEMBERSHIP', amount: 100, currency: 'PKR', method: 'CASH', status: 'COMPLETED',
        businessDate: today, collectedAt: new Date(), paidAt: new Date(),
      });
      const invoice = await h.tenant1.models.Invoice.create({
        id: uuid(), userId: user.id, branchId: branch.id, referenceEntityId: subscription.id,
        invoiceNo: `INV-S-${key}-${uuid().slice(0, 8)}`, invoiceType: 'MEMBERSHIP', subtotal: 100, totalAmount: 100,
        status: 'PAID', paidAt: new Date(),
      });
      const attendance = await h.tenant1.models.AttendanceLog.create({
        branchId: branch.id,
        userId: user.id,
        memberSubscriptionId: subscription.id,
        attendanceType: 'CHECK_IN',
        checkInAt: new Date(),
        entryMethod: 'MANUAL',
      });
      if (gender === 'MALE') {
        const yesterday = addDays(today, -1);
        await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', amount: 77, currency: 'PKR', method: 'CASH', status: 'COMPLETED', businessDate: yesterday, collectedAt: new Date(), paidAt: new Date() });
        await h.tenant1.models.LedgerDay.findOrCreate({ where: { branchId: branch.id, businessDate: yesterday }, defaults: { status: 'OPEN' } });
        if (key === 'amir') {
          const outOfScopeOnlyDay = addDays(today, -2);
          await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', amount: 33, currency: 'PKR', method: 'CASH', status: 'COMPLETED', businessDate: outOfScopeOnlyDay, collectedAt: new Date(), paidAt: new Date() });
          await h.tenant1.models.LedgerDay.findOrCreate({ where: { branchId: branch.id, businessDate: outOfScopeOnlyDay }, defaults: { status: 'OPEN' } });
        }
      }
      if (gender === 'FEMALE') {
        const yesterday = addDays(today, -1);
        await h.tenant1.models.Payment.create({ userId: user.id, branchId: branch.id, referenceEntityId: subscription.id, paymentFor: 'MEMBERSHIP', amount: 50, currency: 'PKR', method: 'CASH', status: 'COMPLETED', businessDate: yesterday, collectedAt: new Date(), paidAt: new Date() });
        await h.tenant1.models.LedgerDay.findOrCreate({ where: { branchId: branch.id, businessDate: yesterday }, defaults: { status: 'OPEN' } });
      }
      members[key] = { user, subscription, payment, invoice, attendance, gender, endDate };
    }
    let devicePin = 740000;
    for (const member of Object.values(members)) {
      const now = new Date();
      await h.tenant1.sequelize.query(
        `INSERT INTO device_member_sync (device_id, member_id, pin, desired, state, attempts, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'in_sync', 0, ?, ?)
         ON DUPLICATE KEY UPDATE pin = VALUES(pin), desired = 1, state = 'in_sync', attempts = 0, updated_at = VALUES(updated_at)`,
        { replacements: [device.id, member.user.id, devicePin++, now, now] },
      );
      await h.tenant1.sequelize.query(
        `INSERT INTO device_access_events (device_id, branch_id, device_record_index, device_time, utc_time, pin, member_id, event_code, result, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'granted', ?)`,
        { replacements: [device.id, branch.id, devicePin, now, now, String(devicePin), member.user.id, now] },
      ).catch((error) => {
        throw new Error(`NEW-427 CMS scope fixture device event insert failed: ${error.message}`);
      });
      const [event] = await h.tenant1.sequelize.query(
        'SELECT id FROM device_access_events WHERE device_id = ? AND member_id = ? ORDER BY id DESC LIMIT 1',
        { replacements: [device.id, member.user.id], type: 'SELECT' },
      );
      await h.tenant1.sequelize.query(
        `INSERT INTO device_capture_photos (device_id, branch_id, event_id, pin, storage_key, key_version, sha256, size, created_at)
         VALUES (?, ?, ?, ?, 'unread-private-fixture', 1, ?, 1, ?)`,
        { replacements: [device.id, branch.id, event.id, String(devicePin), 'a'.repeat(64), now] },
      );
      const [photo] = await h.tenant1.sequelize.query(
        'SELECT id FROM device_capture_photos WHERE event_id = ? LIMIT 1',
        { replacements: [event.id], type: 'SELECT' },
      );
      member.capturePhotoId = photo.id;
    }

    staff = await teamMember({
      tenantDb: h.tenant1,
      organizationId,
      email: `front-desk-${uuid()}@gymseratest.com`,
      roleKey: 'DESK',
      scopeType: 'BRANCH',
      branchIds: [branch.id],
      allow: ['members.view', 'members.pii.view', 'members.gender.view', 'subscriptions.view', 'payments.view', 'payments.record', 'payments.verify', 'invoices.view', 'ledger.today.view', 'ledger.monthly.view', 'ledger.close', 'checkins.view', 'checkins.manual.create', 'checkins.qr.scan', 'dashboard.revenue.view', 'approvals.view', 'approvals.decide', 'devices.view', 'devices.push'],
    });
    await teamService.setGenderScope({
      tenantDb: h.tenant1,
      organizationId,
      userId: personas.owner.user.id,
      grants: accessService.ownerGrants(),
    }, staff.assignment.id, branch.id, 'FEMALE_ONLY');
    maleStaff = await teamMember({ tenantDb: h.tenant1, organizationId, email: `male-scope-${uuid()}@gymseratest.com`, roleKey: 'DESK', scopeType: 'BRANCH', branchIds: [branch.id], allow: ['payments.view', 'invoices.view', 'ledger.today.view', 'ledger.monthly.view', 'checkins.view', 'checkins.manual.create', 'checkins.qr.scan', 'dashboard.revenue.view', 'approvals.view', 'approvals.decide', 'devices.view', 'devices.push'] });
    await teamService.setGenderScope({ tenantDb: h.tenant1, organizationId, userId: personas.owner.user.id, grants: accessService.ownerGrants() }, maleStaff.assignment.id, branch.id, 'MALE_ONLY');
    app = await startTestServer();
  });

  afterAll(async () => {
    await stopTestServer();
    await teardownTestDatabases();
  });

  test('exact CMS Members requests exclude out-of-scope rows and counts', async () => {
    const list = await cmsMembers(staff.token, `?branchId=${branch.id}`);
    expect(list.status).toBe(200);
    expect(list.body.data.members.map((m) => m.id)).toEqual([members['amir-haidertest'].user.id]);
    expect(list.body.pagination.total).toBe(1);
    expect(list.body.data.callerCapabilities.genderScope).toBe('FEMALE_ONLY');
    expect(list.body.data.members[0]).toMatchObject({
      gymGender: 'FEMALE',
      membershipStatus: 'ACTIVE',
      endDate: members['amir-haidertest'].endDate,
    });

    const summary = await cmsSummary(staff.token);
    expect(summary.status).toBe(200);
    expect(summary.body.data.byGender).toEqual({ male: 0, female: 1, notSet: 0, total: 1 });
  });

  test('Owner and in-scope staff receive identical status and end dates', async () => {
    const [owner, scoped] = await Promise.all([
      cmsMembers(personas.owner.token),
      cmsMembers(staff.token, `?branchId=${branch.id}`),
    ]);
    expect(owner.status).toBe(200);
    expect(scoped.status).toBe(200);
    const ownerRows = new Map(owner.body.data.members.map((m) => [m.id, m]));
    const scopedRows = new Map(scoped.body.data.members.map((m) => [m.id, m]));
    const femaleId = members['amir-haidertest'].user.id;
    expect(scopedRows.get(femaleId)).toMatchObject({
      membershipStatus: ownerRows.get(femaleId).membershipStatus,
      subscriptionStatus: ownerRows.get(femaleId).subscriptionStatus,
      endDate: ownerRows.get(femaleId).endDate,
    });
  });

  test('Not set filter and dashboard never resurrect a male member from an older NULL-gender row', async () => {
    const maleId = members.amir.user.id;
    const filters = ['', '&gymGender=unset', '&gymGender=male', '&gymGender=female'];
    for (const filter of filters) {
      const response = await request(app)
        .get(`/api/v1/host/branches/${branch.id}/members?${filter.replace(/^&/, '')}`)
        .set('Authorization', `Bearer ${staff.token}`)
        .set('X-Organization-Id', organizationId);
      expect(response.status).toBe(200);
      const returnedIds = response.body.data.users.map((row) => row.id);
      expect({ filter: filter || 'all', status: 'all', returnedIds, leaked: returnedIds.includes(maleId) ? [maleId] : [] }).toEqual({
        filter: filter || 'all', status: 'all', returnedIds,
        leaked: [],
      });
      expect(response.body.data.pagination.total).toBe(response.body.data.users.length);
    }
    const dashboard = await request(app)
      .get(`/api/v1/host/branches/${branch.id}/dashboard`)
      .set('Authorization', `Bearer ${staff.token}`)
      .set('X-Organization-Id', organizationId);
    expect(dashboard.status).toBe(200);
    expect(dashboard.body.data.activeMembers).toBe(1);
    expect(dashboard.body.data.activeMembers).toBe(1);
  });

  test('staff subscriptions and new member requests exclude out-of-scope members before status totals', async () => {
    for (const view of ['regular', 'new_member_requests']) {
      for (const status of ['ACTIVE', 'CANCELLED', 'PENDING']) {
        const response = await request(app)
          .get(`/api/v1/subscriptions/staff?branchId=${branch.id}&view=${view}&status=${status}&limit=100`)
          .set('Authorization', `Bearer ${staff.token}`)
          .set('X-Organization-Id', organizationId);
        expect(response.status).toBe(200);
        const rows = response.body.data.subscriptions;
        const leakedIds = rows.map((row) => row.userId).filter((id) => id === members.amir.user.id || id === members['im-amirhaider'].user.id);
        expect({ view, status, leaked: rows.filter((row) => leakedIds.includes(row.userId)).map((row) => `${row.userId}:${row.gymGender}`) }).toEqual({ view, status, leaked: [] });
        expect(response.body.pagination.total).toBe(rows.length);
      }
    }
  });

  test('attendance lists, aggregates, history and manual check-in enforce current member gender scope', async () => {
    const today = computeBusinessDate(new Date(), branch.timezone);
    for (const [actor, scope] of [[staff, 'FEMALE_ONLY'], [maleStaff, 'MALE_ONLY']]) {
      const visible = Object.values(members).filter((member) => member.gender === (scope === 'FEMALE_ONLY' ? 'FEMALE' : 'MALE'));
      const hidden = Object.values(members).filter((member) => !visible.includes(member));
      const views = [
        ['list', `/api/v1/attendance?branchId=${branch.id}&limit=100`],
        ['today', `/api/v1/attendance/today?branchId=${branch.id}&limit=100`],
        ['range', `/api/v1/attendance/range?branchId=${branch.id}&from=${today}&to=${today}&limit=100`],
      ];
      for (const [view, path] of views) {
        const response = await request(app).get(path).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(response.status).toBe(200);
        const rows = response.body.data.logs;
        expect({ view, scope, leaked: rows.filter((row) => hidden.some((member) => member.user.id === row.userId)).map((row) => row.userId) }).toEqual({ view, scope, leaked: [] });
        expect(response.body.pagination.total).toBe(rows.length);
        for (const member of visible) expect(rows.some((row) => row.userId === member.user.id)).toBe(true);
      }
      const report = await request(app).get(`/api/v1/attendance/report?period=monthly&branchId=${branch.id}&year=${today.slice(0, 4)}&month=${Number(today.slice(5, 7))}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(report.status).toBe(200);
      expect(report.body.data.rows.reduce((sum, row) => sum + Number(row.checkIns), 0)).toBe(visible.length);
      for (const member of hidden) {
        const history = await request(app).get(`/api/v1/attendance/customer/${member.user.id}?branchId=${branch.id}`)
          .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(history.status).toBe(404);
        const existingLog = await h.tenant1.models.AttendanceLog.findByPk(member.attendance.id);
        const checkOut = await request(app).patch(`/api/v1/attendance/${member.attendance.id}/check-out`)
          .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(checkOut.status).toBe(404);
        expect((await h.tenant1.models.AttendanceLog.findByPk(member.attendance.id)).checkOutAt).toEqual(existingLog.checkOutAt);
        const before = await h.tenant1.models.AttendanceLog.count({ where: { userId: member.user.id, entryMethod: 'MANUAL' } });
        const checkin = await request(app).post('/api/v1/attendance/manual').send({
          userId: member.user.id, branchId: branch.id, subscriptionId: member.subscription.id,
        }).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(checkin.status).toBe(404);
        expect(await h.tenant1.models.AttendanceLog.count({ where: { userId: member.user.id, entryMethod: 'MANUAL' } })).toBe(before);
      }
    }
  });

  test('member search, detail, account history, and biometric consent hide out-of-scope identities', async () => {
    for (const [actor, hidden] of [[staff, members.amir], [maleStaff, members['amir-haidertest']]]) {
      const search = await request(app).get(`/api/v1/users?q=${encodeURIComponent(hidden.user.fullName)}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(search.status).toBe(200);
      expect(search.body.data.users.map((row) => row.id)).not.toContain(hidden.user.id);
      for (const path of [
        `/api/v1/users/${hidden.user.id}`,
        `/api/v1/users/${hidden.user.id}/account-statement`,
        `/api/v1/users/${hidden.user.id}/account-statement/export`,
        `/api/v1/host/devices/members/${hidden.user.id}/biometric-consent`,
      ]) {
        const response = await request(app).get(path).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect({ path, status: response.status }).toEqual({ path, status: 404 });
      }
    }
  });

  test('approval inbox hides out-of-scope member requests and direct decisions return 404', async () => {
    for (const [actor, hidden] of [[staff, members.amir], [maleStaff, members['amir-haidertest']]]) {
      const row = await h.tenant1.models.ApprovalRequest.create({
        branchId: branch.id,
        actionKey: 'subscriptions.renew',
        requestedBy: personas.owner.user.id,
        payload: { memberUserId: hidden.user.id, planId: members[hidden === members.amir ? 'amir' : 'amir-haidertest'].subscription.membershipPlanId },
        status: 'PENDING',
      });
      const list = await request(app).get('/api/v1/approvals?status=PENDING&limit=100')
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(list.status).toBe(200);
      expect(list.body.data.map((item) => item.id)).not.toContain(row.id);
      const before = await row.reload();
      const decision = await request(app).post(`/api/v1/approvals/${row.id}/approve`).send({})
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(decision.status).toBe(404);
      expect((await row.reload()).status).toBe(before.status);
    }
  });

  test('device member tabs and access feeds exclude out-of-scope members in SQL results and counts', async () => {
    for (const [actor, hidden] of [[staff, [members.amir, members['im-amirhaider']] ], [maleStaff, [members['amir-haidertest']]]]) {
      const membersResponse = await request(app).get(`/api/v1/host/devices/${device.id}/members?limit=100`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(membersResponse.status).toBe(200);
      const rows = membersResponse.body.data.members;
      const hiddenIds = hidden.map((member) => member.user.id);
      expect(rows.filter((row) => hiddenIds.includes(row.memberId)).map((row) => row.memberId)).toEqual([]);
      expect(membersResponse.body.data.counts.inSync).toBe(rows.filter((row) => row.state === 'in_sync').length);

      const events = await request(app).get(`/api/v1/host/devices/${device.id}/access-events?limit=100`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(events.status).toBe(200);
      expect(events.body.data.events.filter((event) => hiddenIds.includes(event.memberId)).map((event) => event.memberId)).toEqual([]);
      for (const member of hidden) {
        const photo = await request(app).get(`/api/v1/host/devices/capture-photos/${member.capturePhotoId}`)
          .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(photo.status).toBe(404);
      }
    }
  });

  test('restricted staff cannot trigger branch-wide device pushes or syncs that include hidden members', async () => {
    const [before] = await h.tenant1.sequelize.query(
      "SELECT COUNT(*) AS n FROM device_push_requests WHERE kind = 'branch' AND branch_id = ?",
      { replacements: [branch.id], type: 'SELECT' },
    );
    for (const actor of [staff, maleStaff]) {
      const response = await request(app).post(`/api/v1/host/branches/${branch.id}/device-push`).send({})
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('gender_scope_restricted');
      const sync = await request(app).post(`/api/v1/host/devices/${device.id}/sync`).send({ mode: 'quick' })
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(sync.status).toBe(403);
      expect(sync.body.code).toBe('gender_scope_restricted');
    }
    const [after] = await h.tenant1.sequelize.query(
      "SELECT COUNT(*) AS n FROM device_push_requests WHERE kind = 'branch' AND branch_id = ?",
      { replacements: [branch.id], type: 'SELECT' },
    );
    expect(Number(after.n)).toBe(Number(before.n));
  });

  test('reports, attendance exports and branch summaries use the members visible to the caller', async () => {
    const now = new Date();
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() + 1;
    const weekStart = new Date(now);
    weekStart.setUTCDate(weekStart.getUTCDate() - 6);
    weekStart.setUTCHours(0, 0, 0, 0);
    const todayStart = new Date(now);
    todayStart.setUTCHours(0, 0, 0, 0);
    const tomorrowStart = new Date(todayStart);
    tomorrowStart.setUTCDate(tomorrowStart.getUTCDate() + 1);
    const collectedStatuses = ['COMPLETED', 'REFUNDED'];
    for (const [actor, scope] of [[staff, 'FEMALE_ONLY'], [maleStaff, 'MALE_ONLY']]) {
      const memberList = await cmsMembers(actor.token, `?branchId=${branch.id}&limit=100`);
      expect(memberList.status).toBe(200);
      const visibleIds = memberList.body.data.members.map((member) => member.id);
      const expectedActiveMembers = await h.tenant1.models.MemberSubscription.count({
        where: { branchId: branch.id, userId: visibleIds, status: 'ACTIVE', activatedAt: { [Op.ne]: null } },
        distinct: true,
        col: 'userId',
      });
      const monthStart = new Date(Date.UTC(year, month - 1, 1));
      const nextMonth = new Date(Date.UTC(year, month, 1));
      const yearStart = new Date(Date.UTC(year, 0, 1));
      const nextYear = new Date(Date.UTC(year + 1, 0, 1));
      const checkinsThisMonth = await h.tenant1.models.AttendanceLog.count({
        where: { branchId: branch.id, userId: visibleIds, attendanceType: 'CHECK_IN', checkInAt: { [Op.gte]: monthStart, [Op.lt]: nextMonth } },
      });
      const checkinsToday = await h.tenant1.models.AttendanceLog.count({
        where: { branchId: branch.id, userId: visibleIds, attendanceType: 'CHECK_IN', checkInAt: { [Op.gte]: todayStart, [Op.lt]: tomorrowStart } },
      });
      const expectedRevenue = Number(await h.tenant1.models.Payment.sum('amount', {
        where: { branchId: branch.id, userId: visibleIds, status: collectedStatuses },
      }) || 0);
      const monthlyRevenue = Number(await h.tenant1.models.Payment.sum('amount', {
        where: { branchId: branch.id, userId: visibleIds, status: collectedStatuses, paidAt: { [Op.gte]: monthStart, [Op.lt]: nextMonth } },
      }) || 0);
      const yearlyRevenue = Number(await h.tenant1.models.Payment.sum('amount', {
        where: { branchId: branch.id, userId: visibleIds, status: collectedStatuses, paidAt: { [Op.gte]: yearStart, [Op.lt]: nextYear } },
      }) || 0);
      const weeklyCheckins = await h.tenant1.models.AttendanceLog.count({
        where: { branchId: branch.id, userId: visibleIds, attendanceType: 'CHECK_IN', checkInAt: { [Op.gte]: weekStart } },
      });

      const branchReport = await request(app).get(`/api/v1/reports/branch/${branch.id}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(branchReport.status).toBe(200);
      expect(branchReport.body.data.members.active).toBe(expectedActiveMembers);
      expect(branchReport.body.data.attendance.checkInsThisMonth).toBe(checkinsThisMonth);
      expect(Number(branchReport.body.data.revenue.allTime)).toBe(expectedRevenue);

      const monthly = await request(app).get(`/api/v1/reports/monthly?branchId=${branch.id}&year=${year}&month=${month}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(monthly.status).toBe(200);
      expect(monthly.body.data.revenueByDay.reduce((sum, row) => sum + Number(row.totalRevenue), 0)).toBe(monthlyRevenue);
      expect(monthly.body.data.checkInsByDay.reduce((sum, row) => sum + Number(row.count), 0)).toBe(checkinsThisMonth);

      const print = await request(app).get(`/api/v1/reports/monthly/print-layout?branchId=${branch.id}&year=${year}&month=${month}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(print.status).toBe(200);
      const printedCheckinTable = print.text.split('<h2>Check-Ins by Day</h2>')[1].split('</table>')[0];
      const printedCheckinCount = [...printedCheckinTable.matchAll(/<tr><td>[^<]*<\/td><td>(\d+)<\/td><\/tr>/g)]
        .reduce((sum, match) => sum + Number(match[1]), 0);
      expect(printedCheckinCount).toBe(checkinsThisMonth);
      const pdf = await request(app).get(`/api/v1/reports/monthly/export-pdf?branchId=${branch.id}&year=${year}&month=${month}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toContain('application/pdf');
      const aliasExport = await request(app).get(`/api/v1/reports/monthly/export?branchId=${branch.id}&year=${year}&month=${month}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(aliasExport.status).toBe(200);
      expect(aliasExport.headers['content-type']).toContain('application/pdf');

      const weekly = await request(app).get(`/api/v1/reports/weekly-attendance?branchId=${branch.id}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(weekly.status).toBe(200);
      expect(weekly.body.data.data.reduce((sum, row) => sum + Number(row.count), 0)).toBe(weeklyCheckins);
      const yearly = await request(app).get(`/api/v1/reports/yearly?year=${year}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(yearly.status).toBe(200);
      expect(yearly.body.data.data.reduce((sum, row) => sum + Number(row.revenue), 0)).toBe(yearlyRevenue);
      const dashboard = await request(app).get('/api/v1/reports/dashboard')
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(dashboard.status).toBe(200);
      expect(dashboard.body.data.members.active).toBe(expectedActiveMembers);
      expect(dashboard.body.data.attendance.checkInsToday).toBe(checkinsToday);
      expect(Number(dashboard.body.data.revenue.allTime)).toBe(expectedRevenue);
      const filteredDashboard = await request(app).get(`/api/v1/reports/dashboard?year=${year}&month=${month}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(filteredDashboard.status).toBe(200);
      expect(filteredDashboard.body.data.activeMembers).toBe(expectedActiveMembers);
      expect(filteredDashboard.body.data.checkIns).toBe(checkinsThisMonth);
      expect(Number(filteredDashboard.body.data.periodRevenue)).toBe(monthlyRevenue);
      expect(scope).toBe(actor === staff ? 'FEMALE_ONLY' : 'MALE_ONLY');
    }
  });

  test('payment and invoice lists and detail enforce member scope for both restricted scopes', async () => {
    const outOfScope = (key, scope) => (scope === 'FEMALE_ONLY' ? members[key].gender === 'MALE' : members[key].gender === 'FEMALE');
    for (const [actor, scope] of [[staff, 'FEMALE_ONLY'], [maleStaff, 'MALE_ONLY']]) {
      const visible = Object.entries(members).filter(([key]) => !outOfScope(key, scope));
      const hidden = Object.entries(members).filter(([key]) => outOfScope(key, scope));
      for (const status of ['COMPLETED', 'PENDING', 'FAILED', 'all']) {
        const statusQuery = status === 'all' ? '' : `&status=${status}`;
        const response = await request(app).get(`/api/v1/payments?branchId=${branch.id}${statusQuery}&limit=100`)
          .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(response.status).toBe(200);
        const payments = response.body.data.payments;
        const hiddenUserIds = hidden.map(([, member]) => member.user.id);
        expect(payments.filter((p) => hiddenUserIds.includes(p.userId)).map((p) => p.userId)).toEqual([]);
        if (status === 'COMPLETED' || status === 'all') {
          const seededVisiblePaymentIds = visible.map(([, member]) => member.payment.id);
          expect(payments.map((p) => p.id)).toEqual(expect.arrayContaining(seededVisiblePaymentIds));
        }
        expect(response.body.pagination.total).toBe(payments.length);
      }
      const filtered = await request(app).get(`/api/v1/payments?branchId=${branch.id}&userId=${visible[0][1].user.id}`)
        .set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
      expect(filtered.status).toBe(200);
      expect(filtered.body.data.payments.length).toBeGreaterThan(0);
      for (const [, member] of hidden) {
        const payment = await request(app).get(`/api/v1/payments/${member.payment.id}`).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(payment.status).toBe(404);
        const invoice = await request(app).get(`/api/v1/invoices/${member.invoice.id}`).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(invoice.status).toBe(404);
        const beforePrint = await h.tenant1.models.Payment.findByPk(member.payment.id);
        const printed = await request(app).post(`/api/v1/payments/${member.payment.id}/printed`).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(printed.status).toBe(404);
        const afterPrint = await h.tenant1.models.Payment.findByPk(member.payment.id);
        expect(afterPrint.printedAt).toEqual(beforePrint.printedAt);
        const action = await request(app).post(`/api/v1/payments/${member.payment.id}/action`).send({ action: 'verify' }).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(action.status).toBe(404);
        const cancel = await request(app).post(`/api/v1/payments/${member.payment.id}/refund`).set('Idempotency-Key', uuid()).send({ amount: 1, reason: 'scope test' }).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(cancel.status).toBe(404);
      }
      for (const status of ['DRAFT', 'ISSUED', 'PAID', 'OVERDUE', 'CANCELLED']) {
        const invoices = await request(app).get(`/api/v1/invoices?branchId=${branch.id}&status=${status}&limit=100`).set('Authorization', `Bearer ${actor.token}`).set('X-Organization-Id', organizationId);
        expect(invoices.status).toBe(200);
        expect(invoices.body.pagination.total).toBe(invoices.body.data.invoices.length);
        const hiddenInvoiceIds = hidden.map(([, member]) => member.invoice.id);
        expect(invoices.body.data.invoices.filter((invoice) => hiddenInvoiceIds.includes(invoice.id)).map((invoice) => invoice.id)).toEqual([]);
        if (status === 'PAID') {
          const seededVisibleInvoiceIds = visible.map(([, member]) => member.invoice.id);
          expect(invoices.body.data.invoices.map((invoice) => invoice.id)).toEqual(expect.arrayContaining(seededVisibleInvoiceIds));
        }
      }
    }
    const owner = await request(app).get(`/api/v1/payments?branchId=${branch.id}&limit=100`).set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', organizationId);
    expect(owner.status).toBe(200);
    expect(owner.body.data.payments.map((payment) => payment.id)).toEqual(expect.arrayContaining(
      Object.values(members).map((member) => member.payment.id),
    ));
  });

  test('owner can record receipt print for an out-of-scope member', async () => {
    const male = members.amir.payment;
    const printed = await request(app).post(`/api/v1/payments/${male.id}/printed`).set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', organizationId);
    expect(printed.status).toBe(200);
    expect((await h.tenant1.models.Payment.findByPk(male.id)).printedAt).toBeTruthy();
  });

  test('ledger close approval refuses a day containing out-of-scope collections', async () => {
    const day = addDays(computeBusinessDate(new Date(), branch.timezone), -1);
    const ledgerDay = await h.tenant1.models.LedgerDay.findOne({ where: { branchId: branch.id, businessDate: day } });
    const response = await request(app).post('/api/v1/actions/ledger.close').send({ branchId: branch.id, ledgerDayId: ledgerDay.id })
      .set('Authorization', `Bearer ${staff.token}`).set('X-Organization-Id', organizationId);
    expect(response.body.code).toBe('ledger_scope_mixed_day');
  });

  test('ledger totals, entries, and open days exclude out-of-scope collections; owner remains unfiltered', async () => {
    const today = computeBusinessDate(new Date(), branch.timezone);
    const outOfScopeOnlyDay = addDays(today, -2);
    const staffToday = await request(app).get(`/api/v1/ledger/today?branchId=${branch.id}`).set('Authorization', `Bearer ${staff.token}`).set('X-Organization-Id', organizationId);
    expect(staffToday.status).toBe(200);
    expect(Number(staffToday.body.data.totals.expected)).toBe(100);
    expect(Number(staffToday.body.data.totals.verified)).toBe(100);
    const entries = await request(app).get(`/api/v1/ledger/entries?branchId=${branch.id}&from=${today}&to=${today}&limit=100`).set('Authorization', `Bearer ${staff.token}`).set('X-Organization-Id', organizationId);
    expect(entries.status).toBe(200);
    expect(entries.body.data.entries.every((entry) => entry.userId === members['amir-haidertest'].user.id)).toBe(true);
    const openDays = await request(app).get(`/api/v1/ledger/open-days?branchId=${branch.id}`).set('Authorization', `Bearer ${staff.token}`).set('X-Organization-Id', organizationId);
    expect(openDays.status).toBe(200);
    expect(openDays.body.data.days.map((day) => day.businessDate)).not.toContain(outOfScopeOnlyDay);
    const ownerToday = await request(app).get(`/api/v1/ledger/today?branchId=${branch.id}`).set('Authorization', `Bearer ${personas.owner.token}`).set('X-Organization-Id', organizationId);
    expect(ownerToday.status).toBe(200);
    expect(Number(ownerToday.body.data.totals.expected)).toBe(300);
  });
});
