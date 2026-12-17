/** NEW-434 device contract: family members keep the existing per-person device identity and branch scope. */
const { createWorld, day } = require('../harness/zkteco-world');

let world;
beforeAll(async () => { world = await createWorld(); });
afterAll(async () => { await world?.settled(); await require('../harness').teardownTestDatabases(); });

const FACE_ONLY = 'DeviceType=acc,~DeviceName=Family Door,FirmVer=SIM,PushVersion=3.1.2,MaxPackageSize=2048000,'
  + 'MultiBioDataSupport=0:0:0:0:0:0:0:0:0:1:0,MultiBioPhotoSupport=0:0:0:0:0:0:0:0:0:1:0,MultiBioVersion=0:0:0:0:0:0:0:0:0:40.1:0,DateFmtFunOn=0';

test('each family subscription authorizes only its own member PIN at its branch', async () => {
  const gym = await world.gym(world.db1);
  const branch = await world.branch(world.db1, { businessId: gym.id });
  const otherGym = await world.gym(world.db1);
  const otherBranch = await world.branch(world.db1, { businessId: otherGym.id });
  const door = await world.device(world.db1, { branch, registryBody: FACE_ONLY });
  const otherDoor = await world.device(world.db1, { branch: otherBranch, registryBody: FACE_ONLY });
  const payer = await world.member('Family Payer');
  const second = await world.member('Family Member Two');
  const inactive = await world.member('Family Member Pending');
  const payerSub = await world.subscribe(world.db1, { user: payer, branch, start: -2, end: 20 });
  const secondSub = await world.subscribe(world.db1, { user: second, branch, start: -2, end: 20 });
  const plan = await world.plan(world.db1, branch);
  const pendingSub = await world.db1.models.MemberSubscription.create({
    userId: inactive.id, branchId: branch.id, membershipPlanId: plan.id, startDate: day(-2), endDate: day(20), status: 'PENDING',
  });
  const familyPlan = await world.db1.models.FamilyMembershipPlan.create({
    branchId: branch.id, pricingOptionId: '33333333-3333-4333-8333-333333333333', name: 'Two Person', capacity: 3,
    minMembers: 2, maxMembers: 3, pricingMethod: 'PRIMARY_PLUS_PER_ADDITIONAL', pricingRules: [], status: 'ACTIVE',
  });
  const family = await world.db1.models.FamilySubscription.create({
    branchId: branch.id, familyPlanId: familyPlan.id, primaryUserId: payer.id, payerUserId: payer.id,
    status: 'ACTIVE', priceSnapshot: {},
  });
  await world.db1.models.FamilyMember.bulkCreate([
    { familySubscriptionId: family.id, branchId: branch.id, slotNumber: 1, userId: payer.id, relationship: 'SELF', state: 'ACTIVE', memberSubscriptionId: payerSub.id },
    { familySubscriptionId: family.id, branchId: branch.id, slotNumber: 2, userId: second.id, relationship: 'CHILD', state: 'ACTIVE', memberSubscriptionId: secondSub.id },
    { familySubscriptionId: family.id, branchId: branch.id, slotNumber: 3, userId: inactive.id, relationship: 'CHILD', state: 'ACCEPTED', memberSubscriptionId: pendingSub.id },
  ]);

  await world.settled();
  await door.sim.drain();
  await otherDoor.sim.drain();
  const payerPin = await world.pinOf(world.db1, payer.id);
  const secondPin = await world.pinOf(world.db1, second.id);
  expect(payerPin).toBeTruthy();
  expect(secondPin).toBeTruthy();
  expect(secondPin).not.toBe(payerPin);
  expect(door.sim.holds(payerPin).user).not.toBeNull();
  expect(door.sim.holds(secondPin).user).not.toBeNull();
  expect(otherDoor.sim.holds(payerPin).user).toBeNull();
  expect(otherDoor.sim.holds(secondPin).user).toBeNull();

  const sync = require('../../src/services/devices/device-sync.service');
  const inactiveDesired = await sync.desiredFor(world.db1, { id: door.id, branch_id: branch.id, branch_gym_id: gym.id }, [inactive.id]);
  expect(inactiveDesired.get(inactive.id)).toMatchObject({ desired: false, reason: 'no_valid_package' });
  expect(door.sim.holds(await world.pinOf(world.db1, inactive.id)).user).toBeNull();
});
