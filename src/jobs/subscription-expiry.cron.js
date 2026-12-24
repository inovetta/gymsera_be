/**
 * subscription-expiry.cron.js
 *
 * Runs daily at 01:00 AM server time.
 *
 * Platform-level:
 *   1. Find TenantSubscriptions expiring in 2 days → send warning email to gym host
 *   2. Find TenantSubscriptions whose endDate < today and still ACTIVE → mark EXPIRED,
 *      auto-suspend the Tenant, hide GymListing, send suspension email
 *
 * Per-tenant (member subscriptions):
 *   1. Find ACTIVE MemberSubscriptions whose endDate < today → mark EXPIRED
 *   2. Sync platform UserGymMembership index
 *   3. Find expiring-soon member subscriptions → queue SUBSCRIPTION_EXPIRING_SOON email
 */
const { Op, QueryTypes } = require('sequelize');
const { likeStartsWith } = require('../utils/sql-like');
const TenantDbManager       = require('../database/TenantDbManager');

const recoverStaleExpiredFamilySubscriptions = async (tenantDb, refresh = null) => {
  const staleRows = await tenantDb.sequelize.query(
    `SELECT DISTINCT ms.id
       FROM member_subscriptions AS ms
       INNER JOIN family_members AS fm ON fm.member_subscription_id = ms.id
       INNER JOIN family_subscriptions AS fs ON fs.id = fm.family_subscription_id
      WHERE ms.status = 'EXPIRED'
        AND fm.state NOT IN ('REMOVED', 'REPLACED')
        AND fs.status IN ('ACTIVE', 'FROZEN')
      ORDER BY ms.id ASC
      LIMIT 500`,
    { type: QueryTypes.SELECT },
  );
  const refreshFamily = refresh || ((subscriptionId) => require('../services/family-lifecycle.service')
    .refreshFamilyStateForSubscription(tenantDb, subscriptionId));
  for (const stale of staleRows) {
    try {
      await refreshFamily(stale.id);
    } catch (error) {
      console.warn(`[Cron] Could not refresh expired family state for tenant ${tenantDb.organizationId || 'unknown'}; next run will retry.`);
    }
  }
  return staleRows.length;
};
const { sequelize: platformSequelize } = require('../database/platform');
const { UserGymMembership, User, Tenant, TenantSubscription, GymListing, PlatformPackage } = require('../models/platform');
const notificationsService = require('../services/notifications.service');
const { SubscriptionStatus } = require('../constants/subscription-status');
const emailService = require('../services/email.service');
const subscriptionQuotaService = require('../services/subscription-quota.service');
const { PAY_LATER_ID_PREFIX, expirePayLaterGrace } = require('../services/subscription-migration.service');
const { safeRedisDel } = require('../config/redis.config');
const { withDistributedLock } = require('../utils/distributed-lock');
const { activatedWhere } = require('../services/membership-eligibility.service');

const EXPIRY_CRON = '0 1 * * *'; // 01:00 every day
const { EXPIRING_SOON_DAYS } = require('../utils/membership-status.utils');
const WARNING_DAYS = EXPIRING_SOON_DAYS; // NEW-244: the same window the host lists show as "Expiring"

/**
 * Process one tenant's member_subscriptions table.
 * @param {string} organizationId
 * @param {{ sequelize, models }} tenantDb
 */
const _processTenant = async (organizationId, tenantDb) => {
  const { MemberSubscription, Branch } = tenantDb.models;
  const { computeBusinessDate } = require('../services/ledger.service');

  try {
    const serviceExpiry = await require('./service-expiry.job').runServiceExpiry(tenantDb);
    if (serviceExpiry.expired || serviceExpiry.warned) {
      console.log(`[Cron] Tenant ${organizationId}: ${serviceExpiry.expired} service purchase(s) expired, ${serviceExpiry.warned} warning(s) sent`);
    }
  } catch (err) {
    console.error(`[Cron] Tenant ${organizationId}: service expiry failed:`, err.message);
  }

  // ── 0. Member pending payments past their deadline → EXPIRED (PAY-08) ──────
  const paymentService = require('../services/payment.service');
  if (paymentService.isMemberPaymentExpiryEnabled()) {
    try {
      const exp = await paymentService.expireStalePendingPayments(tenantDb);
      if (exp.expired > 0) {
        console.log(`[Cron] Tenant ${organizationId}: ${exp.expired} pending payment(s) expired, ${exp.membershipsCancelled} unpaid membership(s) cancelled`);
      }
    } catch (err) {
      console.error(`[Cron] Tenant ${organizationId}: pending payment expiry failed:`, err.message);
    }
  }

  // Load all branches to map their timezones (spec §12.3, FLOW-06)
  const branches = await Branch.findAll({ attributes: ['id', 'timezone'] }).catch(() => []);
  const defaultTz = 'Asia/Karachi';
  const tzToBranchIds = new Map();
  tzToBranchIds.set(defaultTz, [null]);

  for (const b of branches) {
    const tz = b.timezone || defaultTz;
    if (!tzToBranchIds.has(tz)) tzToBranchIds.set(tz, []);
    tzToBranchIds.get(tz).push(b.id);
  }

  for (const [tz, branchIds] of tzToBranchIds.entries()) {
    const todayInTz = computeBusinessDate(new Date(), tz);
    // Retry family refreshes left stale after a previous run changed member rows to EXPIRED.
    await recoverStaleExpiredFamilySubscriptions(tenantDb);
    const branchCondition = branchIds.includes(null)
      ? { [Op.or]: [{ branchId: { [Op.in]: branchIds.filter(Boolean) } }, { branchId: null }] }
      : { branchId: { [Op.in]: branchIds } };

    // ── 1. Expire overdue ACTIVE subscriptions in this branch timezone ──────────
    const overdueSubs = await MemberSubscription.findAll({
      where: {
        status: SubscriptionStatus.ACTIVE,
        activatedAt: { [Op.ne]: null },
        endDate: { [Op.lt]: todayInTz },
        ...branchCondition,
      },
      attributes: ['id'],
    });

    if (overdueSubs.length > 0) {
      const subIds = overdueSubs.map((s) => s.id);
      await MemberSubscription.update(
        { status: SubscriptionStatus.EXPIRED },
        { where: { id: { [Op.in]: subIds } } }
      );
      await UserGymMembership.update(
        { status: SubscriptionStatus.EXPIRED },
        { where: { subscriptionId: { [Op.in]: subIds } } }
      );
      for (const sub of overdueSubs) {
        try {
          await require('../services/family-lifecycle.service').refreshFamilyStateForSubscription(tenantDb, sub.id);
        } catch (error) {
          console.warn(`[Cron] Family state refresh failed for an expired subscription in tenant ${organizationId}; next run will retry.`);
        }
      }
      console.log(`[Cron] Tenant ${organizationId} (${tz}): expired ${subIds.length} subscription(s)`);
    }

    // NEW-429: an approved future freeze becomes FROZEN on its first local day.
    // Device reconciliation already excludes freezeFrom..freezeTo while ACTIVE;
    // this state transition keeps attendance and subscription APIs aligned.
    const startingFreezes = await MemberSubscription.findAll({
      where: { status: SubscriptionStatus.ACTIVE, activatedAt: { [Op.ne]: null }, freezeFrom: { [Op.lte]: todayInTz }, freezeTo: { [Op.gte]: todayInTz }, ...branchCondition },
    });
    for (const sub of startingFreezes) {
      await sub.update({ status: SubscriptionStatus.FROZEN });
      await UserGymMembership.update({ status: SubscriptionStatus.FROZEN, endDate: sub.endDate }, { where: { subscriptionId: sub.id } });
      const freeze = await tenantDb.models.MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: 'APPROVED' }, order: [['createdAt', 'DESC']] });
      await require('../services/membership-lifecycle.service').addStatus(tenantDb, sub.id, 'freeze_started', 'Membership freeze started', 'Your approved membership freeze has started.', `/traveler/subscriptions/${sub.id}`, 'freeze_started', { freezeRequestId: freeze?.id || null });
      await require('../services/family-lifecycle.service').refreshFamilyStateForSubscription(tenantDb, sub.id);
      const familyLink = await require('../services/family-lifecycle.service').familyForSubscription(tenantDb.models, sub.id);
      if (familyLink) await require('../services/family-notifications.service').notifyFamilyEvent(tenantDb, familyLink.family.id, 'family_member_frozen', {
        familyMemberId: familyLink.member.id, memberSubscriptionId: sub.id,
      });
    }

    // ── 2. Unfreeze / transition elapsed FROZEN subscriptions (FLOW-06) ────────
    const elapsedFrozen = await MemberSubscription.findAll({
      where: {
        status: SubscriptionStatus.FROZEN,
        ...activatedWhere(),
        freezeTo: { [Op.lt]: todayInTz },
        ...branchCondition,
      },
    });

    for (const sub of elapsedFrozen) {
      const nextStatus = sub.endDate < todayInTz ? SubscriptionStatus.EXPIRED : SubscriptionStatus.ACTIVE;
      const freeze = await tenantDb.models.MembershipFreeze.findOne({ where: { subscriptionId: sub.id, status: 'APPROVED' }, order: [['createdAt', 'DESC']] });
      if (freeze) await freeze.update({ status: 'COMPLETED', actualDays: freeze.approvedDays, reviewedAt: freeze.reviewedAt || new Date() });
      await sub.update({
        status: nextStatus,
        freezeFrom: null,
        freezeTo: null,
      });
      await UserGymMembership.update(
        { status: nextStatus, endDate: sub.endDate },
        { where: { subscriptionId: sub.id } }
      );
      await require('../services/membership-lifecycle.service').addStatus(tenantDb, sub.id, 'freeze_ended', 'Membership freeze ended', 'Your membership freeze has ended and access is available again.', `/traveler/subscriptions/${sub.id}`, 'freeze_ended', { freezeRequestId: freeze?.id || null });
      await require('../services/family-lifecycle.service').refreshFamilyStateForSubscription(tenantDb, sub.id);
      console.log(`[Cron] Tenant ${organizationId} (${tz}): unfroze subscription ${sub.id} -> ${nextStatus}`);
    }

    // ── 3. Queue expiry-warning notifications (3-day window) ──────────────────
    const warningDateStr = computeBusinessDate(
      new Date(Date.now() + WARNING_DAYS * 86400000),
      tz
    );

    const expiringSoon = await MemberSubscription.findAll({
      where: {
        status: SubscriptionStatus.ACTIVE,
        ...activatedWhere(),
        endDate: { [Op.between]: [todayInTz, warningDateStr] },
        ...branchCondition,
      },
    });

    for (const sub of expiringSoon) {
      const [claimed] = await MemberSubscription.update({ expiryWarningEndDate: sub.endDate }, {
        where: { id: sub.id, [Op.or]: [{ expiryWarningEndDate: null }, { expiryWarningEndDate: { [Op.ne]: sub.endDate } }] },
      });
      if (!claimed) continue;
      // Load user from platform DB to get email
      const user = await User.findByPk(sub.userId, {
        attributes: ['id', 'email', 'fullName'],
      });
      if (!user) continue;

      // Get gym name from platform index
      const index = await UserGymMembership.findOne({
        where: { subscriptionId: sub.id },
        attributes: ['businessName'],
      });

      const businessName = index?.businessName || 'your gym';

      // 1. In-app notification, WebSocket broadcast, and FCM push
      await notificationsService.createNotification({
        userId: user.id,
        role: 'traveler',
        type: 'expiry',
        title: 'Plan Expiring Soon',
        message: `Your membership at ${businessName} expires on ${sub.endDate}. Renew now!`,
        deepLink: '/traveler/subscriptions',
        metadataJson: {
          event: 'subscription_expiring_soon',
          subscriptionId: sub.id,
          businessName,
          endDate: sub.endDate,
        },
      }).catch((notifErr) => {
        console.warn('[Notification Error] Failed to create SUBSCRIPTION_EXPIRING_SOON notification:', notifErr.message);
      });

      // 2. Direct email delivery via SMTP
      await emailService.sendSubscriptionExpiringSoonEmail(
        user.email,
        user.fullName,
        businessName,
        sub.endDate
      ).catch((mailErr) => {
        console.warn('[Email Error] Failed to send SUBSCRIPTION_EXPIRING_SOON email:', mailErr.message);
      });
    }
  }
};

// ── Platform tenant subscription expiry ────────────────────────────────────────
/**
 * Handles platform-level tenant subscription expiry:
 *  - Sends 2-day warning emails for subscriptions about to expire
 *  - Marks expired TenantSubscriptions as EXPIRED
 *  - Auto-suspends the Tenant + hides GymListing
 *  - Sends suspension email to gym host
 */
const _processPlatformSubscriptions = async () => {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const todayStr = today.toISOString().split('T')[0];

  // ── 1. 2-day warning ──────────────────────────────────────────────────────
  const warningDate = new Date(today);
  warningDate.setUTCDate(warningDate.getUTCDate() + 2);
  const warningDateStr = warningDate.toISOString().split('T')[0];

  const expiringSoon = await TenantSubscription.findAll({
    where: {
      status: 'ACTIVE',
      endDate: { [Op.between]: [todayStr, warningDateStr] },
    },
    include: [
      {
        model: Tenant,
        as: 'tenant',
        where: { status: 'ACTIVE' },
        include: [{ model: User, as: 'owner', attributes: ['email', 'fullName'] }],
      },
      { model: PlatformPackage, as: 'package', attributes: ['name'] },
    ],
  });

  for (const sub of expiringSoon) {
    const owner = sub.tenant?.owner;
    if (!owner) continue;
    try {
      await emailService.sendTenantSubscriptionWarningEmail(owner.email, owner.fullName, {
        organizationName: sub.tenant.organizationName,
        packageName: sub.package?.name || 'Platform',
        endDate: sub.endDate,
      });
      console.log(`[Cron] Sent subscription warning to ${owner.email} (tenant: ${sub.organizationId})`);
    } catch (err) {
      console.error(`[Cron] Failed to send warning email to ${owner.email}:`, err.message);
    }
  }

  // ── 2. Expire overdue platform subscriptions ──────────────────────────────
  // Includes an unpaid "pay later" grace (MANUAL row in GRACE, BILL-13).
  // Store rows in GRACE are ended by their provider, never by date here.
  const expiredSubs = await TenantSubscription.findAll({
    where: {
      [Op.or]: [
        { status: 'ACTIVE' },
        { status: 'GRACE', platform: 'MANUAL', externalOriginalTransactionId: { [Op.like]: likeStartsWith(PAY_LATER_ID_PREFIX) } },
      ],
      endDate: { [Op.lt]: todayStr },
    },
    include: [
      {
        model: Tenant,
        as: 'tenant',
        where: { status: 'ACTIVE' },
        include: [{ model: User, as: 'owner', attributes: ['email', 'fullName'] }],
      },
      { model: PlatformPackage, as: 'package', attributes: ['name'] },
    ],
  });

  for (const sub of expiredSubs) {
    try {
      // Mark subscription expired. A pay-later grace goes through the one write path, which
      // also tells the host; any other row is told here, with the expired template (P7c item 7:
      // the "expires in 2 days" warning used to be sent again on the day it expired).
      if (sub.status === 'GRACE') {
        await expirePayLaterGrace(sub);
      } else {
        await sub.update({ status: 'EXPIRED' });
        await require('../services/host-plan-notice.service').notifyHostOfPlanChange(sub.organizationId, 'expired', sub);
      }

      // REL-04: Never mutate tenant status from billing jobs (tenant stays as-is, capacity handles quota)
      const tenant = sub.tenant;
      if (!tenant) continue;

      console.log(`[Cron] Subscription expired for tenant ${tenant.id} (${tenant.organizationName})`);
    } catch (err) {
      console.error(`[Cron] Failed to process expired subscription ${sub.id}:`, err.message);
    }
  }

  if (expiringSoon.length || expiredSubs.length) {
    console.log(`[Cron] Platform subscriptions: ${expiringSoon.length} warning(s) sent, ${expiredSubs.length} expired`);
  }
};

/**
 * Safety-net pass for the capacity invariant every branch/slot operation
 * depends on (activeBranches + Σ reservedSlots <= maxBranches — see
 * subscription-quota.service.js#reconcileCapacity). The synchronous check in
 * apple-billing.service.js#syncSubscriptionFromTransaction handles this at
 * the moment a subscription's branchCount actually changes; this covers
 * everything that check can't see — a webhook that never arrived, a race
 * between two concurrent requests, a manual DB correction. Idempotency key
 * is scoped to today's date, so running this twice in one day never
 * double-trims, but a violation that's still present tomorrow gets
 * re-evaluated (and re-corrected) fresh rather than being permanently
 * skipped after the first fix attempt.
 */
const _reconcileCapacityForAllTenants = async () => {
  const todayStr = new Date().toISOString().split('T')[0];
  const activeSubs = await TenantSubscription.findAll({
    where: { status: { [Op.in]: subscriptionQuotaService.ENTITLING_STATUSES }, branchCount: { [Op.ne]: null } },
    attributes: ['id', 'organizationId', 'branchCount'],
  });
  // Tenants with no entitling plan but an ended or expired one (P7c, R-82, NEW-171):
  // entitled to 0 branches, so their slots are trimmed and, after the 7-day grace,
  // every active branch is locked. Before P7c this pass never looked at them.
  const entitledTenantIds = new Set(
    (
      await TenantSubscription.findAll({
        where: { status: { [Op.in]: subscriptionQuotaService.ENTITLING_STATUSES } },
        attributes: ['organizationId'],
      })
    ).map((r) => r.organizationId)
  );
  const lapsedTenantIds = [
    ...new Set(
      (
        await TenantSubscription.findAll({
          where: { status: { [Op.in]: subscriptionQuotaService.ENDED_STATUSES } },
          attributes: ['organizationId'],
        })
      ).map((r) => r.organizationId)
    ),
  ].filter((id) => !entitledTenantIds.has(id));
  for (const organizationId of lapsedTenantIds) activeSubs.push({ organizationId, branchCount: 0 });

  let reconciled = 0;
  let audited = 0;
  // OBS-06: what the nightly audit found, kept as ids and counts so ONE alert per
  // code is raised after the loop (not one per tenant).
  const found = {
    driftTenantIds: [], driftedListingCount: 0, overQuotaMismatchCount: 0, invariantBrokenCount: 0,
    emptyOrgTenantIds: [], emptyOrgCount: 0,
    auditFailedTenantIds: [],
  };
  for (const sub of activeSubs) {
    const tenant = await Tenant.findByPk(sub.organizationId, { attributes: ['id', 'connectionStringEncrypted', 'status'] });
    if (!tenant || tenant.status !== 'ACTIVE' || !tenant.connectionStringEncrypted) continue;

    try {
      const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
      const platformTx = await platformSequelize.transaction();
      try {
        const result = await subscriptionQuotaService.reconcileCapacity(sub.organizationId, tenantDb, sub.branchCount, {
          transaction: platformTx,
          idempotencyPrefix: `cron:${todayStr}`,
          actorType: 'SYSTEM',
        });
        await platformTx.commit();
        if (result.trimmedSlots > 0 || result.overQuotaCount > 0) {
          reconciled++;
          console.log(
            `[Cron] Tenant ${sub.organizationId}: capacity reconciliation trimmed ${result.trimmedSlots} slot(s)` +
              `${result.overQuotaCount > 0 ? `, over-quota by ${result.overQuotaCount}` : ''}`
          );
        }
      } catch (err) {
        await platformTx.rollback();
        throw err;
      }

      // Enforce branch billing locks on over-quota tenants (CAP-01)
      try {
        const branchBillingLockService = require('../services/branch-billing-lock.service');
        const lockRes = await branchBillingLockService.enforceBranchBillingLocksForTenant(sub.organizationId, tenantDb);
        if (lockRes.lockedCount > 0 || lockRes.unlockedCount > 0) {
          console.log(
            `[Cron] Tenant ${sub.organizationId}: branch billing lock sweep: locked ${lockRes.lockedCount}, unlocked ${lockRes.unlockedCount}`
          );
        }
      } catch (lockErr) {
        console.error(`[Cron] Branch billing lock sweep failed for tenant ${sub.organizationId}:`, lockErr.message);
      }

      // Integrity check, after reconciliation rather than before, so what it
      // reports is what's still wrong once the self-healing pass has done
      // everything it can. reconcileCapacity enforces the invariant against
      // the plan; it does NOT verify that reservedSlots agrees with the
      // capacity_events ledger, so a credit lost by a failed cross-database
      // step (see gym.service.js#deleteBranch, which logs and gives up "for
      // the reconciliation job to correct") was previously silent forever.
      // This is the first thing that actually looks.
      //
      // Reported, never auto-repaired: drift means reality and the audit
      // trail disagree, and silently rewriting one to match the other would
      // destroy the only evidence of what went wrong. A human decides.
      try {
        const audit = await subscriptionQuotaService.auditCapacity(sub.organizationId, tenantDb);
        if (!audit.ok) {
          audited++;
          if (audit.driftedBusinesses.length || audit.overQuotaMismatch || audit.invariantHolds === false) {
            found.driftTenantIds.push(sub.organizationId);
            found.driftedListingCount += audit.driftedBusinesses.length;
            if (audit.overQuotaMismatch) found.overQuotaMismatchCount += 1;
            if (audit.invariantHolds === false) found.invariantBrokenCount += 1;
          }
          if (audit.emptyActiveBusinesses && audit.emptyActiveBusinesses.length) {
            found.emptyOrgTenantIds.push(sub.organizationId);
            found.emptyOrgCount += audit.emptyActiveBusinesses.length;
          }
          console.warn(
            `[Cron] CAPACITY AUDIT FAILED tenant ${sub.organizationId} (${audit.organizationName}): ` +
              `${audit.activeBranches} active + ${audit.usedCapacity - audit.activeBranches} reserved ` +
              `vs plan ${audit.maxBranches}` +
              (audit.totalDrift !== 0 ? `, ledger drift ${audit.totalDrift > 0 ? '+' : ''}${audit.totalDrift}` : '') +
              (audit.overQuotaMismatch
                ? `, overQuotaCount recorded ${audit.recordedOverQuota} but should be ${audit.expectedOverQuota}`
                : '')
          );
          for (const d of audit.driftedBusinesses) {
            console.warn(
              `[Cron]   business "${d.businessName}" (${d.businessId}): reservedSlots ${d.actualReservedSlots}, ` +
                `ledger says ${d.ledgerReservedSlots} (drift ${d.drift > 0 ? '+' : ''}${d.drift})`
            );
          }
        }
      } catch (auditErr) {
        found.auditFailedTenantIds.push(sub.organizationId);
        console.error(`[Cron] Capacity audit failed for tenant ${sub.organizationId}:`, auditErr.message);
      }
    } catch (err) {
      // The audit never ran for this tenant: that is an unchecked tenant, not a clean one.
      found.auditFailedTenantIds.push(sub.organizationId);
      console.error(`[Cron] Capacity reconciliation failed for tenant ${sub.organizationId}:`, err.message);
    }
  }

  // OBS-06: alert (admin notification + Sentry, at most one per code per hour). Never fails the job.
  try {
    const alertService = require('../services/alert.service');
    if (found.driftTenantIds.length) {
      await alertService.raise('CAPACITY_DRIFT', {
        tenantCount: found.driftTenantIds.length,
        tenantIds: found.driftTenantIds,
        driftedListingCount: found.driftedListingCount,
        overQuotaMismatchCount: found.overQuotaMismatchCount,
        invariantBrokenCount: found.invariantBrokenCount,
      });
    }
    if (found.emptyOrgTenantIds.length) {
      await alertService.raise('CAPACITY_EMPTY_ACTIVE_ORG', {
        tenantCount: found.emptyOrgTenantIds.length,
        tenantIds: found.emptyOrgTenantIds,
        emptyOrgCount: found.emptyOrgCount,
      });
    }
    if (found.auditFailedTenantIds.length) {
      await alertService.raise('CAPACITY_AUDIT_FAILED', {
        tenantCount: found.auditFailedTenantIds.length,
        tenantIds: found.auditFailedTenantIds,
      });
    }
  } catch (alertErr) {
    console.error('[Cron] Capacity alerts could not be raised:', alertErr.message);
  }

  if (reconciled > 0) {
    console.log(`[Cron] Capacity reconciliation: corrected drift for ${reconciled} tenant(s)`);
  }
  if (audited > 0) {
    console.warn(`[Cron] Capacity audit: ${audited} tenant(s) need a human look — see warnings above`);
  }
};

/**
 * Main cron handler — iterates over all loaded tenant connections.
 */
const runExpiryCheck = async () => {
  const lockRes = await withDistributedLock('cron:subscription-expiry', 600000, async () => {
    console.log('[Cron] subscription-expiry: starting daily check');

    // ── Billing webhooks: retry failed inbox events, then re-fetch every
    // store-backed subscription so a notification that never arrived can't
    // leave a row stale before the expiry pass below reads it (BILL-12). ────
    try {
      const billingEvents = require('../services/billing-event.service');
      await billingEvents.processPendingEvents({ limit: 500 });
      await billingEvents.sweepGoogleVoidedPurchases().catch((err) =>
        console.warn('[Cron] Google voided-purchases sweep skipped:', err.message)
      );
      const recon = await billingEvents.reconcileStoreSubscriptions();
      await billingEvents.sweepBillingAlerts(); // OBS-05: after reconciliation, so fresh duplicate-billing flags count; covers serverless hosting
      if (recon.failed > 0) console.warn(`[Cron] Store reconciliation: ${recon.failed}/${recon.checked} subscription(s) failed to refresh`);
    } catch (err) {
      console.error('[Cron] Billing reconciliation failed:', err.message);
    }

    // ── Provisioning that stopped halfway (FLOW-02): finish it ───────────────
    try {
      const { resumeStalledProvisioning } = require('../services/tenant-provisioning.service');
      const prov = await resumeStalledProvisioning();
      if (prov.resumed.length || prov.failed.length) {
        console.log(`[Cron] Provisioning sweep: ${prov.resumed.length} finished, ${prov.failed.length} still failing`);
      }
    } catch (err) {
      console.error('[Cron] Provisioning sweep failed:', err.message);
    }

    // ── Account deletions whose 30-day undo window has passed (AUTH-07, NEW-36, R-28) ─
    // Applies for real (anonymize in place, never drops a database). A failing account is
    // retried by the next daily run; a failing sweep never stops the rest of this job.
    try {
      const { runDeletionFinalizeSweep } = require('../services/account-deletion-finalize.service');
      const del = await runDeletionFinalizeSweep();
      if (del.finalizedTenants.length || del.finalizedUsers.length || del.failed.length) {
        console.log(
          `[Cron] Account deletion sweep: ${del.finalizedTenants.length} tenant(s), ${del.finalizedUsers.length} user(s) finalized, ${del.failed.length} will retry`
        );
      }
    } catch (err) {
      console.error('[Cron] Account deletion sweep failed:', err.message);
    }

    // ── Platform subscriptions ────────────────────────────────────────────────
    await _processPlatformSubscriptions();

    // ── Capacity Outbox sweep (CAP-02) ───────────────────────────────────────
    try {
      const capacityOutboxService = require('../services/capacity-outbox.service');
      await capacityOutboxService.sweepAllTenantsOutbox();
    } catch (err) {
      console.error('[Cron] Capacity outbox sweep failed:', err.message);
    }

    // ── Capacity invariant safety net ────────────────────────────────────────
    await _reconcileCapacityForAllTenants();

    // ── Per-tenant pass (NEW-80) ─────────────────────────────────────────────
    // Iterate every ACTIVE tenant from the platform DB, one at a time. This used
    // to walk whichever pools were open in TenantDbManager, so a tenant with no
    // open (or an evicted, PERF-07) pool was silently skipped. getConnection
    // reuses an open pool or opens one; the manager bounds how many stay open.
    const tenants = await Tenant.findAll({
      where: { status: 'ACTIVE' },
      attributes: ['id', 'connectionStringEncrypted'],
    });

    for (const tenant of tenants) {
      if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') continue;
      try {
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        await _processTenant(tenant.id, tenantDb);
      } catch (err) {
        console.error(`[Cron] Failed to process tenant ${tenant.id}:`, err.message);
      }
    }

    console.log('[Cron] subscription-expiry: check complete');
    return { ok: true };
  });

  if (lockRes && lockRes.skipped) {
    console.log('[Cron] subscription-expiry: skipped, another instance is executing');
  }
};

module.exports = {
  runExpiryCheck,
  EXPIRY_CRON,
  reconcileCapacityForAllTenants: _reconcileCapacityForAllTenants,
  recoverStaleExpiredFamilySubscriptions,
};
