const { toMinorUnits, toMajorUnitsNumber } = require('../utils/money.utils');
const { createError } = require('../utils/response.utils');

const DURATION_LABELS = Object.freeze({ DAY: 'day', WEEK: 'week', MONTH: 'month', YEAR: 'year' });
const PUBLIC_DISCOUNT_TYPE_BY_RULE_KIND = Object.freeze({ PERCENT: 'PERCENT', FIXED: 'FIXED' });
const normalizeLegacyDuration = (type, value) => {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  const mapping = { DAILY: ['DAY', count], WEEKLY: ['WEEK', count], MONTHLY: ['MONTH', count], QUARTERLY: ['MONTH', count * 3], YEARLY: ['YEAR', count] };
  if (!mapping[type]) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  return { durationUnit: mapping[type][0], durationValue: mapping[type][1] };
};
const durationLabel = ({ durationUnit, durationValue }) => `${durationValue} ${DURATION_LABELS[durationUnit] || 'month'}${Number(durationValue) === 1 ? '' : 's'}`;
const effectiveMonthlyMinor = (priceMinor, option) => {
  if (option.durationUnit !== 'MONTH') return null;
  return Math.floor((Number(priceMinor) + Math.floor(Number(option.durationValue) / 2)) / Number(option.durationValue));
};
const pctDiscountMinor = (subtotalMinor, percent) => {
  const basisPoints = toMinorUnits(percent);
  return Math.floor((subtotalMinor * basisPoints + 5000) / 10000);
};
const optionSellableAt = (option, today) => {
  if (!option || option.status !== 'ACTIVE') return false;
  const from = option.effectiveFrom ? String(option.effectiveFrom).slice(0, 10) : null;
  const to = option.effectiveTo ? String(option.effectiveTo).slice(0, 10) : null;
  return (!from || from <= today) && (!to || to >= today);
};
const assertOptionSellableAt = (option, today) => {
  if (!optionSellableAt(option, today)) throw createError('This pricing option is not available for purchase.', 409, 'pricing_option_inactive');
};
const calculateQuote = ({ option, joiningFeeMinor = 0, securityDepositMinor = 0, joiningFeeIncluded = false, discountCandidates = [], maxDiscountMinor = null, taxLine = null }) => {
  if (!option || !Number.isInteger(Number(option.durationValue)) || Number(option.durationValue) < 1 || !['DAY', 'WEEK', 'MONTH', 'YEAR'].includes(option.durationUnit)) {
    throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  }
  const priceMinor = toMinorUnits(option.price);
  if (priceMinor < 0) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  const subtotalMinor = priceMinor;
  const candidates = discountCandidates.map((candidate, index) => {
    if (!['OPTION_DURATION', 'MANUAL_CONCESSION', 'REFERRAL'].includes(candidate.eligibilityKind)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    if (candidate.eligibilityKind === 'MANUAL_CONCESSION' && (!String(candidate.reason || '').trim() || String(candidate.reason).trim().length > 500)) {
      throw createError('A reason is required for a manual concession.', 422, 'manual_concession_reason_required');
    }
    if (!['PERCENT', 'FIXED'].includes(candidate.kind)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    const amountMinor = candidate.kind === 'PERCENT' ? pctDiscountMinor(subtotalMinor, candidate.value) : toMinorUnits(candidate.value);
    if (amountMinor < 0 || (candidate.kind === 'PERCENT' && Number(candidate.value) > 100) || (candidate.kind === 'FIXED' && amountMinor >= subtotalMinor)) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
    const candidateMax = candidate.maxDiscountMinor == null ? null : Math.max(0, Number(candidate.maxDiscountMinor));
    return { ...candidate, amountMinor: Math.min(subtotalMinor, candidateMax == null ? amountMinor : candidateMax, amountMinor), _precedence: index };
  }).filter((candidate) => candidate.amountMinor > 0).sort((a, b) => b.amountMinor - a.amountMinor || a._precedence - b._precedence);
  let discountMinor = candidates[0]?.amountMinor || 0;
  if (maxDiscountMinor !== null) discountMinor = Math.min(discountMinor, Math.max(0, Number(maxDiscountMinor)));
  discountMinor = Math.min(subtotalMinor, discountMinor);
  const lines = [{ type: 'MEMBERSHIP', description: option.label || durationLabel(option), quantity: 1, unitAmount: toMajorUnitsNumber(priceMinor), amount: toMajorUnitsNumber(priceMinor) }];
  if (joiningFeeIncluded && joiningFeeMinor > 0) lines.push({ type: 'JOINING_FEE', description: 'Joining fee', quantity: 1, unitAmount: toMajorUnitsNumber(joiningFeeMinor), amount: toMajorUnitsNumber(joiningFeeMinor) });
  if (securityDepositMinor > 0) lines.push({ type: 'SECURITY_DEPOSIT', description: 'Security deposit', quantity: 1, unitAmount: toMajorUnitsNumber(securityDepositMinor), amount: toMajorUnitsNumber(securityDepositMinor) });
  if (discountMinor > 0) lines.push({ type: 'DISCOUNT', description: candidates[0].description || 'Discount', quantity: 1, unitAmount: toMajorUnitsNumber(-discountMinor), amount: toMajorUnitsNumber(-discountMinor), metadata: { kind: candidates[0].kind, eligibilityKind: candidates[0].eligibilityKind, ...(candidates[0].metadata || {}) } });
  if (taxLine) lines.push(taxLine);
  const totalMinor = priceMinor + (joiningFeeIncluded ? Number(joiningFeeMinor) : 0) + Number(securityDepositMinor) - discountMinor + (taxLine ? toMinorUnits(taxLine.amount) : 0);
  if (candidates[0]) delete candidates[0]._precedence;
  return { currency: option.currency, durationLabel: durationLabel(option), effectiveMonthly: effectiveMonthlyMinor(priceMinor, option) === null ? null : toMajorUnitsNumber(effectiveMonthlyMinor(priceMinor, option)), joiningFeeIncluded, lines, subtotal: toMajorUnitsNumber(subtotalMinor), discountTotal: toMajorUnitsNumber(discountMinor), taxLine, total: toMajorUnitsNumber(totalMinor), totalMinor, selectedDiscount: candidates[0] || null };
};
const calculateOptionDiscount = ({ option, discountRules = [], today, currency = option?.currency }) => {
  if (!optionSellableAt(option, today)) return null;
  const candidates = discountRules
    .filter((rule) => rule.status === 'ACTIVE')
    .map((rule) => ({ eligibilityKind: 'OPTION_DURATION', kind: rule.kind, value: rule.value }));
  if (!candidates.length) return null;
  const quote = calculateQuote({
    option: { ...option, currency },
    discountCandidates: candidates,
    maxDiscountMinor: option.maxDiscountAmount == null ? null : toMinorUnits(option.maxDiscountAmount),
  });
  if (!quote.selectedDiscount || quote.discountTotal <= 0) return null;
  const selected = quote.selectedDiscount;
  const type = PUBLIC_DISCOUNT_TYPE_BY_RULE_KIND[selected.kind];
  if (!type) throw createError('Pricing option fields are invalid.', 400, 'validation_failed');
  const value = Number(selected.value);
  const amount = quote.discountTotal;
  const priceBefore = quote.subtotal;
  const priceAfter = toMajorUnitsNumber(toMinorUnits(priceBefore) - toMinorUnits(amount));
  const monthlyBeforeMinor = effectiveMonthlyMinor(toMinorUnits(priceBefore), option);
  const monthlyAfterMinor = effectiveMonthlyMinor(toMinorUnits(priceAfter), option);
  const numberLabel = new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(value);
  const amountLabel = new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(amount);
  const label = type === 'PERCENT' ? `${numberLabel}% off` : `${currency || ''}${currency ? ' ' : ''}${amountLabel} off`;
  return {
    type,
    value,
    label,
    amount,
    priceBefore,
    priceAfter,
    monthlyBefore: monthlyBeforeMinor === null ? null : toMajorUnitsNumber(monthlyBeforeMinor),
    monthlyAfter: monthlyAfterMinor === null ? null : toMajorUnitsNumber(monthlyAfterMinor),
  };
};
module.exports = { normalizeLegacyDuration, durationLabel, effectiveMonthlyMinor, calculateQuote, optionSellableAt, assertOptionSellableAt, calculateOptionDiscount };
