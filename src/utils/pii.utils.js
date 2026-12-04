const PRIVATE_KEYS = /email|phone|mobile/i;

const stripPrivateContactFields = (value) => {
  if (Array.isArray(value)) return value.map(stripPrivateContactFields);
  if (!value || typeof value !== 'object') return value;

  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_KEYS.test(key)) continue;
    output[key] = stripPrivateContactFields(child);
  }
  return output;
};

module.exports = { stripPrivateContactFields };
