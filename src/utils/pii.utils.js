const PRIVATE_KEYS = /email|phone|mobile/i;

const stripPrivateContactFields = (body) => {
  if (body === undefined || body === null) return body;
  const value = JSON.parse(JSON.stringify(body));
  if (Array.isArray(value)) return value.map(stripPrivateContactFields);
  if (typeof value !== 'object') return value;

  const output = {};
  for (const [key, child] of Object.entries(value)) {
    if (PRIVATE_KEYS.test(key)) continue;
    output[key] = stripPrivateContactFields(child);
  }
  return output;
};

// Contactless storage uses a reserved internal address. It is never a client
// response value, even for callers who may normally view member PII.
const redactContactless = (body) => {
  if (body === undefined || body === null) return body;
  if (Array.isArray(body)) return body.map(redactContactless);
  if (typeof body !== 'object') return body;
  if (body instanceof Date) return body;
  const value = typeof body.toJSON === 'function' ? body.toJSON() : body;
  const output = {};
  for (const [key, child] of Object.entries(value)) output[key] = redactContactless(child);
  if (value.contactless === true || value.noContact === true) {
    output.noContact = true;
    output.email = null;
  }
  return output;
};

module.exports = { stripPrivateContactFields, redactContactless };
