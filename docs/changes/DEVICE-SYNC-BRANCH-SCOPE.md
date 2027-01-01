# DEVICE-SYNC-BRANCH-SCOPE: a door gets its own branch's members only

## Problem (production, tenant with branches "1.0" and "2.0", one door each)
When the door of 2.0 was added, every member of 1.0 was queued for it. A 1.0 member could be let in at the 2.0 door.

## Root cause
`device-sync.service.js#desiredFor` built `sameOrg` (every branch with the same `business_id`) and selected
subscriptions `WHERE branch_id IN (sameOrg)`. It copied the QR check-in rule ("the subscription's branch, or another
branch of the same organization"). Every path that decides who is on a door goes through `desiredFor`: device creation
and first contact (`reconcileDeviceSoon` → `reconcileDevice`), real-time events (`reconcileMember`), the sweep, the
audit, manual push, the import preview. So all of them were wrong. `device_member_sync` is keyed
(device_id, member_id) and was correct; it only stored what `desiredFor` said.
Side paths with the same wrong filter: `device-push.service#memberTargets` and `#memberDeviceStatus` (prefilter by
organization), `attendance.service#deviceScan` (linked a visit to a sibling branch's subscription), and the unlinked-user
link and import matching (`assertMember` was tenant-wide).

There is no "list of covered branches" on a plan or subscription. A subscription has one `branch_id` (NOT NULL); a plan
has `branch_id` NULL (gym-wide = sellable anywhere) or one branch. A gym-wide plan therefore does NOT give access at
other branches; the subscription is bound to the branch it was sold at.

## The rule
A member is desired on device D (branch B) only through
- an ACTIVE, payment-verified, started, unfrozen, unexpired subscription whose `branch_id` = B
  (`sync-rules#coversDeviceBranch`; no branch = covers nothing), or
- staff of B with door access (unchanged).
A member with an active subscription at each branch is on both doors. A member with no subscription (profile only) is on
none. A member valid only at another branch gets the reason `other_branch` (not `no_valid_package`).
Explicit multi-branch plans do not exist in the data model; if wanted they need a product decision and a migration.

## Paths fixed
| Path | Before | Now |
|---|---|---|
| device created / first contact / moved | all members of the organization | own branch only |
| real-time events, sweep, Sync now, Push to branch | same | own branch only |
| full audit | trusted a stored `desired = 1`; a wrongly placed member stayed | re-checks the rules; removes the member |
| member push (named device) | pushed | `not_entitled`, reason `other_branch`, nothing queued |
| member push (no device named), member device screen | listed every device of the organization | own branch devices |
| scan at the wrong door | granted, check-in recorded at that branch | see below |
| unlinked users link, import matching (one by one and CSV) | any member of the tenant | members of the device's branch only: 422 `member_not_in_branch` (CSV line reason `member_not_in_branch`) |
A "member of the branch" = a subscription of any status at that branch, or a staff row there.

## A 1.0 member scans at the 2.0 door
The door decides alone, so it opens and the raw event is stored as `result = granted`. Before: the server removed the member
(`granted_not_desired`) but still recorded a CHECK_IN at 2.0, linked to their 1.0 subscription. Now: the event keeps `granted`,
gets `reason = not_entitled_here` and `attendance_note = not_entitled_here`, no attendance row and no visit counted, the member
is removed from that door, and the `granted_not_desired` alert still fires. Someone with no package anywhere keeps the old
behaviour (recorded, as the spec says a door-opened scan is never refused). `deviceScan` now links only the subscription of
the scanning door's own branch. The QR scan rule (`subscriptionCoversBranch`, same organization) is NOT changed here.

## Operator cleanup after deployment (no wipe is used)
Open the 2.0 device in the CMS and click **Sync now**. The reconcile sees each 1.0 member as not desired and queues, per
member, the normal removal commands (`DATA DELETE biodata/biophoto/userauthorize/user` with that member's PIN). Nothing like
`DATA DELETE user *` is sent. The device takes them on its next poll (a few seconds); a few dozen members take about a minute
once the device is online. **Full audit** does the same from what the device really holds (also catches members the server
no longer tracks) and is ready in 1 to 3 minutes. Without any click the 15-minute sweep does it too. Device administrators
are never removed. Check: the device's members tab shows only 2.0 members; `granted_not_desired` stops.

## Tests
`tests/integration/zkteco-branch-scope.test.js` (28; 23 red on `3364298b`). Two existing tests encoded the old rule and were
updated: `zkteco-p2-sync-engine` (a sibling branch's door no longer holds the member) and `zkteco-p3-engine` (the linked
member now has a lapsed subscription at the branch).
