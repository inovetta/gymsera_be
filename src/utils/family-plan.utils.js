const memberRangeLabel = (from, to) => {
  const minimum = Number(from);
  const maximum = Number(to);
  if (minimum === maximum) return `${minimum} ${minimum === 1 ? 'member' : 'members'}`;
  return `${minimum} to ${maximum} members`;
};

module.exports = { memberRangeLabel };
