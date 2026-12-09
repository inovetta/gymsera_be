const redactGymGender = (value, canView) => {
  if (canView || value === null || value === undefined) return value;
  const plain = typeof value?.toJSON === 'function' ? value.toJSON() : value;
  if (Array.isArray(plain)) return plain.map((item) => redactGymGender(item, false));
  if (typeof plain !== 'object') return plain;
  const copy = { ...plain };
  delete copy.gymGender;
  for (const [key, child] of Object.entries(copy)) {
    if (child && typeof child === 'object') copy[key] = redactGymGender(child, false);
  }
  return copy;
};

module.exports = { redactGymGender };
