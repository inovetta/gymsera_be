# Traveller plan option discounts

## Public contract

The public plan APIs expose a server-computed `pricingOptions[].discount` object:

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

`type` is `PERCENT` or `FIXED`; `value` is the configured rule value. All amounts are in the option's currency units. `amount` is the applied amount after the option's `maxDiscountAmount` cap. `priceBefore` and `priceAfter` apply only to the pricing option and exclude joining and security fees. Monthly values are null for non-month options. The server uses the quote calculation, selects the highest eligible ACTIVE rule, never stacks rules, and honors the option sale window and cap. The discount is null if there is no eligible discount, the option is not sellable, or a persisted invalid discount rule makes that option's preview fail. A preview failure logs a constant warning with no personal or option data and does not fail the response.

Branch detail carries the selected branch into the preview, matching the branch currency and business date used by its quote. Business detail uses its regular primary branch context. All values use the same rounding and calculation as first-payment quote discounts.

## Public pricing-option allowlist

Every pricing option returned by public `GET /membership-plans`, `GET /membership-plans/:id`, `GET /discovery/businesses/:businessId`, and `GET /discovery/branches/:branchId` has exactly these top-level fields:

`id`, `membershipPlanId`, `durationUnit`, `durationValue`, `membershipType`, `label`, `displayName`, `price`, `currency`, `maxDiscountAmount`, `status`, `effectiveFrom`, `effectiveTo`, `audience`, `discountType`, `discountValue`, `durationLabel`, `effectiveMonthly`, `discount`, `savings`, `familyPlan`.

`discount` has exactly `type`, `value`, `label`, `amount`, `priceBefore`, `priceAfter`, `monthlyBefore`, and `monthlyAfter`. `discount.type` is always `PERCENT` or `FIXED`; the stored `FIXED` rule kind is explicitly mapped to the public `FIXED` value. `familyPlan` has `id`, `name`, `capacity`, `minMembers`, `maxMembers`, `allowUnderfilledActivation`, `pricingMethod`, `pricingRules`, and `summary`. Nested pricing-rule keys are restricted by method: `PERCENT_BY_SIZE` uses `minMembers`, `maxMembers`, `percent`; `FIXED_PACKAGE_BY_SIZE_AND_DURATION` uses `memberCount`, `durationUnit`, `durationValue`, `amount`; `PRIMARY_PLUS_PER_ADDITIONAL` uses `durationUnit`, `durationValue`, `primaryAmount`, `perAdditionalAmount`. Audit fields (`createdBy`, `updatedBy`, `createdAt`, `updatedAt`) and host-only fields are excluded.

Existing option `savings` keeps `amount`, `percent`, and `comparisonLabel`. When the option has an active discount, those values compare the matching monthly price multiplied by the term with `discount.priceAfter`; otherwise they continue comparing against the list price. The plan-level savings summary follows the same calculation for its representative option.

Fixed discount rules must be positive and strictly lower than the option price. Lowering an option price below an existing ACTIVE fixed rule returns HTTP 422 until the rule is updated or removed. Percent values remain 0–100 inclusive. Reads still handle invalid historical rows defensively.

Family percent summary text renders an equal range as `2 members` and a range as `3 to 4 members`, rather than `2-2 members`.

## Quote availability

First-payment quotes reject inactive or out-of-window pricing options on traveller `GET /subscriptions/quote`, staff/host `POST /host/subscriptions/quote`, traveller `POST /families/quote`, and staff family `POST /host/families/staff/quote`. These checks use the selected branch's business date. Renewal quotes are unchanged and do not use the first-payment sale-window check.

## Existing client fields

The website reads `pricingOptions[].savings.amount`, `.percent`, and `.comparisonLabel` for the saving amount and comparison text, and the plan-level `savings` summary for the plan card summary. It also reads option `effectiveMonthly`. The Flutter traveller draft parses `pricingOptions[].discount` into `PricingDiscount`; `PlanOptionsView` displays its `label` and `priceAfter`. The allowlist retains the website and Flutter traveller fields and other existing option fields; neither traveller client reads option audit UUIDs or timestamps.

No separate traveller family-summary endpoint exists. Family summary text is embedded in the family pricing option.

## Real-plan audit status

The private tenant database was not reachable from this worktree, so the Essential, Plus, Premium Men, and Premium Women options and their real quote results could not be read. No plan data was changed. In the supplied example, Premium annual at Rs 36,000 already advertises Rs 12,000 of term savings against 12 × Rs 4,000, while Premium reportedly has a configured 20% rule. If that rule is ACTIVE, in its sale window, and not capped below Rs 7,200, the shared quote calculation would discount the Rs 36,000 option by Rs 7,200 to Rs 28,800; joining and security fees remain separate. That would apply a configured discount on a price that already carries duration savings, but actual rule status, cap, fees, and quote remain unverified.

Read-only query for each relevant tenant database:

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

## Regression coverage

`tests/integration/traveller-plan-discount.test.js` covers public response allowlist and parity, absent/expired/not-started discounts, percent and fixed rules, cap, real quote parity and unchanged joining fee, invalid legacy row isolation, branch-specific currency and sale date, fixed-rule create/update/price-change rejection, and family range labels.
