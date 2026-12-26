# Traveller plan option discounts

## Public contract

The traveller plan APIs retain every existing plan and option field and add `pricingOptions[].discount`:

```json
{
  "type": "PERCENT",
  "value": 16,
  "label": "16% off",
  "amount": 1200,
  "priceBefore": 7500,
  "priceAfter": 6300,
  "monthlyBefore": 2500,
  "monthlyAfter": 2100
}
```

`type` is `PERCENT` or `FIXED`; `value` is the configured rule value. All amounts are in the option's currency units. `amount` is the applied amount after the option's `maxDiscountAmount` cap. `priceBefore` and `priceAfter` describe only the pricing option; they exclude joining and security fees. Monthly values are null for non-month options. `discount` is null when no ACTIVE rule produces a positive discount or when the ACTIVE option is outside its inclusive `effectiveFrom` / `effectiveTo` sale window.

If more than one ACTIVE rule exists, the server selects the rule with the greatest eligible discount amount and never stacks them. The cap and rounding are the same as `membership-pricing.service.calculateQuote`. The first-payment quote rejects an option outside its sale window, so a hidden discount cannot still be charged by that quote.

The field is returned by public `GET /membership-plans`, `GET /membership-plans/:id`, `GET /discovery/businesses/:businessId`, and `GET /discovery/branches/:branchId`. Business and branch detail already share the public pricing summary; both now carry the computed discount. Family pricing-rule summary lines stay server-authored; equal bounds render as `2 members`, and a range renders as `3 to 4 members`.

## Existing response fields and route use

Website business and branch pages read `membershipPlans` from the two discovery detail responses. Flutter's traveller gym/branch detail reads the branch discovery response; the public plan list and plan detail are also used by the app's plan repository. Each option already returns `id`, `membershipPlanId`, `durationUnit`, `durationValue`, `membershipType`, `label`, `price`, `maxDiscountAmount`, `status`, `effectiveFrom`, `effectiveTo`, `createdAt`, and `updatedAt`. The shared public summary adds `displayName`, `audience`, configured `discountType` / `discountValue`, `durationLabel`, `effectiveMonthly` for monthly durations, and plan-level savings; family options also include `familyPlan.summary`. Existing `discountType` / `discountValue` identify a configured active rule and do not state the applied amount or sale-window eligibility. The new `discount` object is the applied, sale-window-aware result.

No separate traveller family-summary endpoint exists: family summary text is embedded on a family pricing option. The production discovery API audit available during this change returned two demo gyms without membership plans; the staging API returned an IIS error. Therefore the real Essential / Plus / Premium catalog and quote could not be inspected from those public endpoints. No plan data was changed.

## Traveller display

The website plan cards and Flutter traveller plan/duration rows show `priceAfter`, the crossed-out `priceBefore`, the server label, and `monthlyAfter` when present. Old API responses with no `discount` continue to show their existing option price and monthly equivalent.

## Regression coverage

`tests/integration/traveller-plan-discount.test.js` covers public list/detail/discovery response parity, no discount, percentage and fixed discounts, cap, expired/not-started sale windows, actual `/subscriptions/quote` parity and untouched joining fee, and family range labels. Web and Flutter tests cover parsing and showing the additive fields.
