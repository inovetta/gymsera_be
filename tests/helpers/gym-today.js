'use strict';

const { computeBusinessDate } = require('../../src/services/ledger.service');
const { addDays, DEFAULT_TIMEZONE } = require('../../src/utils/business-date.utils');

/** Return a branch-local calendar date offset from today, matching the server's business-date rule. */
const gymDateFromToday = (offset = 0, timezone = DEFAULT_TIMEZONE, now = new Date()) => {
  const today = computeBusinessDate(now, timezone);
  return Number(offset) === 0 ? today : addDays(today, offset);
};

module.exports = { gymDateFromToday };
