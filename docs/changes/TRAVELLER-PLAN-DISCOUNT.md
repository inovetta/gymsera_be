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

## Real-plan audit status

The private tenant database was not reachable from this worktree, and no real plan quote was made. In the supplied example, Premium annual at Rs 36,000 already advertises Rs 12,000 of term savings against 12 × Rs 4,000, while Premium reportedly has a configured 20% rule. If that rule is ACTIVE, in its sale window, and not capped below Rs 7,200, the shared quote calculation would discount the Rs 36,000 option by Rs 7,200 to Rs 28,800; joining and security fees remain separate. That would stack a configured discount on a price that already carries duration savings. The actual eligibility, cap, fee values, and quote result remain unverified.

To audit without changing data, run this query read-only in each relevant gym tenant database. It returns every option and discount rule, including inactive/expired configuration, so the owner can identify the candidate before using an authenticated quote in a test environment.

```sql
SELECT
  mp.id AS plan_id,
  mp.name AS plan_name,
  mp.audience,
  mp.price AS legacy_plan_price,
  mp.joining_fee,
  mp.security_fee,
  po.id AS pricing_option_id,
  po.label,
  po.membership_type,
  po.duration_unit,
  po.duration_value,
  po.price AS option_price,
  CASE
    WHEN po.duration_unit = 'MONTH' THEN ROUND(po.price / po.duration_value, 2)
    WHEN po.duration_unit = 'YEAR' THEN ROUND(po.price / (po.duration_value * 12), 2)
    ELSE NULL
  END AS monthly_before,
  po.max_discount_amount,
  po.status AS option_status,
  po.effective_from AS on_sale_from,
  po.effective_to AS on_sale_until,
  dr.id AS discount_rule_id,
  dr.kind AS discount_type,
  dr.value AS discount_value,
  dr.priority,
  dr.status AS discount_status
FROM membership_plans AS mp
JOIN membership_pricing_options AS po
  ON po.membership_plan_id = mp.id
LEFT JOIN membership_pricing_discount_rules AS dr
  ON dr.pricing_option_id = po.id
WHERE mp.name IN ('Essential', 'Plus', 'Premium Men', 'Premium Women')
ORDER BY mp.name, po.duration_unit, po.duration_value, po.label, dr.id;
```

## Traveller display

The website plan cards and Flutter traveller plan/duration rows show `priceAfter`, the crossed-out `priceBefore`, the server label, and `monthlyAfter` when present. Old API responses with no `discount` continue to show their existing option price and monthly equivalent.

## Regression coverage

`tests/integration/traveller-plan-discount.test.js` covers public list/detail/discovery response parity, no discount, percentage and fixed discounts, cap, expired/not-started sale windows, actual `/subscriptions/quote` parity and untouched joining fee, and family range labels. Web and Flutter tests cover parsing and showing the additive fields.
