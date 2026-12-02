/**
 * Committee Service — personal savings committee ("BC" / "kisht") tracker.
 *
 * Strictly owner-level (per organization, never per branch) and fully isolated
 * from gym revenue, expenses, profit, invoices, tax, ledger and payouts.
 * All money math uses integer minor units via `utils/money.utils.js`.
 */
const { Op } = require('sequelize');
const { Tenant, DeviceToken } = require('../models/platform');
const { computeBusinessDate } = require('./ledger.service');
const { DEFAULT_TIMEZONE } = require('../utils/business-date.utils');
const {
  toMinorUnits,
  fromMinorUnits,
  sumMinor,
} = require('../utils/money.utils');
const {
  DEFAULT_CURRENCY,
  normalizeCurrency,
  isSupportedCurrency,
} = require('../utils/currency.utils');
const auditService = require('./audit.service');
const { createError } = require('../utils/response.utils');

const VALID_STATUSES = Object.freeze(['active', 'completed', 'archived']);
const VALID_FREQUENCIES = Object.freeze(['weekly', 'monthly']);

const fieldError = (statusCode, code, message, details) => {
  const err = createError(message, statusCode, code);
  err.details = details;
  return err;
};

const pad2 = (n) => String(n).padStart(2, '0');

const isValidTimezone = (tz) => {
  if (!tz || typeof tz !== 'string') return false;
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch (_) {
    return false;
  }
};

const isValidCalendarDate = (dateStr) => {
  if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};

const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const addCalendarDays = (dateStr, days) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
};

const isoWeekday = (dateStr) => {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow === 0 ? 7 : dow;
};

const defaultDueDay = (startDate, frequency) => {
  if (frequency === 'weekly') return isoWeekday(startDate);
  return Number(startDate.slice(8, 10));
};

const validateDueDayForFrequency = (dueDay, frequency) => {
  const n = Number(dueDay);
  if (!Number.isInteger(n)) {
    return 'Due day must be an integer';
  }
  if (frequency === 'weekly' && (n < 1 || n > 7)) {
    return 'For weekly frequency, dueDay must be between 1 (Monday) and 7 (Sunday)';
  }
  if (frequency === 'monthly' && (n < 1 || n > 31)) {
    return 'For monthly frequency, dueDay must be between 1 and 31';
  }
  return null;
};

/**
 * Resolve the owner's IANA timezone:
 *   1. Explicit valid IANA timezone if provided
 *   2. Owner's latest registered DeviceToken timezone
 *   3. Organization's earliest branch timezone
 *   4. DEFAULT_TIMEZONE ('Asia/Karachi')
 */
const resolveOwnerTimezone = async (tenantDb, organizationId, explicitTz = null) => {
  if (explicitTz !== null && explicitTz !== undefined && String(explicitTz).trim() !== '') {
    const trimmed = String(explicitTz).trim();
    if (!isValidTimezone(trimmed)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'timezone', message: 'Invalid IANA timezone' },
      ]);
    }
    return trimmed;
  }

  try {
    const tenant = await Tenant.findByPk(organizationId, { attributes: ['id', 'ownerUserId'] });
    if (tenant?.ownerUserId) {
      const token = await DeviceToken.findOne({
        where: { userId: tenant.ownerUserId, timezone: { [Op.ne]: null } },
        order: [['lastActiveAt', 'DESC']],
        attributes: ['timezone'],
      });
      if (token?.timezone && isValidTimezone(token.timezone)) {
        return token.timezone.trim();
      }
    }
  } catch (_) {
    // Non-fatal fallback to branch timezone
  }

  try {
    const { Branch } = tenantDb.models;
    if (Branch) {
      const branches = await Branch.findAll({
        attributes: ['id', 'status', 'timezone'],
        order: [['createdAt', 'ASC'], ['id', 'ASC']],
      });
      const active = branches.find((b) => b.status === 'ACTIVE' && b.timezone && isValidTimezone(b.timezone));
      const any = branches.find((b) => b.timezone && isValidTimezone(b.timezone));
      if (active) return active.timezone.trim();
      if (any) return any.timezone.trim();
    }
  } catch (_) {
    // Non-fatal fallback
  }

  return DEFAULT_TIMEZONE;
};

/**
 * Resolve currency for a committee from explicit input or organization's first branch.
 */
const resolveCommitteeCurrency = async (tenantDb, explicitCurrency = null) => {
  if (explicitCurrency !== null && explicitCurrency !== undefined && String(explicitCurrency).trim() !== '') {
    const norm = normalizeCurrency(explicitCurrency);
    if (!isSupportedCurrency(norm)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'currency', message: `Unsupported currency: ${explicitCurrency}` },
      ]);
    }
    return norm;
  }

  try {
    const { Branch } = tenantDb.models;
    if (Branch) {
      const branches = await Branch.findAll({
        attributes: ['id', 'status', 'currency'],
        order: [['createdAt', 'ASC'], ['id', 'ASC']],
      });
      const active = branches.find((b) => b.status === 'ACTIVE' && b.currency);
      const any = branches.find((b) => b.currency);
      const chosen = active?.currency || any?.currency;
      if (chosen && isSupportedCurrency(chosen)) return normalizeCurrency(chosen);
    }
  } catch (_) {
    // Fallback
  }

  return DEFAULT_CURRENCY;
};

/**
 * Generate the full round schedule as calendar YYYY-MM-DD dates.
 * Month-end dates clamp cleanly per month (e.g. 31 -> Feb 28/29 -> Mar 31 -> Apr 30).
 */
const generateSchedule = ({ startDate, frequency, participants, dueDay, roundAmount }) => {
  const count = Number(participants);
  const amountDue = fromMinorUnits(toMinorUnits(roundAmount));
  const rounds = [];

  if (frequency === 'monthly') {
    const [startYear, startMonth, startDay] = startDate.split('-').map(Number);
    const firstMonthOffset = dueDay >= startDay ? 0 : 1;

    for (let i = 0; i < count; i += 1) {
      const totalMonths = startYear * 12 + (startMonth - 1) + firstMonthOffset + i;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const day = Math.min(dueDay, daysInMonth(year, month));
      rounds.push({
        roundNumber: i + 1,
        dueDate: `${year}-${pad2(month)}-${pad2(day)}`,
        amountDue,
        amountPaid: '0.00',
        paidDate: null,
        note: null,
        status: 'pending',
        dueSoonNotifiedAt: null,
        dueTodayNotifiedAt: null,
      });
    }
    return rounds;
  }

  // Weekly schedule
  const startDow = isoWeekday(startDate);
  const offsetDays = (dueDay - startDow + 7) % 7;
  const firstDueDate = addCalendarDays(startDate, offsetDays);

  for (let i = 0; i < count; i += 1) {
    rounds.push({
      roundNumber: i + 1,
      dueDate: addCalendarDays(firstDueDate, i * 7),
      amountDue,
      amountPaid: '0.00',
      paidDate: null,
      note: null,
      status: 'pending',
      dueSoonNotifiedAt: null,
      dueTodayNotifiedAt: null,
    });
  }
  return rounds;
};

const emitCommitteeUpdated = async (organizationId, committeeId) => {
  try {
    const tenant = await Tenant.findByPk(organizationId, { attributes: ['ownerUserId'] });
    if (!tenant?.ownerUserId) return;
    const socketGateway = require('../socket');
    socketGateway.emitToUser(tenant.ownerUserId, 'committee_updated', {
      event: 'committee_updated',
      organizationId,
      committeeId,
    });
  } catch (_) {
    // Realtime refresh is best-effort
  }
};

const buildCommitteeSummary = (committee, rounds = [], now = new Date()) => {
  const sortedRounds = [...rounds].sort((a, b) => a.roundNumber - b.roundNumber);
  const todayInTz = computeBusinessDate(now, committee.timezone || DEFAULT_TIMEZONE);

  const totalScheduledMinor = sumMinor(sortedRounds.map((r) => r.amountDue));
  const totalPaidMinor = sumMinor(sortedRounds.map((r) => r.amountPaid));
  const totalRemainingMinor = Math.max(0, totalScheduledMinor - totalPaidMinor);
  const expectedPayoutMinor = toMinorUnits(committee.expectedPayoutAmount);
  const hasPayout = committee.payoutReceivedAmount !== null && committee.payoutReceivedAmount !== undefined;
  const payoutReceivedMinor = hasPayout ? toMinorUnits(committee.payoutReceivedAmount) : 0;
  const netPositionMinor = payoutReceivedMinor - totalPaidMinor;

  const paidRounds = sortedRounds.filter((r) => r.status === 'paid').length;
  const totalRounds = sortedRounds.length;
  const unpaidRounds = sortedRounds.filter((r) => r.status !== 'paid');
  const nextRound = unpaidRounds[0] || null;
  const overdueList = unpaidRounds.filter((r) => r.dueDate < todayInTz);
  const overdueMinor = overdueList.reduce(
    (acc, r) => acc + Math.max(0, toMinorUnits(r.amountDue) - toMinorUnits(r.amountPaid)),
    0
  );

  return {
    currency: committee.currency || DEFAULT_CURRENCY,
    totalScheduled: fromMinorUnits(totalScheduledMinor),
    totalPaid: fromMinorUnits(totalPaidMinor),
    totalRemaining: fromMinorUnits(totalRemainingMinor),
    expectedPayout: fromMinorUnits(expectedPayoutMinor),
    payoutReceived: hasPayout ? fromMinorUnits(payoutReceivedMinor) : null,
    payoutReceivedDate: committee.payoutReceivedDate || null,
    netPosition: fromMinorUnits(netPositionMinor),
    nextDueDate: nextRound ? nextRound.dueDate : null,
    nextDueAmount: nextRound
      ? fromMinorUnits(Math.max(0, toMinorUnits(nextRound.amountDue) - toMinorUnits(nextRound.amountPaid)))
      : null,
    nextDueRoundNumber: nextRound ? nextRound.roundNumber : null,
    overdueRoundsCount: overdueList.length,
    overdueAmount: fromMinorUnits(overdueMinor),
    paidRounds,
    totalRounds,
  };
};

const serializePayment = (p) => {
  const plain = typeof p.toJSON === 'function' ? p.toJSON() : { ...p };
  return {
    id: plain.id,
    committeeId: plain.committeeId,
    roundId: plain.roundId,
    amount: fromMinorUnits(toMinorUnits(plain.amount)),
    paidDate: plain.paidDate,
    note: plain.note || null,
    createdBy: plain.createdBy,
    updatedBy: plain.updatedBy || null,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
  };
};

const serializeRound = (r, todayInTz) => {
  const plain = typeof r.toJSON === 'function' ? r.toJSON() : { ...r };
  const dueMinor = toMinorUnits(plain.amountDue);
  const paidMinor = toMinorUnits(plain.amountPaid);
  const remainingMinor = Math.max(0, dueMinor - paidMinor);
  const payments = Array.isArray(plain.payments)
    ? [...plain.payments]
      .sort((a, b) => (a.paidDate === b.paidDate ? new Date(a.createdAt) - new Date(b.createdAt) : (a.paidDate < b.paidDate ? -1 : 1)))
      .map(serializePayment)
    : undefined;

  return {
    id: plain.id,
    committeeId: plain.committeeId,
    roundNumber: plain.roundNumber,
    dueDate: plain.dueDate,
    amountDue: fromMinorUnits(dueMinor),
    amountPaid: fromMinorUnits(paidMinor),
    amountRemaining: fromMinorUnits(remainingMinor),
    paidDate: plain.paidDate || null,
    note: plain.note || null,
    status: plain.status,
    isOverdue: plain.status !== 'paid' && plain.dueDate < todayInTz,
    ...(payments !== undefined && { payments }),
  };
};

const serializeCommittee = (committee, rounds = [], { includeRounds = true, now = new Date() } = {}) => {
  const plain = typeof committee.toJSON === 'function' ? committee.toJSON() : { ...committee };
  const tz = plain.timezone || DEFAULT_TIMEZONE;
  const todayInTz = computeBusinessDate(now, tz);
  const sortedRounds = [...rounds].sort((a, b) => a.roundNumber - b.roundNumber);
  const summary = buildCommitteeSummary(plain, sortedRounds, now);

  return {
    id: plain.id,
    name: plain.name,
    roundAmount: fromMinorUnits(toMinorUnits(plain.roundAmount)),
    participants: plain.participants,
    frequency: plain.frequency,
    startDate: plain.startDate,
    dueDay: plain.dueDay,
    payoutTurn: plain.payoutTurn,
    expectedPayoutAmount: fromMinorUnits(toMinorUnits(plain.expectedPayoutAmount)),
    currency: plain.currency || DEFAULT_CURRENCY,
    timezone: tz,
    notes: plain.notes || null,
    status: plain.status,
    payoutReceivedAmount:
      plain.payoutReceivedAmount !== null && plain.payoutReceivedAmount !== undefined
        ? fromMinorUnits(toMinorUnits(plain.payoutReceivedAmount))
        : null,
    payoutReceivedDate: plain.payoutReceivedDate || null,
    payoutNote: plain.payoutNote || null,
    createdBy: plain.createdBy,
    archivedAt: plain.archivedAt || null,
    archivedBy: plain.archivedBy || null,
    createdAt: plain.createdAt,
    updatedAt: plain.updatedAt,
    summary,
    ...(includeRounds && { rounds: sortedRounds.map((r) => serializeRound(r, todayInTz)) }),
  };
};

const loadCommitteeWithDetails = async (tenantDb, committeeId, transaction = null) => {
  const { Committee, CommitteeRound, CommitteePayment } = tenantDb.models;
  const committee = await Committee.findByPk(committeeId, {
    include: [
      {
        model: CommitteeRound,
        as: 'rounds',
        include: [{ model: CommitteePayment, as: 'payments' }],
      },
    ],
    transaction,
  });
  return committee;
};

/**
 * Recompute round aggregates from its payments and sync committee completion state.
 */
const recomputeRoundAndCommitteeStatus = async (tenantDb, committee, round, transaction) => {
  const { CommitteeRound, CommitteePayment } = tenantDb.models;
  const payments = await CommitteePayment.findAll({
    where: { roundId: round.id },
    order: [['paidDate', 'DESC'], ['createdAt', 'DESC']],
    transaction,
  });

  const paidMinor = sumMinor(payments.map((p) => p.amount));
  const dueMinor = toMinorUnits(round.amountDue);
  const nextRoundStatus = paidMinor >= dueMinor ? 'paid' : paidMinor > 0 ? 'partial' : 'pending';
  const latestPayment = payments[0] || null;
  const latestNotePayment = payments.find((p) => p.note && String(p.note).trim() !== '') || null;

  await round.update(
    {
      amountPaid: fromMinorUnits(paidMinor),
      status: nextRoundStatus,
      paidDate: latestPayment ? latestPayment.paidDate : null,
      note: latestNotePayment ? latestNotePayment.note : null,
    },
    { transaction }
  );

  // Auto-transition active <-> completed when all rounds are paid AND payout is received.
  if (committee.status !== 'archived') {
    const unpaidCount = await CommitteeRound.count({
      where: { committeeId: committee.id, status: { [Op.ne]: 'paid' } },
      transaction,
    });
    const hasPayout = committee.payoutReceivedDate !== null && committee.payoutReceivedDate !== undefined;
    if (unpaidCount === 0 && hasPayout && committee.status !== 'completed') {
      await committee.update({ status: 'completed' }, { transaction });
    } else if ((unpaidCount > 0 || !hasPayout) && committee.status === 'completed') {
      await committee.update({ status: 'active' }, { transaction });
    }
  }
};

const createCommittee = async (ctx, payload) => {
  const { tenantDb, organizationId, userId } = ctx;
  const { Committee, CommitteeRound } = tenantDb.models;

  const roundAmountMinor = toMinorUnits(payload.roundAmount);
  const participants = Number(payload.participants);
  const frequency = payload.frequency;
  const startDate = payload.startDate;
  const payoutTurn = Number(payload.payoutTurn);

  if (!Number.isInteger(participants) || participants < 2 || participants > 200) {
    throw fieldError(422, 'validation_error', 'Validation failed', [
      { field: 'participants', message: 'participants must be an integer between 2 and 200' },
    ]);
  }
  if (!isValidCalendarDate(startDate)) {
    throw fieldError(422, 'validation_error', 'Validation failed', [
      { field: 'startDate', message: 'startDate must be a valid YYYY-MM-DD date' },
    ]);
  }
  if (payoutTurn < 1 || payoutTurn > participants) {
    throw fieldError(422, 'validation_error', 'Validation failed', [
      { field: 'payoutTurn', message: `payoutTurn must be between 1 and ${participants}` },
    ]);
  }

  const dueDay =
    payload.dueDay !== undefined && payload.dueDay !== null && payload.dueDay !== ''
      ? Number(payload.dueDay)
      : defaultDueDay(startDate, frequency);
  const dueDayErr = validateDueDayForFrequency(dueDay, frequency);
  if (dueDayErr) {
    throw fieldError(422, 'validation_error', 'Validation failed', [
      { field: 'dueDay', message: dueDayErr },
    ]);
  }

  const expectedMinor =
    payload.expectedPayoutAmount !== undefined && payload.expectedPayoutAmount !== null && payload.expectedPayoutAmount !== ''
      ? toMinorUnits(payload.expectedPayoutAmount)
      : roundAmountMinor * participants;

  if (expectedMinor <= 0) {
    throw fieldError(422, 'validation_error', 'Validation failed', [
      { field: 'expectedPayoutAmount', message: 'expectedPayoutAmount must be greater than zero' },
    ]);
  }

  const timezone = await resolveOwnerTimezone(tenantDb, organizationId, payload.timezone);
  const currency = await resolveCommitteeCurrency(tenantDb, payload.currency);
  const roundAmountStr = fromMinorUnits(roundAmountMinor);
  const expectedPayoutStr = fromMinorUnits(expectedMinor);

  const schedule = generateSchedule({
    startDate,
    frequency,
    participants,
    dueDay,
    roundAmount: roundAmountStr,
  });

  const created = await tenantDb.sequelize.transaction(async (transaction) => {
    const committee = await Committee.create(
      {
        name: String(payload.name).trim(),
        roundAmount: roundAmountStr,
        participants,
        frequency,
        startDate,
        dueDay,
        payoutTurn,
        expectedPayoutAmount: expectedPayoutStr,
        currency,
        timezone,
        notes: payload.notes ? String(payload.notes).trim() : null,
        status: 'active',
        createdBy: userId,
      },
      { transaction }
    );

    await CommitteeRound.bulkCreate(
      schedule.map((r) => ({ ...r, committeeId: committee.id })),
      { transaction }
    );

    return loadCommitteeWithDetails(tenantDb, committee.id, transaction);
  });

  await auditService.record(ctx, {
    action: 'committee.create',
    targetType: 'committee',
    targetId: created.id,
    after: auditService.snapshot(created),
  });
  await emitCommitteeUpdated(organizationId, created.id);

  return serializeCommittee(created, created.rounds || []);
};

const listCommittees = async (tenantDb, { status } = {}) => {
  const { Committee, CommitteeRound } = tenantDb.models;
  let where = {};
  if (status && status !== 'all') {
    where = { status };
  } else if (!status) {
    where = { status: { [Op.in]: ['active', 'completed'] } };
  }

  const committees = await Committee.findAll({
    where,
    include: [{ model: CommitteeRound, as: 'rounds' }],
    order: [['createdAt', 'DESC'], ['id', 'DESC']],
  });

  return committees.map((c) => serializeCommittee(c, c.rounds || [], { includeRounds: false }));
};

const getCommittee = async (tenantDb, committeeId) => {
  const committee = await loadCommitteeWithDetails(tenantDb, committeeId);
  if (!committee) {
    throw createError('Committee not found', 404, 'committee_not_found');
  }
  return serializeCommittee(committee, committee.rounds || []);
};

const updateCommittee = async (ctx, committeeId, payload) => {
  const { tenantDb, organizationId, userId } = ctx;
  const { Committee, CommitteeRound, CommitteePayment } = tenantDb.models;

  const { beforeSnapshot, updated } = await tenantDb.sequelize.transaction(async (transaction) => {
    const committee = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!committee) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (committee.status === 'archived') {
      throw createError('Archived committee cannot be modified', 409, 'committee_archived');
    }

    const before = auditService.snapshot(committee);

    const nextFrequency = payload.frequency !== undefined ? payload.frequency : committee.frequency;
    const nextStartDate = payload.startDate !== undefined ? payload.startDate : committee.startDate;
    const nextParticipants = payload.participants !== undefined ? Number(payload.participants) : committee.participants;
    const nextRoundAmountMinor =
      payload.roundAmount !== undefined ? toMinorUnits(payload.roundAmount) : toMinorUnits(committee.roundAmount);
    const nextRoundAmountStr = fromMinorUnits(nextRoundAmountMinor);
    const nextPayoutTurn = payload.payoutTurn !== undefined ? Number(payload.payoutTurn) : committee.payoutTurn;

    if (!Number.isInteger(nextParticipants) || nextParticipants < 2 || nextParticipants > 200) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'participants', message: 'participants must be an integer between 2 and 200' },
      ]);
    }
    if (payload.startDate !== undefined && !isValidCalendarDate(nextStartDate)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'startDate', message: 'startDate must be a valid YYYY-MM-DD date' },
      ]);
    }
    if (nextPayoutTurn < 1 || nextPayoutTurn > nextParticipants) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'payoutTurn', message: `payoutTurn must be between 1 and ${nextParticipants}` },
      ]);
    }

    let nextDueDay;
    if (payload.dueDay !== undefined && payload.dueDay !== null && payload.dueDay !== '') {
      nextDueDay = Number(payload.dueDay);
    } else if (payload.frequency !== undefined && payload.frequency !== committee.frequency) {
      nextDueDay = defaultDueDay(nextStartDate, nextFrequency);
    } else {
      nextDueDay = committee.dueDay;
    }

    const dueDayErr = validateDueDayForFrequency(nextDueDay, nextFrequency);
    if (dueDayErr) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'dueDay', message: dueDayErr },
      ]);
    }

    const scheduleChangedFields = [];
    if (nextStartDate !== committee.startDate) scheduleChangedFields.push('startDate');
    if (nextFrequency !== committee.frequency) scheduleChangedFields.push('frequency');
    if (nextParticipants !== committee.participants) scheduleChangedFields.push('participants');
    if (nextDueDay !== committee.dueDay) scheduleChangedFields.push('dueDay');
    if (nextRoundAmountMinor !== toMinorUnits(committee.roundAmount)) scheduleChangedFields.push('roundAmount');

    const paymentCount = await CommitteePayment.count({ where: { committeeId }, transaction });
    if (paymentCount > 0 && scheduleChangedFields.length > 0) {
      throw fieldError(
        409,
        'committee_schedule_locked',
        'Schedule, round amount, and number of rounds cannot be changed after payments have been recorded',
        scheduleChangedFields.map((field) => ({
          field,
          message: `Cannot change ${field} after payments have been recorded`,
        }))
      );
    }

    const nextTimezone =
      payload.timezone !== undefined
        ? await resolveOwnerTimezone(tenantDb, organizationId, payload.timezone)
        : committee.timezone;
    const nextCurrency =
      payload.currency !== undefined
        ? await resolveCommitteeCurrency(tenantDb, payload.currency)
        : committee.currency;

    let nextExpectedStr = fromMinorUnits(toMinorUnits(committee.expectedPayoutAmount));
    if (payload.expectedPayoutAmount !== undefined && payload.expectedPayoutAmount !== null && payload.expectedPayoutAmount !== '') {
      const expMinor = toMinorUnits(payload.expectedPayoutAmount);
      if (expMinor <= 0) {
        throw fieldError(422, 'validation_error', 'Validation failed', [
          { field: 'expectedPayoutAmount', message: 'expectedPayoutAmount must be greater than zero' },
        ]);
      }
      nextExpectedStr = fromMinorUnits(expMinor);
    } else if (
      toMinorUnits(committee.expectedPayoutAmount) === toMinorUnits(committee.roundAmount) * committee.participants &&
      (nextRoundAmountMinor !== toMinorUnits(committee.roundAmount) || nextParticipants !== committee.participants)
    ) {
      nextExpectedStr = fromMinorUnits(nextRoundAmountMinor * nextParticipants);
    }

    const nextStatus = payload.status !== undefined ? payload.status : committee.status;
    if (!VALID_STATUSES.includes(nextStatus)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'status', message: `status must be one of: ${VALID_STATUSES.join(', ')}` },
      ]);
    }

    const updateFields = {
      name: payload.name !== undefined ? String(payload.name).trim() : committee.name,
      roundAmount: nextRoundAmountStr,
      participants: nextParticipants,
      frequency: nextFrequency,
      startDate: nextStartDate,
      dueDay: nextDueDay,
      payoutTurn: nextPayoutTurn,
      expectedPayoutAmount: nextExpectedStr,
      currency: nextCurrency,
      timezone: nextTimezone,
      notes: payload.notes !== undefined ? (payload.notes ? String(payload.notes).trim() : null) : committee.notes,
      status: nextStatus,
      ...(nextStatus === 'archived' && !committee.archivedAt ? { archivedAt: new Date(), archivedBy: userId } : {}),
    };

    await committee.update(updateFields, { transaction });

    if (scheduleChangedFields.length > 0) {
      await CommitteeRound.destroy({ where: { committeeId }, transaction });
      const schedule = generateSchedule({
        startDate: nextStartDate,
        frequency: nextFrequency,
        participants: nextParticipants,
        dueDay: nextDueDay,
        roundAmount: nextRoundAmountStr,
      });
      await CommitteeRound.bulkCreate(
        schedule.map((r) => ({ ...r, committeeId: committee.id })),
        { transaction }
      );
    }

    const reloaded = await loadCommitteeWithDetails(tenantDb, committee.id, transaction);
    return { beforeSnapshot: before, updated: reloaded };
  });

  await auditService.record(ctx, {
    action: 'committee.update',
    targetType: 'committee',
    targetId: updated.id,
    before: beforeSnapshot,
    after: auditService.snapshot(updated),
  });
  await emitCommitteeUpdated(organizationId, updated.id);

  return serializeCommittee(updated, updated.rounds || []);
};

const archiveCommittee = async (ctx, committeeId) => {
  const { tenantDb, organizationId, userId } = ctx;
  const { Committee } = tenantDb.models;

  const { alreadyArchived, beforeSnapshot, archived } = await tenantDb.sequelize.transaction(async (transaction) => {
    const committee = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!committee) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (committee.status === 'archived') {
      const reloaded = await loadCommitteeWithDetails(tenantDb, committee.id, transaction);
      return { alreadyArchived: true, beforeSnapshot: null, archived: reloaded };
    }

    const before = auditService.snapshot(committee);
    await committee.update(
      { status: 'archived', archivedAt: new Date(), archivedBy: userId },
      { transaction }
    );
    const reloaded = await loadCommitteeWithDetails(tenantDb, committee.id, transaction);
    return { alreadyArchived: false, beforeSnapshot: before, archived: reloaded };
  });

  if (!alreadyArchived) {
    await auditService.record(ctx, {
      action: 'committee.archive',
      targetType: 'committee',
      targetId: archived.id,
      before: beforeSnapshot,
      after: auditService.snapshot(archived),
    });
    await emitCommitteeUpdated(organizationId, archived.id);
  }

  return {
    committee: serializeCommittee(archived, archived.rounds || []),
    ...(alreadyArchived && { alreadyArchived: true }),
  };
};

const recordRoundPayment = async (ctx, committeeId, roundId, payload) => {
  const { tenantDb, organizationId, userId } = ctx;
  const { Committee, CommitteeRound, CommitteePayment } = tenantDb.models;

  const { payment, committee } = await tenantDb.sequelize.transaction(async (transaction) => {
    const comm = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!comm) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (comm.status === 'archived') {
      throw createError('Archived committee cannot accept payments', 409, 'committee_archived');
    }

    const round = await CommitteeRound.findOne({
      where: { id: roundId, committeeId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!round) {
      throw createError('Committee round not found', 404, 'committee_round_not_found');
    }

    const amountMinor = toMinorUnits(payload.amount);
    if (amountMinor <= 0) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'amount', message: 'amount must be greater than zero' },
      ]);
    }

    const existingMinor = toMinorUnits(round.amountPaid);
    const dueMinor = toMinorUnits(round.amountDue);
    const remainingMinor = Math.max(0, dueMinor - existingMinor);
    if (amountMinor > remainingMinor) {
      throw fieldError(
        422,
        'overpayment_not_allowed',
        `Payment amount exceeds remaining ${fromMinorUnits(remainingMinor)} due for round ${round.roundNumber}`,
        [
          {
            field: 'amount',
            message: `Amount exceeds remaining ${fromMinorUnits(remainingMinor)} due for this round`,
          },
        ]
      );
    }

    const todayInTz = computeBusinessDate(new Date(), comm.timezone || DEFAULT_TIMEZONE);
    const paidDate =
      payload.paidDate !== undefined && payload.paidDate !== null && payload.paidDate !== ''
        ? payload.paidDate
        : todayInTz;

    if (!isValidCalendarDate(paidDate)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'paidDate', message: 'paidDate must be a valid YYYY-MM-DD date' },
      ]);
    }
    if (paidDate > todayInTz) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'paidDate', message: 'paidDate cannot be in the future' },
      ]);
    }

    const createdPayment = await CommitteePayment.create(
      {
        committeeId,
        roundId,
        amount: fromMinorUnits(amountMinor),
        paidDate,
        note: payload.note ? String(payload.note).trim() : null,
        createdBy: userId,
      },
      { transaction }
    );

    await recomputeRoundAndCommitteeStatus(tenantDb, comm, round, transaction);
    const reloaded = await loadCommitteeWithDetails(tenantDb, comm.id, transaction);
    return { payment: createdPayment, committee: reloaded };
  });

  await auditService.record(ctx, {
    action: 'committee.payment.create',
    targetType: 'committee_payment',
    targetId: payment.id,
    after: auditService.snapshot(payment),
  });
  await emitCommitteeUpdated(organizationId, committee.id);

  const serializedCommittee = serializeCommittee(committee, committee.rounds || []);
  const serializedRound = serializedCommittee.rounds.find((r) => r.id === roundId) || null;
  return {
    payment: serializePayment(payment),
    round: serializedRound,
    committee: serializedCommittee,
  };
};

const updatePayment = async (ctx, committeeId, paymentId, payload) => {
  const { tenantDb, organizationId, userId } = ctx;
  const { Committee, CommitteeRound, CommitteePayment } = tenantDb.models;

  const { beforeSnapshot, payment, roundId, committee } = await tenantDb.sequelize.transaction(async (transaction) => {
    const comm = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!comm) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (comm.status === 'archived') {
      throw createError('Archived committee cannot modify payments', 409, 'committee_archived');
    }

    const pay = await CommitteePayment.findOne({
      where: { id: paymentId, committeeId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!pay) {
      throw createError('Committee payment not found', 404, 'committee_payment_not_found');
    }

    const round = await CommitteeRound.findOne({
      where: { id: pay.roundId, committeeId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    const before = auditService.snapshot(pay);

    const otherPayments = await CommitteePayment.findAll({
      where: { roundId: round.id, id: { [Op.ne]: pay.id } },
      attributes: ['amount'],
      transaction,
    });
    const otherPaidMinor = sumMinor(otherPayments.map((p) => p.amount));
    const dueMinor = toMinorUnits(round.amountDue);

    const nextAmountMinor = payload.amount !== undefined ? toMinorUnits(payload.amount) : toMinorUnits(pay.amount);
    if (nextAmountMinor <= 0) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'amount', message: 'amount must be greater than zero' },
      ]);
    }
    if (otherPaidMinor + nextAmountMinor > dueMinor) {
      const maxAllowed = Math.max(0, dueMinor - otherPaidMinor);
      throw fieldError(
        422,
        'overpayment_not_allowed',
        `Payment amount exceeds remaining ${fromMinorUnits(maxAllowed)} due for round ${round.roundNumber}`,
        [
          {
            field: 'amount',
            message: `Amount exceeds remaining ${fromMinorUnits(maxAllowed)} due for this round`,
          },
        ]
      );
    }

    const todayInTz = computeBusinessDate(new Date(), comm.timezone || DEFAULT_TIMEZONE);
    const nextPaidDate = payload.paidDate !== undefined ? payload.paidDate : pay.paidDate;
    if (!isValidCalendarDate(nextPaidDate)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'paidDate', message: 'paidDate must be a valid YYYY-MM-DD date' },
      ]);
    }
    if (nextPaidDate > todayInTz) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'paidDate', message: 'paidDate cannot be in the future' },
      ]);
    }

    const nextNote =
      payload.note !== undefined ? (payload.note ? String(payload.note).trim() : null) : pay.note;

    await pay.update(
      {
        amount: fromMinorUnits(nextAmountMinor),
        paidDate: nextPaidDate,
        note: nextNote,
        updatedBy: userId,
      },
      { transaction }
    );

    await recomputeRoundAndCommitteeStatus(tenantDb, comm, round, transaction);
    const reloaded = await loadCommitteeWithDetails(tenantDb, comm.id, transaction);
    return { beforeSnapshot: before, payment: pay, roundId: round.id, committee: reloaded };
  });

  await auditService.record(ctx, {
    action: 'committee.payment.update',
    targetType: 'committee_payment',
    targetId: payment.id,
    before: beforeSnapshot,
    after: auditService.snapshot(payment),
  });
  await emitCommitteeUpdated(organizationId, committee.id);

  const serializedCommittee = serializeCommittee(committee, committee.rounds || []);
  const serializedRound = serializedCommittee.rounds.find((r) => r.id === roundId) || null;
  return {
    payment: serializePayment(payment),
    round: serializedRound,
    committee: serializedCommittee,
  };
};

const deletePayment = async (ctx, committeeId, paymentId) => {
  const { tenantDb, organizationId } = ctx;
  const { Committee, CommitteeRound, CommitteePayment } = tenantDb.models;

  const { beforeSnapshot, deletedId, roundId, committee } = await tenantDb.sequelize.transaction(async (transaction) => {
    const comm = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!comm) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (comm.status === 'archived') {
      throw createError('Archived committee cannot delete payments', 409, 'committee_archived');
    }

    const pay = await CommitteePayment.findOne({
      where: { id: paymentId, committeeId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!pay) {
      throw createError('Committee payment not found', 404, 'committee_payment_not_found');
    }

    const round = await CommitteeRound.findOne({
      where: { id: pay.roundId, committeeId },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });

    const before = auditService.snapshot(pay);
    const id = pay.id;
    await pay.destroy({ transaction });

    await recomputeRoundAndCommitteeStatus(tenantDb, comm, round, transaction);
    const reloaded = await loadCommitteeWithDetails(tenantDb, comm.id, transaction);
    return { beforeSnapshot: before, deletedId: id, roundId: round.id, committee: reloaded };
  });

  await auditService.record(ctx, {
    action: 'committee.payment.delete',
    targetType: 'committee_payment',
    targetId: deletedId,
    before: beforeSnapshot,
    after: null,
  });
  await emitCommitteeUpdated(organizationId, committee.id);

  const serializedCommittee = serializeCommittee(committee, committee.rounds || []);
  const serializedRound = serializedCommittee.rounds.find((r) => r.id === roundId) || null;
  return {
    round: serializedRound,
    committee: serializedCommittee,
  };
};

const recordPayout = async (ctx, committeeId, payload) => {
  const { tenantDb, organizationId } = ctx;
  const { Committee, CommitteeRound } = tenantDb.models;

  const { beforeSnapshot, committee } = await tenantDb.sequelize.transaction(async (transaction) => {
    const comm = await Committee.findByPk(committeeId, {
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!comm) {
      throw createError('Committee not found', 404, 'committee_not_found');
    }
    if (comm.status === 'archived') {
      throw createError('Archived committee cannot record a payout', 409, 'committee_archived');
    }

    const amountMinor = toMinorUnits(payload.amount);
    if (amountMinor <= 0) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'amount', message: 'amount must be greater than zero' },
      ]);
    }

    const todayInTz = computeBusinessDate(new Date(), comm.timezone || DEFAULT_TIMEZONE);
    const receivedDate =
      payload.receivedDate !== undefined && payload.receivedDate !== null && payload.receivedDate !== ''
        ? payload.receivedDate
        : todayInTz;

    if (!isValidCalendarDate(receivedDate)) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'receivedDate', message: 'receivedDate must be a valid YYYY-MM-DD date' },
      ]);
    }
    if (receivedDate > todayInTz) {
      throw fieldError(422, 'validation_error', 'Validation failed', [
        { field: 'receivedDate', message: 'receivedDate cannot be in the future' },
      ]);
    }

    const before = auditService.snapshot(comm);
    const unpaidCount = await CommitteeRound.count({
      where: { committeeId: comm.id, status: { [Op.ne]: 'paid' } },
      transaction,
    });

    await comm.update(
      {
        payoutReceivedAmount: fromMinorUnits(amountMinor),
        payoutReceivedDate: receivedDate,
        payoutNote: payload.note !== undefined ? (payload.note ? String(payload.note).trim() : null) : comm.payoutNote,
        ...(unpaidCount === 0 && comm.status === 'active' ? { status: 'completed' } : {}),
      },
      { transaction }
    );

    const reloaded = await loadCommitteeWithDetails(tenantDb, comm.id, transaction);
    return { beforeSnapshot: before, committee: reloaded };
  });

  await auditService.record(ctx, {
    action: 'committee.payout.record',
    targetType: 'committee',
    targetId: committee.id,
    before: beforeSnapshot,
    after: auditService.snapshot(committee),
  });
  await emitCommitteeUpdated(organizationId, committee.id);

  return serializeCommittee(committee, committee.rounds || []);
};

module.exports = {
  VALID_STATUSES,
  VALID_FREQUENCIES,
  isValidTimezone,
  isValidCalendarDate,
  defaultDueDay,
  generateSchedule,
  buildCommitteeSummary,
  resolveOwnerTimezone,
  resolveCommitteeCurrency,
  createCommittee,
  listCommittees,
  getCommittee,
  updateCommittee,
  archiveCommittee,
  recordRoundPayment,
  updatePayment,
  deletePayment,
  recordPayout,
};
