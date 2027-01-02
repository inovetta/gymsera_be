/**
 * Device sync is scoped to the device's own branch (docs/changes/DEVICE-SYNC-BRANCH-SCOPE.md).
 *
 * Production bug: a tenant with two branches of one organization ("1.0" and "2.0"), each with its own door.
 * When the door of 2.0 was added, every member of 1.0 was queued for it. The desired-state query took the
 * subscriptions of EVERY branch of the organization (device-sync.service#desiredFor, `sameOrg`).
 *
 * The rule under test: a member is desired on device D (branch B) only through an ACTIVE, verified subscription
 * that is bound to B, or as staff of B with door access. A subscription bound to another branch never covers B,
 * whatever its plan (a gym-wide plan is only "sellable at any branch"). A member with a subscription at each
 * branch is on both doors. A member with no subscription, or with only a profile, is on none.
 *
 * Paths: device creation and first sync, real-time events, the sweep, the nightly audit, manual push
 * (member push, Push to branch, Sync now), the scan of a member at the wrong door, the unlinked-users link and
 * the import matching. Each asserts what the DEVICE holds and what is QUEUED, not only what a function returns.
 */
const { v4: uuidv4 } = require('uuid');
const { createWorld, day, localNow } = require('../harness/zkteco-world');
const { asPersona } = require('../harness');
const sync = require('../../src/services/devices/device-sync.service');
const jobs = require('../../src/jobs/device-jobs');

const REG = 'DeviceType=acc,~DeviceName=SpeedFace Sim,FirmVer=SIM,PushVersion=3.1.2,MaxPackageSize=2048000,~MaxUserCount=1000,' +
  'MultiBioDataSupport=0:0:0:0:0:0:0:0:0:1:0,MultiBioPhotoSupport=0:0:0:0:0:0:0:0:0:1:0,MultiBioVersion=0:0:0:0:0:0:0:0:0:40.1:0,DateFmtFunOn=0';

let w;
beforeAll(async () => { w = await createWorld(); }, 120000);
afterAll(async () => { await w.settled(); await require('../harness').teardownTestDatabases(); });

const owner = () => asPersona('owner');
const code = (res) => res.body.error?.code || res.body.code;
const sorted = (ids) => [...ids].sort();

/** A subscription on a GYM-WIDE plan (plan.branchId null), bound to `branch` where it was sold. */
async function gymWideSub(db, { user, branch }) {
  const plan = await db.models.MembershipPlan.create({
    id: uuidv4(), businessId: branch.businessId, branchId: null, name: 'Gym-wide monthly', durationType: 'MONTHLY', durationValue: 1, price: 1000, status: 'ACTIVE',
  });
  const sub = await db.models.MemberSubscription.create({
    userId: user.id, branchId: branch.id, membershipPlanId: plan.id, startDate: day(-10), endDate: day(20), status: 'ACTIVE', subscribedAt: new Date(),
  });
  await w.settled();
  return sub;
}

/**
 * One organization, two branches (1.0 and 2.0), members: A only at 1.0, B only at 2.0, C at both (two
 * subscriptions), F on a gym-wide plan sold at 1.0, D with no subscription (a profile only), S staff of 1.0.
 * devices: true → the door of 1.0 exists first, the door of 2.0 is added LAST (the production order).
 */
async function scene({ members = true, doors = true } = {}) {
  const org = await w.gym(w.db1);
  const b1 = await w.branch(w.db1, { businessId: org.id, name: 'Inovetta fitness 1.0' });
  const b2 = await w.branch(w.db1, { businessId: org.id, name: 'Inovetta Fitness 2.0' });
  const s = { org, b1, b2, m: {} };
  s.m.A = await w.member('Member Of One');
  s.m.B = await w.member('Member Of Two');
  s.m.C = await w.member('Member Of Both');
  s.m.D = await w.member('No Subscription');
  s.m.F = await w.member('Gym Wide Plan');
  s.m.G = await w.member('Lapsed Member Of Two'); // an EXPIRED subscription at 2.0: of the branch, not on its door, no PIN
  await w.db1.models.MemberProfile.create({ id: uuidv4(), userId: s.m.D.id }).catch(() => null);
  const make = async () => {
    await w.subscribe(w.db1, { user: s.m.A, branch: b1 });
    await w.subscribe(w.db1, { user: s.m.B, branch: b2 });
    await w.subscribe(w.db1, { user: s.m.C, branch: b1 });
    await w.subscribe(w.db1, { user: s.m.C, branch: b2 });
    await gymWideSub(w.db1, { user: s.m.F, branch: b1 });
    await w.subscribe(w.db1, { user: s.m.G, branch: b2, start: -60, end: -30, status: 'EXPIRED' });
  };
  if (members) await make();
  if (doors) {
    s.d1 = await w.device(w.db1, { branch: b1, registryBody: REG, name: 'Door 1.0' });
    s.d2 = await w.device(w.db1, { branch: b2, registryBody: REG, name: 'Door 2.0' });
  }
  s.make = make;
  return s;
}

const deviceRow = async (deviceId) => (await sync.devicesOf(w.db1, { deviceId }))[0];
const desiredIds = async (deviceId) => {
  const map = await sync.desiredFor(w.db1, await deviceRow(deviceId), null);
  return sorted([...map].filter(([, v]) => v.desired).map(([id]) => id));
};
const idsOf = (s, keys) => sorted(keys.map((k) => s.m[k].id));
/** Members whose PIN the simulated device holds. */
const onDevice = async (s, d) => {
  const out = [];
  for (const [k, u] of Object.entries(s.m)) {
    const pin = await w.pinOf(w.db1, u.id);
    if (pin && d.sim.holds(pin).user) out.push(s.m[k].id);
  }
  return sorted(out);
};
/** Members with a live queue or sync entry for the device (what would be sent). */
const queuedFor = async (deviceId) => sorted((await w.q(w.db1, 'SELECT DISTINCT member_id FROM device_commands WHERE device_id = ? AND status <> \'superseded\' AND member_id IS NOT NULL', [deviceId])).map((r) => r.member_id));
const wantedRows = async (deviceId) => sorted((await w.q(w.db1, 'SELECT member_id FROM device_member_sync WHERE device_id = ? AND desired = 1', [deviceId])).map((r) => r.member_id));

/** The state the bug left behind: a 1.0 member is on the 2.0 door (the device holds them, our row says in sync). */
async function plantOnDoor(s, key, d = s.d2, from = s.d1) {
  const u = s.m[key];
  const pin = await w.pinOf(w.db1, u.id);
  const [row] = await w.q(w.db1, 'SELECT * FROM device_member_sync WHERE device_id = ? AND member_id = ?', [from.id, u.id]);
  d.sim.seedUser({ pin, name: u.fullName });
  d.sim.auth.set(String(pin), { pin: String(pin), authorizetimezoneid: '1', authorizedoorid: '1' });
  await w.db1.sequelize.query('DELETE FROM device_member_sync WHERE device_id = ? AND member_id = ?', { replacements: [d.id, u.id] });
  await w.db1.sequelize.query('DELETE FROM device_commands WHERE device_id = ? AND member_id = ?', { replacements: [d.id, u.id] });
  await w.db1.sequelize.query(
    `INSERT INTO device_member_sync (device_id, member_id, pin, desired, desired_hash, desired_json, applied_hash, applied_json, state, created_at, updated_at)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, 'in_sync', NOW(), NOW())`,
    { replacements: [d.id, u.id, pin, row.desired_hash, row.desired_json, row.applied_hash, row.applied_json] }
  );
  return pin;
}

describe('1. a new device (creation and first sync): the production order', () => {
  let s;
  beforeAll(async () => { s = await scene(); });

  test('the desired set of each door is its own branch only', async () => {
    expect(await desiredIds(s.d1.id)).toEqual(idsOf(s, ['A', 'C', 'F']));
    expect(await desiredIds(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
  });

  test('the door of 2.0, added last, is queued only for 2.0 members (B, C); no 1.0 member is queued or sent', async () => {
    expect(await queuedFor(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
    expect(await wantedRows(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
  });

  test('the door of 1.0 holds A, C and F (gym-wide plan sold at 1.0) and not B', async () => {
    await s.d1.sim.drain();
    expect(await onDevice(s, s.d1)).toEqual(idsOf(s, ['A', 'C', 'F']));
  });

  test('the member with no subscription is on neither door and is never given a PIN for one', async () => {
    expect(await onDevice(s, s.d1)).not.toContain(s.m.D.id);
    expect(await onDevice(s, s.d2)).not.toContain(s.m.D.id);
    expect(await w.pinOf(w.db1, s.m.D.id)).toBeNull();
  });

  test('first contact of an existing device ("device_registered") queues the same set', async () => {
    const before = await wantedRows(s.d2.id);
    await sync.reconcileDevice(w.db1, s.d2.id, 'device_registered');
    expect(await wantedRows(s.d2.id)).toEqual(before);
    expect(await queuedFor(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
  });
});

describe('2. real-time events', () => {
  let s;
  beforeAll(async () => { s = await scene({ members: false }); });

  test('a subscription created at 1.0 reaches the door of 1.0 only; at 2.0 the door of 2.0 only; at both, both', async () => {
    await s.make();
    await s.d1.sim.drain();
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d1)).toEqual(idsOf(s, ['A', 'C', 'F']));
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
  });

  test('reconcileMember of a 1.0 member answers "unchanged" (nothing queued) for the 2.0 door', async () => {
    const res = await sync.reconcileMember(w.db1, s.m.A.id, 'test');
    expect(res[s.d2.id]).toBe('unchanged');
    expect(await queuedFor(s.d2.id)).not.toContain(s.m.A.id);
  });

  test('renewing a 1.0 subscription never touches the 2.0 door', async () => {
    const sub = await w.db1.models.MemberSubscription.findOne({ where: { userId: s.m.A.id } });
    await sub.update({ endDate: day(50) });
    await w.settled();
    expect(await queuedFor(s.d2.id)).not.toContain(s.m.A.id);
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d2)).not.toContain(s.m.A.id);
  });

  test('moving a subscription from 1.0 to 2.0 moves the member between the doors', async () => {
    const sub = await w.db1.models.MemberSubscription.findOne({ where: { userId: s.m.A.id } });
    await sub.update({ branchId: s.b2.id });
    await w.settled();
    await s.d1.sim.drain();
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d1)).not.toContain(s.m.A.id);
    expect(await onDevice(s, s.d2)).toContain(s.m.A.id);
  });

  test('cancelling the 2.0 subscription of C leaves C on the 1.0 door only', async () => {
    const sub = await w.db1.models.MemberSubscription.findOne({ where: { userId: s.m.C.id, branchId: s.b2.id } });
    await sub.update({ status: 'CANCELLED', cancelledAt: new Date() });
    await w.settled();
    await s.d1.sim.drain();
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d1)).toContain(s.m.C.id);
    expect(await onDevice(s, s.d2)).not.toContain(s.m.C.id);
  });
});

describe('3. the bad state already in production is cleaned by the existing reconcile, sweep and audit (removal commands only)', () => {
  const perPin = (texts) => texts.filter((t) => /^DATA DELETE/.test(t));

  test('Sync now (reconcileDevice) removes the 1.0 members from the 2.0 door with per-user deletes, never a wipe', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    const pinA = await plantOnDoor(s, 'A');
    const pinF = await plantOnDoor(s, 'F');
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['A', 'B', 'C', 'F']));
    const start = s.d2.sim.executed.length;
    await sync.reconcileDevice(w.db1, s.d2.id, 'manual_push', { priority: 1, retryFailed: true });
    await s.d2.sim.drain();
    const sent = s.d2.sim.executed.slice(start);
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
    expect(perPin(sent).length).toBeGreaterThan(0);
    for (const t of perPin(sent)) {
      expect(t).toMatch(new RegExp(`(Pin|PIN)=(${pinA}|${pinF})(\\s|$)`));
      expect(t).not.toMatch(/\*/);
    }
    expect(sent.some((t) => /DATA DELETE user\b(?!.*Pin=\d)/.test(t))).toBe(false);
    expect(await wantedRows(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
    // B and C were not touched.
    expect(sent.join('\n')).not.toMatch(new RegExp(`Pin=${await w.pinOf(w.db1, s.m.B.id)}\\b`));
  });

  test('the 15-minute sweep removes them too', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    await plantOnDoor(s, 'A');
    await jobs.syncTenant({ organizationId: w.ctx.tenant1.id, db: w.db1 }, new Date(Date.now() + 20 * 60000));
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
  });

  test('the full audit removes them even when our own row still says "desired" (a stale row is not trusted)', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    await plantOnDoor(s, 'A');
    const { auditId } = await jobs.requestAudit(w.db1, s.d2.id);
    await s.d2.sim.drain();
    const [audit] = await w.q(w.db1, 'SELECT * FROM device_audits WHERE id = ?', [auditId]);
    expect(audit.status).toBe('compared');
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
    expect(Number(audit.extra_count)).toBe(1);
  });

  test('a PIN on the 2.0 door with no sync row at all (never tracked) is removed by the audit as an extra', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    const pin = await plantOnDoor(s, 'A');
    await w.db1.sequelize.query('DELETE FROM device_member_sync WHERE device_id = ? AND member_id = ?', { replacements: [s.d2.id, s.m.A.id] });
    await jobs.requestAudit(w.db1, s.d2.id);
    await s.d2.sim.drain();
    await s.d2.sim.drain();
    expect(s.d2.sim.holds(pin).user).toBeNull();
  });
});

describe('4. manual push', () => {
  let s;
  beforeAll(async () => { s = await scene(); await s.d1.sim.drain(); await s.d2.sim.drain(); });

  test('member push of a 1.0 member to the 2.0 door is refused with a clear reason and queues nothing', async () => {
    const before = (await w.commands(w.db1, s.d2.id)).length;
    const res = await owner().post(`/host/members/${s.m.A.id}/device-push`, { deviceIds: [s.d2.id] });
    expect([200, 202, 409]).toContain(res.status);
    const devices = res.body.data?.devices || [];
    if (devices.length) expect(devices[0]).toMatchObject({ deviceId: s.d2.id, outcome: 'not_entitled', reason: 'other_branch' });
    else expect(code(res)).toBe('no_devices');
    expect((await w.commands(w.db1, s.d2.id)).length).toBe(before);
  });

  test('member push with no devices named targets only the member\'s own branch door', async () => {
    const res = await owner().post(`/host/members/${s.m.A.id}/device-push`, {});
    expect(res.status).toBe(202);
    expect(res.body.data.devices.map((d) => d.deviceId)).toEqual([s.d1.id]);
  });

  test('member push of C (both branches) reaches both doors', async () => {
    const res = await owner().post(`/host/members/${s.m.C.id}/device-push`, {});
    expect(res.status).toBe(202);
    expect(sorted(res.body.data.devices.map((d) => d.deviceId))).toEqual(sorted([s.d1.id, s.d2.id]));
  });

  test('"remove from device" for a 1.0 member planted on the 2.0 door is allowed (not entitled there)', async () => {
    const pin = await plantOnDoor(s, 'A');
    const res = await owner().post(`/host/members/${s.m.A.id}/device-remove`, { deviceIds: [s.d2.id] });
    expect(res.status).toBe(202);
    await s.d2.sim.drain();
    expect(s.d2.sim.holds(pin).user).toBeNull();
  });

  test('Push to branch 2.0 and Sync now on its door queue only 2.0 members', async () => {
    await plantOnDoor(s, 'F');
    const a = await owner().post(`/host/branches/${s.b2.id}/device-push`, {});
    expect(a.status).toBe(202);
    const b = await owner().post(`/host/devices/${s.d2.id}/sync`, { mode: 'quick' });
    expect(b.status).toBe(202);
    await s.d2.sim.drain();
    expect(await onDevice(s, s.d2)).toEqual(idsOf(s, ['B', 'C']));
    expect(await wantedRows(s.d2.id)).toEqual(idsOf(s, ['B', 'C']));
  });
});

describe('5. a member of 1.0 scans at the 2.0 door', () => {
  let s; let pin;
  beforeAll(async () => {
    s = await scene();
    await s.d1.sim.drain();
    await s.d2.sim.drain();
    pin = await plantOnDoor(s, 'A');
    // Our row is gone too (the state after a removal that never reached the device).
    await w.db1.sequelize.query('UPDATE device_member_sync SET state = \'removed\', desired = 0 WHERE device_id = ? AND member_id = ?', { replacements: [s.d2.id, s.m.A.id] });
  });

  test('the door opens (the device decided alone): the raw event is kept as granted, marked "not entitled here"', async () => {
    const r = await s.d2.sim.scan(pin, localNow());
    expect(r.event).toBe(0);
    const [ev] = await w.q(w.db1, 'SELECT * FROM device_access_events WHERE device_id = ? ORDER BY id DESC LIMIT 1', [s.d2.id]);
    expect(ev).toMatchObject({ result: 'granted', member_id: s.m.A.id, reason: 'not_entitled_here', attendance_note: 'not_entitled_here' });
    expect(ev.attendance_id).toBeNull();
  });

  test('no check-in is recorded at 2.0 (no attendance row, no visit counted), and the member is removed from the door', async () => {
    const logs = await w.q(w.db1, 'SELECT * FROM attendance_logs WHERE user_id = ?', [s.m.A.id]);
    expect(logs.filter((l) => l.branch_id === s.b2.id)).toEqual([]);
    const queued = await w.commands(w.db1, s.d2.id, 'member_id = ? AND status = \'queued\'', [s.m.A.id]);
    expect(queued.map((c) => c.kind)).toContain('user_delete');
    expect((await w.q(w.db1, 'SELECT kind FROM device_error_logs WHERE device_id = ?', [s.d2.id])).map((e) => e.kind)).toContain('granted_not_desired');
  });

  test('the same member at the 1.0 door is a normal check-in at 1.0', async () => {
    const pin1 = await w.pinOf(w.db1, s.m.A.id);
    await s.d1.sim.scan(pin1, localNow(1));
    const logs = await w.q(w.db1, 'SELECT * FROM attendance_logs WHERE user_id = ? AND branch_id = ?', [s.m.A.id, s.b1.id]);
    expect(logs.length).toBe(1);
    expect(logs[0].member_subscription_id).not.toBeNull();
  });

  test('a member of 2.0 at the 2.0 door is a normal check-in', async () => {
    const pinB = await w.pinOf(w.db1, s.m.B.id);
    await s.d2.sim.scan(pinB, localNow(2));
    const logs = await w.q(w.db1, 'SELECT * FROM attendance_logs WHERE user_id = ? AND branch_id = ?', [s.m.B.id, s.b2.id]);
    expect(logs.length).toBe(1);
  });
});

describe('6. unlinked device users and "Import existing users" match members of the device\'s own branch only', () => {
  let s;
  beforeAll(async () => { s = await scene(); await s.d2.sim.drain(); });

  test('linking an unlinked user of the 2.0 door to a 1.0 member is refused (404 member_not_found, the same answer as an unknown person)', async () => {
    await sync.noteUnlinked(w.db1, s.d2.id, { pin: '990001', source: 'scan' });
    const res = await owner().post(`/host/devices/${s.d2.id}/unlinked-users/990001/link`, { memberId: s.m.A.id });
    expect(res.status).toBe(404);
    expect(code(res)).toBe('member_not_found');
    expect(await w.pinOf(w.db1, s.m.A.id)).toBeTruthy(); // A's own PIN (from the 1.0 door) is unchanged
    expect(await w.q(w.db1, 'SELECT linked_member_id FROM device_unlinked_users WHERE device_id = ? AND pin = ?', [s.d2.id, '990001']))
      .toEqual([{ linked_member_id: null }]);
  });

  test('linking it to a member of 2.0 (here a lapsed one, who has no PIN yet) works', async () => {
    const ok = await owner().post(`/host/devices/${s.d2.id}/unlinked-users/990001/link`, { memberId: s.m.G.id });
    expect(ok.status).toBe(200);
    expect(await w.pinOf(w.db1, s.m.G.id)).toBe('990001');
  });

  test('a member with no subscription and no staff role at the branch cannot be linked either', async () => {
    await sync.noteUnlinked(w.db1, s.d2.id, { pin: '990002', source: 'scan' });
    const res = await owner().post(`/host/devices/${s.d2.id}/unlinked-users/990002/link`, { memberId: s.m.D.id });
    expect(res.status).toBe(404);
    expect(code(res)).toBe('member_not_found');
  });

  describe('import', () => {
    let imp; let door;
    beforeAll(async () => {
      door = await w.device(w.db1, { branch: s.b2, registryBody: REG, name: 'Imported 2.0 door', importFirst: true });
      door.sim.seedUser({ pin: 701, name: 'Device User One' });
      door.sim.seedUser({ pin: 702, name: 'Device User Two' });
      door.sim.seedUser({ pin: 703, name: 'Device User Three' });
      door.sim.seedUser({ pin: 704, name: 'Device User Four' });
      const start = await owner().post(`/host/devices/${door.id}/imports`, {});
      expect(start.status).toBe(202);
      imp = start.body.data.import.id;
      await door.sim.drain();
      await door.sim.drain();
    });

    test('matching a device user to a 1.0 member is refused; to a 2.0 member it works', async () => {
      const bad = await owner().put(`/host/devices/${door.id}/imports/${imp}/users/701`, { memberId: s.m.A.id });
      expect(bad.status).toBe(404);
      expect(code(bad)).toBe('member_not_found');
      const good = await owner().put(`/host/devices/${door.id}/imports/${imp}/users/701`, { memberId: s.m.B.id });
      expect(good.status).toBe(200);
    });

    test('the CSV mapping answers a 1.0 member exactly like an unknown one (member_not_found) and matches the 2.0 one', async () => {
      const unknown = uuidv4();
      const csv = `pin,member_id\n702,${s.m.A.id}\n703,${s.m.C.id}\n704,${unknown}\n`;
      const res = await owner().post(`/host/devices/${door.id}/imports/${imp}/mapping`, { csv });
      expect(res.status).toBe(200);
      expect(res.body.data.matched).toBe(1);
      const errs = res.body.data.errors.filter((e) => e.pin === '702' || e.pin === '704');
      expect(errs.map((e) => e.reason)).toEqual(['member_not_found', 'member_not_found']);
      // Same public shape for the other-branch person and the unknown one: only line and pin differ.
      expect(Object.keys(errs[0]).sort()).toEqual(Object.keys(errs[1]).sort());
      expect(JSON.stringify(res.body)).not.toMatch(/member_not_in_branch/);
    });
  });
});

// ── Review round 1 (a60fffe8 was NOT SAFE): one describe per finding ──────────────────────────────────────────────
const { utc } = require('../../src/services/devices/sql-time');
const sqlExec = (sql, rep = []) => w.db1.sequelize.query(sql, { replacements: utc(rep) });
const holdsPin = (d, pin) => Boolean(d.sim.holds(pin).user);

/** A member of 2.0 (B) and of 1.0 (A) plus an OUT door of 2.0, everything settled. */
async function sceneWithOutDoor() {
  const s = await scene();
  s.d2out = await w.device(w.db1, { branch: s.b2, registryBody: REG.replace('DateFmtFunOn=0', 'DateFmtFunOn=1'), direction: 'out', name: 'Exit 2.0' });
  await s.d1.sim.drain(); await s.d2.sim.drain(); await s.d2out.sim.drain();
  return s;
}

describe('R1. an OUT door\'s exit grace never lets a member of another branch be recorded', () => {
  let s; let pin;
  beforeAll(async () => {
    s = await sceneWithOutDoor();
    // A (1.0 only) sits on the 2.0 OUT door with a stale "desired" row: exactly the state the old rule left behind.
    pin = await plantOnDoor(s, 'A', s.d2out);
  });

  test('scan at the OUT door: the raw event is kept, no attendance, no visit, the alert is logged, the removal is queued (not held by the grace)', async () => {
    await s.d2out.sim.scan(pin, localNow());
    const [ev] = await w.q(w.db1, 'SELECT * FROM device_access_events WHERE device_id = ? ORDER BY id DESC LIMIT 1', [s.d2out.id]);
    expect(ev).toMatchObject({ result: 'granted', member_id: s.m.A.id, reason: 'not_entitled_here', attendance_note: 'not_entitled_here' });
    expect(ev.attendance_id).toBeNull();
    expect((await w.q(w.db1, 'SELECT id FROM attendance_logs WHERE user_id = ? AND branch_id = ?', [s.m.A.id, s.b2.id]))).toEqual([]);
    expect((await w.q(w.db1, 'SELECT kind FROM device_error_logs WHERE device_id = ?', [s.d2out.id])).map((e) => e.kind)).toContain('granted_not_desired');
    const row = await w.syncRow(w.db1, s.d2out.id, s.m.A.id);
    expect(row.undesired_since).toBeNull(); // no grace clock was started for them
    expect((await w.commands(w.db1, s.d2out.id, 'member_id = ? AND status = \'queued\'', [s.m.A.id])).map((c) => c.kind)).toContain('user_delete');
  });

  test('Sync now / the sweep removes a member of another branch from an OUT door at once (no exit grace for them)', async () => {
    const t = await sceneWithOutDoor();
    const p = await plantOnDoor(t, 'A', t.d2out);
    await sync.reconcileDevice(w.db1, t.d2out.id, 'sweep');
    await t.d2out.sim.drain();
    expect(holdsPin(t.d2out, p)).toBe(false);
  });

  test('the audit removes a member of another branch from an OUT door at once too', async () => {
    const t = await sceneWithOutDoor();
    const p = await plantOnDoor(t, 'A', t.d2out);
    await jobs.requestAudit(w.db1, t.d2out.id);
    await t.d2out.sim.drain(); await t.d2out.sim.drain();
    expect(holdsPin(t.d2out, p)).toBe(false);
  });
});

describe('R2. the audit fails closed when the rules cannot be checked', () => {
  test('device not loadable: the audit is marked incomplete, and nothing is kept or deleted from a stale desired = 1', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    const pin = await plantOnDoor(s, 'A');
    const { auditId } = await jobs.requestAudit(w.db1, s.d2.id);
    await sqlExec('INSERT IGNORE INTO device_audit_pins (audit_id, pin) VALUES (?, ?)', [auditId, pin]);
    await sqlExec('UPDATE access_device_details SET enabled = 0 WHERE id = ?', [s.d2.id]);
    const before = await w.syncRow(w.db1, s.d2.id, s.m.A.id);
    const res = await sync.compareAudit(w.db1, s.d2.id, auditId);
    expect(res.completed).toBe(false);
    const [audit] = await w.q(w.db1, 'SELECT status, report_json FROM device_audits WHERE id = ?', [auditId]);
    expect(audit.status).toBe('incomplete');
    expect(JSON.stringify(audit.report_json)).toMatch(/device_not_available/);
    const after = await w.syncRow(w.db1, s.d2.id, s.m.A.id);
    expect(after).toMatchObject({ desired: before.desired, state: before.state, desired_hash: before.desired_hash });
    expect(await w.commands(w.db1, s.d2.id, 'member_id = ? AND status = \'queued\' AND kind LIKE \'%delete\'', [s.m.A.id])).toEqual([]);
  });
});

describe('R3. the audit keeps the OUT exit grace for the branch\'s own members, and only for them', () => {
  test('a package that ended an hour ago: still on the OUT door of their own branch during the grace, removed after it', async () => {
    const s = await sceneWithOutDoor();
    const pin = await w.pinOf(w.db1, s.m.B.id);
    expect(holdsPin(s.d2out, pin)).toBe(true);
    // Ended (yesterday's end date), no hook fired: the audit is the first to notice.
    await sqlExec('UPDATE member_subscriptions SET end_date = ? WHERE user_id = ? AND branch_id = ?', [day(-1), s.m.B.id, s.b2.id]);
    await jobs.requestAudit(w.db1, s.d2out.id);
    await s.d2out.sim.drain(); await s.d2out.sim.drain();
    expect(holdsPin(s.d2out, pin)).toBe(true); // during the grace
    const row = await w.syncRow(w.db1, s.d2out.id, s.m.B.id);
    expect(row.undesired_since).toBeTruthy();
    // The IN door of the same branch does not keep them (no grace there).
    await sync.reconcileDevice(w.db1, s.d2.id, 'sweep');
    await s.d2.sim.drain();
    expect(holdsPin(s.d2, pin)).toBe(false);
    // Past the grace: removed by the next audit.
    await sqlExec('UPDATE device_member_sync SET undesired_since = ? WHERE device_id = ? AND member_id = ?', [new Date(Date.now() - 25 * 3600000), s.d2out.id, s.m.B.id]);
    await jobs.requestAudit(w.db1, s.d2out.id);
    await s.d2out.sim.drain(); await s.d2out.sim.drain();
    expect(holdsPin(s.d2out, pin)).toBe(false);
  });

  test('a member of another branch who ALSO has an ended package here is still the branch\'s own member during the grace', async () => {
    const s = await sceneWithOutDoor();
    const pin = await w.pinOf(w.db1, s.m.C.id); // C: valid at 1.0 and at 2.0
    expect(holdsPin(s.d2out, pin)).toBe(true);
    await sqlExec('UPDATE member_subscriptions SET end_date = ? WHERE user_id = ? AND branch_id = ?', [day(-1), s.m.C.id, s.b2.id]);
    await jobs.requestAudit(w.db1, s.d2out.id);
    await s.d2out.sim.drain(); await s.d2out.sim.drain();
    expect(holdsPin(s.d2out, pin)).toBe(true);
  });
});

describe('R4. a member who pays while a cleanup is queued is not left off the door', () => {
  async function onDoorWithSub() {
    const s = await scene({ members: false });
    const u = await w.member('Pays Today');
    const sub = await w.subscribe(w.db1, { user: u, branch: s.b2 });
    await s.d2.sim.drain();
    const pin = await w.pinOf(w.db1, u.id);
    expect(holdsPin(s.d2, pin)).toBe(true);
    return { s, u, sub, pin };
  }

  test('(a) the delete is IN FLIGHT (claimed, not yet answered) when the payment lands: the add follows the delete, the member ends on the device', async () => {
    const { s, sub, pin } = await onDoorWithSub();
    await sub.update({ status: 'CANCELLED' }); await w.settled();
    const claimed = await s.d2.sim.poll(); // the delete is now "sent"
    expect(claimed.commands.map((c) => c.text).join('\n')).toMatch(/DATA DELETE/);
    await sub.update({ status: 'ACTIVE' }); await w.settled(); // payment verified / activation
    const queued = await w.commands(w.db1, s.d2.id, 'member_id = ? AND status = \'queued\'', [sub.userId]);
    expect(queued.map((c) => c.kind)).toContain('user_upsert'); // an add after the delete, not a no-op
    // The device now executes the in-flight delete, then the add.
    const results = claimed.commands.map((c) => ({ id: c.id, returnCode: s.d2.sim.execute(c.text), cmd: c.text.split(' ').slice(0, 2).join(' ') }));
    await s.d2.sim.ack(results);
    await s.d2.sim.drain();
    expect(holdsPin(s.d2, pin)).toBe(true);
    const row = await w.syncRow(w.db1, s.d2.id, sub.userId);
    expect(row).toMatchObject({ state: 'in_sync', desired: 1 });
  });

  test('(b) the delete is queued, NOT yet sent, when the member becomes desired again (normal event): it is superseded and never sent', async () => {
    const { s, sub, pin } = await onDoorWithSub();
    await sub.update({ status: 'CANCELLED' }); await w.settled();
    const oldDeletes = await w.commands(w.db1, s.d2.id, 'member_id = ? AND kind = \'user_delete\'', [sub.userId]);
    expect(oldDeletes.length).toBe(1);
    await sub.update({ status: 'ACTIVE' }); await w.settled();
    const start = s.d2.sim.executed.length;
    await s.d2.sim.drain();
    expect((await w.commands(w.db1, s.d2.id, 'id = ?', [oldDeletes[0].id]))[0].status).toBe('superseded');
    expect(s.d2.sim.executed.slice(start).filter((t) => /DATA DELETE/.test(t) && t.includes(`Pin=${pin}`))).toEqual([]);
    expect(holdsPin(s.d2, pin)).toBe(true);
  });

  test('(c) the delete is claimed BEFORE any event re-planned the member (payment written, its reconcile not yet run): withdrawn at claim time, member re-planned and kept', async () => {
    const { s, sub, pin } = await onDoorWithSub();
    await sub.update({ status: 'CANCELLED' }); await w.settled();
    const queuedDelete = (await w.commands(w.db1, s.d2.id, 'member_id = ? AND kind = \'user_delete\' AND status = \'queued\'', [sub.userId]))[0];
    expect(queuedDelete).toBeTruthy();
    // The payment is in the database but no reconcile has run (no hook): the queued delete is still the pair's batch.
    await sqlExec('UPDATE member_subscriptions SET status = \'ACTIVE\' WHERE id = ?', [sub.id]);
    const start = s.d2.sim.executed.length;
    await s.d2.sim.drain(); await s.d2.sim.drain();
    expect((await w.commands(w.db1, s.d2.id, 'id = ?', [queuedDelete.id]))[0].status).toBe('superseded');
    expect(s.d2.sim.executed.slice(start).filter((t) => /DATA DELETE user\b/.test(t) && t.includes(`Pin=${pin}`))).toEqual([]);
    expect(holdsPin(s.d2, pin)).toBe(true);
    expect(await w.syncRow(w.db1, s.d2.id, sub.userId)).toMatchObject({ state: 'in_sync', desired: 1 });
  });
});

describe('R7. test gaps: the alert, and the member with no valid package anywhere', () => {
  test('(a) a granted-not-desired scan of a member of another branch raises DEVICE_GRANTED_NOT_DESIRED in the alert job', async () => {
    const s = await scene();
    await s.d1.sim.drain(); await s.d2.sim.drain();
    const pin = await plantOnDoor(s, 'A');
    await s.d2.sim.scan(pin, localNow());
    const alerts = require('../../src/services/alert.service');
    const spy = jest.spyOn(alerts, 'raise').mockResolvedValue(undefined);
    try {
      await jobs.runWatchdog();
      const call = spy.mock.calls.find(([type]) => type === 'DEVICE_GRANTED_NOT_DESIRED');
      expect(call).toBeTruthy();
      expect(call[1].deviceIds).toContain(s.d2.id);
    } finally { spy.mockRestore(); }
  });

  test('(b) a member with no valid package ANYWHERE keeps the old behaviour at the door: reason no_valid_package, not "not entitled here"', async () => {
    const s = await scene();
    await s.d2.sim.drain();
    const identity = require('../../src/services/devices/device-identity.service');
    await identity.ensurePin(w.db1, s.m.G.id); // G: an EXPIRED package at 2.0 only
    const pin = await w.pinOf(w.db1, s.m.G.id);
    s.d2.sim.seedUser({ pin, name: s.m.G.fullName });
    const want = (await sync.desiredFor(w.db1, await deviceRow(s.d2.id), [s.m.G.id])).get(s.m.G.id);
    expect(want).toMatchObject({ desired: false, reason: 'no_valid_package' });
    await s.d2.sim.scan(pin, localNow());
    const [ev] = await w.q(w.db1, 'SELECT * FROM device_access_events WHERE device_id = ? ORDER BY id DESC LIMIT 1', [s.d2.id]);
    expect(ev.member_id).toBe(s.m.G.id);
    expect(ev.reason).not.toBe('not_entitled_here');
    expect(ev.attendance_note).not.toBe('not_entitled_here');
    expect((await w.q(w.db1, 'SELECT kind FROM device_error_logs WHERE device_id = ?', [s.d2.id])).map((e) => e.kind)).toContain('granted_not_desired');
  });
});
