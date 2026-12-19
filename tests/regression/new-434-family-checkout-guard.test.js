const subscriptions = require('../../src/services/subscription.service');

describe('NEW-434 FAMILY checkout boundary', () => {
  test('ordinary first-payment quote and checkout reject FAMILY options in favor of the family group flow', () => {
    expect(() => subscriptions.assertIndividualCheckout('FAMILY')).toThrow(expect.objectContaining({
      statusCode: 409,
      code: 'family_checkout_required',
    }));
  });

  test('ordinary individual options retain their existing checkout path', () => {
    expect(() => subscriptions.assertIndividualCheckout('INDIVIDUAL')).not.toThrow();
  });
});
