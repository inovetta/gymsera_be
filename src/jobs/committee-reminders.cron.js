/**
 * Committee Reminders Cron
 *
 * Sends an in-app, socket and FCM push notification (via notificationsService.createNotification)
 * exclusively to the organization owner (`tenant.ownerUserId`) for unpaid committee rounds:
 *   - 1 day before the due date (`committee_due_soon`)
 *   - on the due date (`committee_due_today`)
 * Both carry `metadataJson.event = 'committee_updated'`.
 *
 * Idempotency: each round stores `due_soon_notified_at` and `due_today_notified_at`, claimed
 * atomically via a conditional UPDATE before dispatching, plus a distributed lock so restarts
 * or concurrent runs never send twice.
 */
const { Op } = require('sequelize');
const TenantDbManager = require('../database/TenantDbManager');
const { Tenant } = require('../models/platform');
const notificationsService = require('../services/notifications.service');
const { computeBusinessDate } = require('../services/ledger.service');
const { addDays, DEFAULT_TIMEZONE } = require('../utils/business-date.utils');
const { toMinorUnits, fromMinorUnits } = require('../utils/money.utils');
const { moneyText } = require('../utils/currency.utils');
const { withDistributedLock } = require('../utils/distributed-lock');

const COMMITTEE_REMINDERS_CRON = process.env.COMMITTEE_REMINDERS_CRON || '15 * * * *';

const processTenantCommitteeReminders = async (tenant, tenantDb, { now = new Date() } = {}) => {
  const { Committee, CommitteeRound } = tenantDb.models;
  if (!Committee || !CommitteeRound || !tenant?.ownerUserId) {
    return { dueSoonSent: 0, dueTodaySent: 0 };
  }

  const activeCommittees = await Committee.findAll({
    where: { status: 'active' },
  });

  let dueSoonSent = 0;
  let dueTodaySent = 0;

  for (const committee of activeCommittees) {
    const tz = committee.timezone || DEFAULT_TIMEZONE;
    const todayStr = computeBusinessDate(now, tz);
    const tomorrowStr = addDays(todayStr, 1);

    const candidateRounds = await CommitteeRound.findAll({
      where: {
        committeeId: committee.id,
        status: { [Op.in]: ['pending', 'partial'] },
        [Op.or]: [
          { dueDate: tomorrowStr, dueSoonNotifiedAt: null },
          { dueDate: todayStr, dueTodayNotifiedAt: null },
        ],
      },
      order: [['roundNumber', 'ASC']],
    });

    for (const round of candidateRounds) {
      const isDueToday = round.dueDate === todayStr;
      const notifiedField = isDueToday ? 'dueTodayNotifiedAt' : 'dueSoonNotifiedAt';
      const type = isDueToday ? 'committee_due_today' : 'committee_due_soon';

      if (round[notifiedField]) continue;

      const [claimed] = await CommitteeRound.update(
        { [notifiedField]: now },
        {
          where: {
            id: round.id,
            [notifiedField]: null,
            status: { [Op.in]: ['pending', 'partial'] },
          },
        }
      );
      if (!claimed) continue;

      const dueMinor = toMinorUnits(round.amountDue);
      const paidMinor = toMinorUnits(round.amountPaid);
      const remainingMinor = Math.max(0, dueMinor - paidMinor);
      const remainingStr = fromMinorUnits(remainingMinor);

      const title = isDueToday ? 'Committee Payment Due Today' : 'Committee Payment Due Tomorrow';
      const message = isDueToday
        ? `"${committee.name}" round ${round.roundNumber} (${moneyText(remainingStr, committee.currency)}) is due today (${round.dueDate}).`
        : `"${committee.name}" round ${round.roundNumber} (${moneyText(remainingStr, committee.currency)}) is due tomorrow (${round.dueDate}).`;

      try {
        await notificationsService.createNotification({
          userId: tenant.ownerUserId,
          role: 'host',
          type,
          title,
          message,
          priority: isDueToday ? 'high' : 'normal',
          deepLink: `/host/committees/${committee.id}`,
          metadataJson: {
            event: 'committee_updated',
            organizationId: tenant.id,
            committeeId: committee.id,
            roundId: round.id,
            roundNumber: round.roundNumber,
            dueDate: round.dueDate,
            amountDue: fromMinorUnits(dueMinor),
            amountRemaining: remainingStr,
            currency: committee.currency,
          },
        });
        if (isDueToday) dueTodaySent += 1;
        else dueSoonSent += 1;
      } catch (err) {
        // Notification DB write itself failed; unclaim so the next run can retry.
        await CommitteeRound.update({ [notifiedField]: null }, { where: { id: round.id } }).catch(() => {});
        console.error(
          `[CommitteeRemindersCron] Failed notifying owner ${tenant.ownerUserId} for round ${round.id}:`,
          err.message
        );
      }
    }
  }

  return { dueSoonSent, dueTodaySent };
};

const runCommitteeReminders = async ({ now = new Date() } = {}) => {
  return withDistributedLock('cron:committee-reminders', 300000, async () => {
    const activeTenants = await Tenant.findAll({
      where: {
        status: 'ACTIVE',
        connectionStringEncrypted: { [Op.ne]: null },
      },
      attributes: ['id', 'organizationCode', 'ownerUserId', 'connectionStringEncrypted'],
    });

    let dueSoonSent = 0;
    let dueTodaySent = 0;
    let errors = 0;

    for (const tenant of activeTenants) {
      if (!tenant.connectionStringEncrypted || tenant.connectionStringEncrypted === 'PENDING_PROVISIONING') {
        continue;
      }
      try {
        const tenantDb = await TenantDbManager.getConnection(tenant.id, tenant.connectionStringEncrypted);
        const res = await processTenantCommitteeReminders(tenant, tenantDb, { now });
        dueSoonSent += res.dueSoonSent;
        dueTodaySent += res.dueTodaySent;
      } catch (err) {
        errors += 1;
        console.error(`[CommitteeRemindersCron] Tenant ${tenant.id}:`, err.message);
      }
    }

    return { dueSoonSent, dueTodaySent, errors };
  });
};

module.exports = {
  COMMITTEE_REMINDERS_CRON,
  runCommitteeReminders,
  processTenantCommitteeReminders,
};

