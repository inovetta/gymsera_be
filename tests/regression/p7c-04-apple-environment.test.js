/**
 * P7c item 4 (NEW-173, P1 launch; owner decision R-82).
 *
 * Before P7c one APPLE_IAP_ENVIRONMENT chose one App Store Server API host
 * (apple-billing.service.js#_appleApiBase). With Production set, TestFlight and
 * App Review purchases (always Sandbox) could never be verified, and their
 * Sandbox notifications could not be re-fetched.
 *
 * Now: Production first, Sandbox when Production answers "transaction not found"
 * (Apple's documented order); a notification's own `environment` goes first;
 * the follow-up subscription-status call goes to the environment that found the
 * transaction. APPLE_IAP_ENVIRONMENT=Sandbox keeps a staging server on Sandbox only.
 *
 * No network: axios.get is replaced; the API key is a throwaway EC key written
 * to a temp file (never a real key).
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const appleBilling = require('../../src/services/apple-billing.service');
const billingEvents = require('../../src/services/billing-event.service');
const billingController = require('../../src/controllers/billing.controller');
const errorHandler = require('../../src/middleware/errorHandler');
const requestContext = require('../../src/utils/request-context');
const { logger } = require('../../src/utils/logger');

const PROD = 'https://api.storekit.itunes.apple.com';
const SANDBOX = 'https://api.storekit-sandbox.itunes.apple.com';
const ENV_KEYS = ['APPLE_IAP_KEY_ID', 'APPLE_IAP_ISSUER_ID', 'APPLE_IAP_BUNDLE_ID', 'APPLE_IAP_PRIVATE_KEY_PATH', 'APPLE_IAP_ENVIRONMENT'];

const notFound = () =>
  Object.assign(new Error('Request failed with status code 404'), {
    response: { status: 404, data: { errorCode: 4040010, errorMessage: 'Transaction id not found.' } },
  });

describe('P7c item 4: Apple Production first, Sandbox on transaction-not-found', () => {
  const saved = {};
  let keyDir;
  let calls;
  let authTokens;
  let routes;

  beforeAll(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p7c-apple-'));
    const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const keyPath = path.join(keyDir, 'fake-key.p8');
    fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    Object.assign(process.env, {
      APPLE_IAP_KEY_ID: 'FAKEKEY123', APPLE_IAP_ISSUER_ID: 'fake-issuer', APPLE_IAP_BUNDLE_ID: 'com.gymsera.test',
      APPLE_IAP_PRIVATE_KEY_PATH: keyPath,
    });
  });

  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(keyDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.restoreAllMocks();
    delete process.env.APPLE_IAP_ENVIRONMENT;
    calls = [];
    authTokens = [];
    routes = {};
    jest.spyOn(appleBilling.appleApi, 'verifyAndDecode').mockImplementation((jws) => JSON.parse(jws));
    jest.spyOn(axios, 'get').mockImplementation(async (url, config) => {
      calls.push(url);
      authTokens.push(config.headers.Authorization);
      const hit = Object.keys(routes).find((prefix) => url.startsWith(prefix));
      if (!hit) throw notFound();
      return { data: routes[hit] };
    });
  });

  const tx = (environment) => JSON.stringify({ originalTransactionId: '2000001', transactionId: '2000002', environment });

  test('a Sandbox (TestFlight / App Review) transaction: Production answers not-found, then Sandbox', async () => {
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    const decoded = await appleBilling.appleApi.getTransactionInfo('2000002');
    expect(decoded.environment).toBe('Sandbox');
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`, `${SANDBOX}/inApps/v1/transactions/2000002`]);
  });

  test('a Production transaction is found on Production with one call', async () => {
    routes[`${PROD}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Production') };
    await appleBilling.appleApi.getTransactionInfo('2000002');
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`]);
  });

  test('a Production 401 falls back to Sandbox when APPLE_IAP_ENVIRONMENT is unset and signs a fresh JWT', async () => {
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    const initialNow = 2000000000000;
    const now = jest.spyOn(Date, 'now').mockReturnValue(initialNow);
    axios.get.mockImplementation(async (url, config) => {
      calls.push(url);
      authTokens.push(config.headers.Authorization);
      if (url.startsWith(PROD)) {
        now.mockReturnValue(initialNow + (21 * 60 * 1000)); // the first server token would now be expired
        throw Object.assign(new Error('Private mocked Apple auth response'), { response: { status: 401, data: { errorCode: 4010000 } } });
      }
      return { data: routes[`${SANDBOX}/inApps/v1/transactions/2000002`] };
    });
    const decoded = await appleBilling.appleApi.getTransactionInfo('2000002');
    expect(decoded.environment).toBe('Sandbox');
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`, `${SANDBOX}/inApps/v1/transactions/2000002`]);
    expect(authTokens[1]).not.toBe(authTokens[0]);
    const claims = authTokens.map((token) => jwt.decode(token.replace(/^Bearer /, '')));
    expect(claims[0]).toMatchObject({ iss: 'fake-issuer', bid: 'com.gymsera.test', aud: 'appstoreconnect-v1' });
    expect(claims[1]).toMatchObject({ iss: 'fake-issuer', bid: 'com.gymsera.test', aud: 'appstoreconnect-v1' });
    expect(claims[1].exp - claims[1].iat).toBe(1200);
    expect(claims[0].exp).toBeLessThan(Math.floor(Date.now() / 1000));
    expect(claims[1].exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test('a Production 404 without Apple not-found metadata also falls back when environment is unset', async () => {
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    axios.get.mockImplementation(async (url, config) => {
      calls.push(url);
      authTokens.push(config.headers.Authorization);
      if (url.startsWith(PROD)) throw Object.assign(new Error('Mocked not found'), { response: { status: 404, data: {} } });
      return { data: routes[`${SANDBOX}/inApps/v1/transactions/2000002`] };
    });
    await expect(appleBilling.appleApi.getTransactionInfo('2000002')).resolves.toMatchObject({ environment: 'Sandbox' });
    expect(calls).toHaveLength(2);
  });

  test('a Production 401 is not retried when APPLE_IAP_ENVIRONMENT=Production is explicit', async () => {
    process.env.APPLE_IAP_ENVIRONMENT = 'Production';
    axios.get.mockImplementation(async (url) => {
      calls.push(url);
      throw Object.assign(new Error('Request failed with status code 401'), { response: { status: 401, data: {} } });
    });
    await expect(appleBilling.appleApi.getTransactionInfo('2000002')).rejects.toThrow(/401/);
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`]);
  });

  test('APPLE_IAP_ENVIRONMENT=Production retains its recognized not-found fallback', async () => {
    process.env.APPLE_IAP_ENVIRONMENT = 'Production';
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    axios.get.mockImplementation(async (url, config) => {
      calls.push(url);
      authTokens.push(config.headers.Authorization);
      if (url.startsWith(PROD)) throw notFound();
      return { data: routes[`${SANDBOX}/inApps/v1/transactions/2000002`] };
    });
    await expect(appleBilling.appleApi.getTransactionInfo('2000002')).resolves.toMatchObject({ environment: 'Sandbox' });
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`, `${SANDBOX}/inApps/v1/transactions/2000002`]);
  });

  test('both environments failing maps to 502, not 401, and logs only safe failure fields', async () => {
    const req = { body: { transactionId: '2000002' }, user: { organizationId: 'org-test' }, headers: {} };
    const res = {
      locals: {},
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const next = jest.fn((err) => errorHandler(err, req, res, jest.fn()));
    const log = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    axios.get.mockImplementation(async (url) => {
      calls.push(url);
      const status = url.startsWith(PROD) ? 401 : 404;
      throw Object.assign(new Error('Private mocked Apple error text'), {
        response: { status, data: { errorCode: status === 401 ? 4010000 : 4040010, errorMessage: 'Private mocked Apple body' } },
      });
    });
    await requestContext.run({ requestId: 'req-438-test', req }, () => billingController.syncIosPurchase(req, res, next));
    expect(res.statusCode).toBe(502);
    expect(res.body.error.code).toBe('apple_verification_failed');
    expect(JSON.stringify(res.body)).not.toMatch(/Private mocked Apple/);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      source: 'apple-billing', event: 'sync_verification_failed', transactionId: '2000002',
      environmentsTried: ['Production', 'Sandbox'], appleHttpStatus: 404, appleErrorCode: 4040010,
      appleFailures: [
        { environment: 'Production', httpStatus: 401, errorCode: 4010000 },
        { environment: 'Sandbox', httpStatus: 404, errorCode: 4040010 },
      ],
      requestId: 'req-438-test',
    }), 'Apple purchase verification failed');
    const loggedFields = log.mock.calls[0][0];
    expect(loggedFields).not.toHaveProperty('jwt');
    expect(loggedFields).not.toHaveProperty('signedPayload');
    expect(calls).toHaveLength(2);
  });

  test('an unreachable Apple API maps to 503 without exposing the Axios message', async () => {
    const req = { body: { transactionId: '2000003' }, user: { organizationId: 'org-test' }, headers: {} };
    const res = {
      locals: {},
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    const next = jest.fn((err) => errorHandler(err, req, res, jest.fn()));
    axios.get.mockRejectedValue(Object.assign(new Error('Private mocked network detail'), { code: 'ECONNABORTED' }));
    await billingController.syncIosPurchase(req, res, next);
    expect(res.statusCode).toBe(503);
    expect(res.body.error.code).toBe('apple_unavailable');
    expect(JSON.stringify(res.body)).not.toMatch(/Private mocked network detail/);
  });

  test('the subscription-status call goes to the environment that found the transaction', async () => {
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    routes[`${SANDBOX}/inApps/v1/subscriptions/2000001`] = {
      data: [{ lastTransactions: [{ originalTransactionId: '2000001', status: 1, signedTransactionInfo: tx('Sandbox') }] }],
    };
    const latest = await appleBilling.appleApi.getLatestTransaction('2000002');
    expect(latest.subscriptionStatus).toBe(1);
    expect(calls).toEqual([
      `${PROD}/inApps/v1/transactions/2000002`,
      `${SANDBOX}/inApps/v1/transactions/2000002`,
      `${SANDBOX}/inApps/v1/subscriptions/2000001`,
    ]);
  });

  test('a Production subscription-status 401 retries that same lookup on Sandbox when environment is unset', async () => {
    routes[`${PROD}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Production') };
    routes[`${SANDBOX}/inApps/v1/subscriptions/2000001`] = {
      data: [{ lastTransactions: [{ originalTransactionId: '2000001', status: 1, signedTransactionInfo: tx('Sandbox') }] }],
    };
    axios.get.mockImplementation(async (url, config) => {
      calls.push(url);
      authTokens.push(config.headers.Authorization);
      if (url === `${PROD}/inApps/v1/transactions/2000002`) {
        return { data: routes[url] };
      }
      if (url === `${PROD}/inApps/v1/subscriptions/2000001`) {
        throw Object.assign(new Error('Private mocked Apple auth response'), { response: { status: 401, data: { errorCode: 4010000 } } });
      }
      return { data: routes[`${SANDBOX}/inApps/v1/subscriptions/2000001`] };
    });
    const latest = await appleBilling.appleApi.getLatestTransaction('2000002');
    expect(latest.subscriptionStatus).toBe(1);
    expect(calls).toEqual([
      `${PROD}/inApps/v1/transactions/2000002`,
      `${PROD}/inApps/v1/subscriptions/2000001`,
      `${SANDBOX}/inApps/v1/subscriptions/2000001`,
    ]);
    expect(authTokens[2]).not.toBe(authTokens[1]);
  });

  test('an environment hint (the notification payload, the stored row) is tried first', async () => {
    routes[`${SANDBOX}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Sandbox') };
    await appleBilling.appleApi.getTransactionInfo('2000002', { environment: 'Sandbox' });
    expect(calls).toEqual([`${SANDBOX}/inApps/v1/transactions/2000002`]);
    calls.length = 0;
    await appleBilling.appleApi.getTransactionInfo('2000002', { environment: 'SANDBOX' }); // the row's spelling
    expect(calls).toEqual([`${SANDBOX}/inApps/v1/transactions/2000002`]);
  });

  test('APPLE_IAP_ENVIRONMENT=Sandbox keeps a staging server on Sandbox only', async () => {
    process.env.APPLE_IAP_ENVIRONMENT = 'Sandbox';
    await expect(appleBilling.appleApi.getTransactionInfo('2000002')).rejects.toThrow(/404/);
    expect(calls).toEqual([`${SANDBOX}/inApps/v1/transactions/2000002`]);
  });

  test('APPLE_IAP_ENVIRONMENT=Production still verifies a real Production transaction first', async () => {
    process.env.APPLE_IAP_ENVIRONMENT = 'Production';
    routes[`${PROD}/inApps/v1/transactions/2000002`] = { signedTransactionInfo: tx('Production') };
    await appleBilling.appleApi.getTransactionInfo('2000002');
    expect(calls).toEqual([`${PROD}/inApps/v1/transactions/2000002`]);
  });

  test('a Sandbox App Store notification re-fetches from Sandbox first', async () => {
    const latest = jest.spyOn(appleBilling.appleApi, 'getLatestTransaction').mockResolvedValue({
      // Apple always names the app; NEW-277 refuses a transaction without our bundleId.
      originalTransactionId: '2000001', transactionId: '2000002', productId: 'x', environment: 'Sandbox', bundleId: 'com.gymsera.test',
    });
    jest.spyOn(require('../../src/services/subscription-migration.service'), 'resolveSubscriptionOwner').mockResolvedValue(null);
    const event = {
      provider: 'APPLE', providerEventId: 'n-1', attempts: 0, organizationId: null,
      rawPayload: JSON.stringify({
        signedPayload: JSON.stringify({
          notificationType: 'DID_RENEW',
          data: { environment: 'Sandbox', signedTransactionInfo: tx('Sandbox') },
        }),
      }),
      update: jest.fn().mockResolvedValue(undefined),
    };
    await billingEvents.processEvent(event);
    expect(latest).toHaveBeenCalledWith('2000001', { environment: 'Sandbox' });
    expect(event.update).toHaveBeenCalledWith(expect.objectContaining({ status: 'IGNORED' }));
  });
});
