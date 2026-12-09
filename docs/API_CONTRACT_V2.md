# API contract v2 (frozen): Organization › Business › Branch, clean names

Status: **FROZEN 2026-11-22** (decision R-120). App, CMS and website build against this file; the server implements it
(spec §13 NEW-305 to NEW-311 and NEW-303). A change to this file needs the owner's word and a dated row in §9.
Basis: `gymsera_be` `origin/main` `e966d2e` (471 routes read from the live Express router, body keys from each route's
SEC-06 allow-list), the enterprise spec (`ENTERPRISE_ORG_BUSINESS_BRANCH.md`, R-119 + R-120) and
`NAMING_AND_DATA_DICTIONARY.md` (decided).

**Cut-over, no compatibility.** Nothing old is kept: no alias route, no old key, no old value. Older builds are stopped
by the force-update gate at the cut-over (enterprise spec §2.4). The one contract kept as it is: `GET /meta/app-config`
and `GET /meta/error-copy` (paths and keys).

---

## 1. Rules for every endpoint

1. **Base path, envelope, auth unchanged.** `/api/v1`; responses `{ success, message, data }` (errors
   `{ success: false, message, code, errors?, data? }`); `Authorization: Bearer <access token>`.
2. **Header** `X-Tenant-Id` → **`X-Organization-Id`** (same meaning: the organization the request acts in).
3. **Access-token claim** `tenantId` → **`organizationId`**. A token without the new claim gets 401; the client refreshes
   (the refresh builds the token from the database).
4. **Three ids, one meaning each.** `organizationId` (an `organizations` row), `businessId` (one business: option S,
   `businesses.id` = `business_listings.id`), `branchId`. No route or key accepts "either id" any more (F1, F4).
5. **Path parameters are named after what they hold**: `:organizationId`, `:businessId`, `:branchId`
   (never `:id` for these three).
6. **Names.** Inside an entity's own object the name is `name` (organization, business). On any other object it is
   `organizationName`, `businessName`, `branchName`. The traveller label "<Business> · <Branch>" is `displayName`.
   `title` stays only for real titles (announcements, notifications, expenses, reviews).
7. **The organization name never reaches a traveller** (enterprise D3). No traveller response carries
   `organizationName`, an `organization` object or a `tenant` object.
8. The renames of §2 apply everywhere: request bodies, query strings, path parameters, response bodies, nested objects,
   socket payloads and error `data`.

## 2. Global key renames

| Before | After | Where it meant |
|---|---|---|
| `tenantId` | `organizationId` | the organization (also JWT claim, query, socket room `tenant:<id>` → `organization:<id>`) |
| `tenantCode` | `organizationCode` | organization code (new codes start `ORG-`) |
| `businessName` (on a tenant / host object) | `organizationName` | the organization's own name |
| `brandName` | `organizationName` | same value (R-112 brand = organization name) |
| `gymName` (organization draft: `/tenants…`, host status) | `firstBusinessName` | Become a Host draft of the first business |
| `gymDescription` (organization draft) | `firstBusinessDescription` | |
| `gymName`, `gymDescription` (Add Business / edit business body) | `businessName`, `businessDescription` | the business being created or edited |
| `gymName` (any response naming a business: subscriptions, admin, payments) | `businessName` | |
| `gymName` (workspace / staff invite / data export: the organization) | `organizationName` | |
| `mainBranchDataJson`, `mainBranchData` | `firstBranchDraft` | first-branch draft |
| `mainBranchCurrency` | `firstBranchCurrency` | |
| `gymListingId`, `listingId`, `gymId`, `organizationId` (when it held a business) | `businessId` | the one business id |
| `toListingId` | `toBusinessId` | reserved-slot transfer |
| `title` (business), `shortDescription` (business) | `name`, `description` | on the business object |
| `title` (branch card, "<Business> · <Branch>") | `displayName` | discovery |
| `organizationName` (when it held a business name) | `businessName` | discovery, last-branch warning |
| `organization` (nested object holding a business) | `business` | discovery branch card |
| `organizations` (discovery list key) | `businesses` | |
| `gym` (detail response key) | `business` | `GET /discovery/businesses/:businessId` |
| `organizationBranches`, `organizationReservedSlots` | `businessBranches`, `businessReservedSlots` | branch quota with `businessId` |
| `branchesCount` | `branchCount` | top businesses |
| `branchId` (on the business object) | `primaryBranchId` | |
| `maxOrganizations` | `maxBusinesses` | legacy packages |
| `tenantSubscriptionId` | `organizationSubscriptionId` | plan payment requests, platform invoices |
| `confirmOrganizationDeletion` | `confirmBusinessDeletion` | deleting a business's last branch |
| `listingComplete` | `firstBusinessComplete` | host status |
| `tenant` (nested object) | `organization` (host / admin only), removed from traveller responses | |
| `ownerName` (top hosts) | removed | top businesses show the business, not the person |

**Removed with no replacement:** `gymListingId` on branches (F1), `refundsAllowed` / `refundWindowDays` on the
business profile (on the branch now), `gyms` (duplicate list key of the business-branches response), compound ids
`tenantId:listingId` (F7), the `branchSource: 'new'` Add Business body (the first branch is always held).

## 3. Objects

Key lists below are the model attributes after the renames, plus computed keys. Keys not listed are not sent.

#### Organization (host view: `GET /organizations/me`, `PATCH /organizations/me`, inside admin organization objects)

`id`, `organizationCode` (was `tenantCode`), `organizationName` (was `businessName`), `ownerUserId`, `email`, `phone`, `cityId`, `areaId`, `areaStatus`, `areaRequestId`, `address`, `firstBusinessName` (was `gymName`), `firstBusinessDescription` (was `gymDescription`), `logoUrl`, `coverImageUrl`, `genderType`, `latitude`, `longitude`, `firstBranchDraft` (was `mainBranchDataJson`), `firstBranchCurrency` (was `mainBranchCurrency`), `paymentMethod`, `bankTransferRef`, `status`, `kycStatus`, `onboardingStep`, `kycDocumentsJson`, `selectedPackageId`, `approvedAt`, `approvedBy`, `rejectedAt`, `rejectedBy`, `rejectionReason`, `provisioningState`, `provisioningLockedUntil`, `provisioningError`, `deletionRequestedAt`, `deletionScheduledFor`, `deletedAt`, `statusBeforeDeletion`, `paymentDetailsJson`, `paymentDetailsUpdatedAt`, `permissionVersion`, `createdAt`, `updatedAt`, `pendingArea` (computed)

Never sent: `dbName`, `connectionStringEncrypted`, `provisioningLockToken`. `kycDocumentsJson` is the list of file names only (as today).

#### Business (host and admin view: `/host/businesses…`, `/admin/businesses…`)

`id`, `organizationId` (was `tenantId`), `primaryBranchId` (was `branchId`), `cityId`, `areaId`, `areaStatus`, `areaRequestId`, `name` (was `title`), `description` (was `shortDescription`), `logoUrl`, `coverImageUrl`, `genderType`, `averageRating`, `latitude`, `longitude`, `isFeatured`, `contactPhone`, `website`, `facilitiesJson`, `imagesJson`, `category`, `establishedYear`, `floorArea`, `postalCode`, `country`, `minPrice`, `status`, `reservedSlots`, `rejectionReason`, `rejectedAt`, `rejectedBy`, `createdAt`, `updatedAt`, `kycStatus` (new), `kycDocuments` (new), `kycSubmittedAt` (new), `approvedAt` (new), `verifiedAt` (new), `businessVerified` (new), `canReceiveBranches` (new), `branchCount` (new, list/detail only), `heldFirstBranch` (new), `missingForApproval` (new), `firstBranchDraft` (new), `pendingArea` (computed, host list/detail and admin detail only)

`id` is the one business id (option S): the same value names the tenant-database row. Removed: `gymListingId`, `gymId`, `travellerVisible` (unused by clients). Route-scoped keys: `branchCount` is sent on `GET /host/businesses` and `GET /host/businesses/:businessId`; `pendingArea` is sent on `GET /host/businesses`, `GET /host/businesses/:businessId`, and `GET /admin/businesses/:businessId`.

#### BusinessProfile (staff view of the tenant-database row: `/organizations/me/businesses/:businessId/profile`)

`id`, `name`, `description`, `contactPhone`, `contactEmail`, `website`, `genderType`, `logoUrl`, `coverImageUrl`, `socialLinksJson`, `imagesJson`, `createdAt`, `updatedAt`

Removed: `gymListingId` (same id now), `refundsAllowed` / `refundWindowDays` (the refund policy is on the branch).

#### Branch (every branch object a host, staff or admin route sends)

`id`, `businessId` (was `gymId`), `branchName`, `address`, `cityId`, `areaId`, `latitude`, `longitude`, `googlePlaceId`, `openingTime`, `closingTime`, `phone`, `timezone`, `currency`, `facilitiesJson`, `imagesJson`, `tagline`, `category`, `tagsJson`, `description`, `establishedYear`, `floorArea`, `addressLine1`, `addressLine2`, `postalCode`, `country`, `status`, `travelerVisibilityStatus`, `deactivationReason`, `deactivatedAt`, `deactivatedBy`, `adminSuspended`, `adminSuspendedReason`, `adminSuspendedAt`, `adminSuspendedBy`, `billingLockedAt`, `billingLockReason`, `pausedAt`, `pausedBy`, `createdAt`, `updatedAt`, `refundsAllowed` (new), `refundWindowDays` (new), `hours` (computed), `utcOffsetMinutes` (computed), `hoursToday` (computed), `openNow` (computed), `openNowFor` (computed), `nextChange` (computed)

Removed: `gymListingId` (use `businessId`; the column is dropped, F1).

#### OrganizationSubscription (GymsEra plan: `/host/subscription/current`, admin subscriptions)

`id`, `organizationId` (was `tenantId`), `platformPackageId`, `billingPlanId`, `platform`, `branchCount`, `productId`, `externalOriginalTransactionId`, `externalTransactionId`, `environment`, `lastVerifiedAt`, `startDate`, `endDate`, `amount`, `currency`, `billingCycle`, `status`, `autoRenew`, `paymentStatus`, `bankTransferRef`, `overQuotaCount`, `statusNote`, `pendingChange`, `duplicateBilling`, `entitlementEndedAt`, `createdAt`, `updatedAt`

#### MembershipPlan

`id`, `businessId` (was `gymId`), `branchId`, `name`, `description`, `durationType`, `durationValue`, `price`, `joiningFee`, `securityFee`, `visitLimit`, `freezeLimitDays`, `isTrial`, `status`, `isDeactivated`, `isPublic`, `isFeatured`, `posterUrl`, `createdAt`, `updatedAt`

#### MemberSubscriptionSummary (`/me/subscriptions` list rows; index row)

`id`, `userId`, `organizationId` (was `tenantId`), `businessId` (was `gymListingId`), `branchId` (new, A3 J3), `subscriptionId`, `businessName` (was `gymName`), `planName`, `startDate`, `endDate`, `status`, `createdAt`, `updatedAt`

#### BranchCard (discovery lists: `/discovery/branches`, `/branches/featured`, `/top-rated`, `/nearby`, `/map`, `/discovery/businesses/:businessId/branches`)

`id` (= `branchId`), `branchId`, `businessId` (was `gymId` / `gymListingId`), `organizationId` (was `tenantId`),
`cityId`, `areaId`, `displayName` (was `title`), `businessName` (was `organizationName`), `branchName`,
`businessVerified` (new, D11), `description` (was `shortDescription`), `logoUrl`, `coverImageUrl`,
`business { name, description, logoUrl, coverImageUrl }` (was `organization`), `genderType`, `averageRating`,
`reviewCount`, `latitude`, `longitude`, `isFeatured`, `contactPhone`, `website`, `facilitiesJson`, `imagesJson`,
`category`, `minPrice`, `currency`, `status`, `createdAt`, `city { id, name }`, `area { id, name, cityId }`,
`openingTime`, `closingTime`, `hours`, `timezone`, `utcOffsetMinutes`, `hoursToday`, `openNow`, `openNowFor`,
`nextChange`. Only branches of a business with `status = ACTIVE` **and** `kycStatus = APPROVED` (enterprise §1.4).

#### BusinessPublic (`GET /discovery/businesses/:businessId` → `{ business, membershipPlans }`)

`business`: `id`, `organizationId`, `primaryBranchId`, `cityId`, `areaId`, `name`, `description`, `logoUrl`,
`coverImageUrl`, `genderType`, `averageRating`, `reviewCount`, `latitude`, `longitude`, `isFeatured`, `contactPhone`,
`website`, `facilitiesJson`, `imagesJson`, `category`, `establishedYear`, `floorArea`, `postalCode`, `country`,
`minPrice`, `currency`, `businessVerified`, `city`, `area`, `host { id, fullName, profileImageUrl, createdAt }`
(was `tenant.owner`; the person, never the organization name), `branches: [Branch]`.
`membershipPlans: [MembershipPlan + currency]`. Not sent: `tenant`, `organizationName`, `kyc*`, `reservedSlots`,
`rejection*`, `firstBranchDraft`.

#### BranchDetail (`GET /discovery/branches/:branchId` → `{ branch, business, membershipPlans }`, new)

`branch`: BranchCard keys; `business`: BusinessPublic keys without `branches`; `membershipPlans`: the plans sold at
this branch.

#### TopBusiness (`GET /discovery/top-businesses` → `[TopBusiness]`)

`id` (= `businessId`), `businessId`, `organizationId`, `businessName`, `businessVerified`, `logoUrl`, `coverImageUrl`,
`averageRating`, `reviewCount`, `branchCount`, `branches: [BranchCard]`. One row per business.

#### HostStatus (`GET /host/status`)

`status`, `nextAction`, `organizationId` (was `tenantId`), `organizationName` (was `brandName`),
`firstBusinessName` (was `gymName`), `applicationSubmitted`, `firstBusinessComplete` (was `listingComplete`),
`payment { done, entitled, method }`, `plan`, `verification { status, verified }`, `rejectionReason`, `area` (A3 J5; was written `pendingArea`),
`nextStep` (NEW-303 M3e, R-121): `null`, or for an approved organization whose first business still holds its first
branch `{ key, businessId }` with `key` = `upload_proof_of_premises` (no proof of premises uploaded yet; upload at
`POST /host/businesses/:businessId/kyc-documents`) or `wait_for_business_approval` (uploaded; the business waits for
the admin).

#### BranchQuota (`GET /host/branch-quota[?businessId=]`)

`maxBranches`, `usedBranches`, `remainingBranches`, `activeBranches`, `buildableBranches`, `overQuotaCount`,
`overQuotaGraceDays`, `overQuotaGraceRemainingDays`, `isOverQuotaGraceExpired`,
`pool { max, used, reserved, free }` (new, organization-wide); with `businessId`: `businessBranches`,
`businessReservedSlots` (were `organization…`). `GET /host/business-quota` (was `organization-quota`) answers the
same keys for one business.

#### Workspace (`GET /me/context`, organization switcher)

`organizations: [{ organizationId (was tenantId), name (= organization name; was gymName || businessName),
isOwner, role { key, name, displayName, level }, scopeType ('ORG' | 'BRANCH'), orgPermissions, branches,
pendingApprovals }]`. ("org" in RBAC already means the organization; unchanged.)

#### Add Business request (`POST /host/businesses`) (superseded by A2 H2: nested `firstBranch`)

`businessName`, `businessDescription`, `genderType`, `contactPhone`, `logoUrl`, `coverImageUrl`, `images`,
`facilitiesJson`, and the held first branch: `address`, `cityId`, `areaId` or `areaRequestId` (one required),
`googlePlaceId`, `latitude`, `longitude`, `hours` (or `openingTime` / `closingTime`), `packages`. Answer:
`{ business: Business, branch: null, heldFirstBranch: true }`; 403 `branch_limit_reached` when no unit is free.
No logo or cover is copied from the organization or another business (F9).

#### Refund policy (`GET|PUT /subscriptions/staff/refund-policy`)

Query / body: `branchId` **or** `applyToAllBranches: true`; body `refundsAllowed`, `refundWindowDays`. Answer
`{ branchId, refundsAllowed, refundWindowDays }`, bulk `{ updatedBranchIds: [...], skippedBranchIds: [...] }`.
Neither id → 422 `branch_required`.

## 4. Routes before → after

All 471 routes of `origin/main`, in router order. "(same)" = path unchanged (the key renames of §2 still apply).
Body keys are the route's declared allow-list after §2; a route with none declares no body or validates it
another way (its validator file). Query parameters follow §2 (`?gymListingId=` → `?businessId=`,
`?organizationId=` → `?businessId=`, `?tenantId=` → `?organizationId=`, `?gymId=` → `?businessId=`).

| # | Method | Before (`/api/v1` …) | After (`/api/v1` …) | Body keys after (declared allow-list) | Note |
|---|---|---|---|---|---|
| 1 | GET | `/health` | (same) |  |  |
| 2 | GET | `/health/tenant-schema` | (same) |  |  |
| 3 | GET | `/system/socket-status` | (same) |  |  |
| 4 | GET | `/system/fcm-status` | (same) |  |  |
| 5 | POST | `/auth/register` | (same) | `email`, `fullName`, `password`, `phone` |  |
| 6 | POST | `/auth/otp/verify` | (same) | `code`, `email` |  |
| 7 | POST | `/auth/otp/resend` | (same) | `email` |  |
| 8 | POST | `/auth/login` | (same) | `email`, `password` |  |
| 9 | POST | `/auth/social/google` | (same) | `idToken` |  |
| 10 | POST | `/auth/social/google/staff` | (same) | `idToken` |  |
| 11 | POST | `/auth/social/apple` | (same) | `authorizationCode`, `email`, `fullName`, `identityToken`, `userIdentifier` |  |
| 12 | POST | `/auth/refresh` | (same) | `refreshToken` |  |
| 13 | POST | `/auth/password-reset/request` | (same) | `email` |  |
| 14 | POST | `/auth/password-reset/confirm` | (same) | `code`, `email`, `password` |  |
| 15 | GET | `/auth/me` | (same) |  |  |
| 16 | POST | `/auth/logout` | (same) | `refreshToken` |  |
| 17 | GET | `/auth/sessions` | (same) |  |  |
| 18 | DELETE | `/auth/sessions/:id` | (same) |  |  |
| 19 | DELETE | `/auth/sessions` | (same) |  |  |
| 20 | GET | `/auth/tenant-invitations/verify` | **`/auth/organization-invitations/verify`** |  |  |
| 21 | POST | `/auth/tenant-invitations/accept` | **`/auth/organization-invitations/accept`** | `fullName`, `password`, `phone`, `token` |  |
| 22 | GET | `/cities/` | (same) |  |  |
| 23 | GET | `/cities/:id/areas` | (same) |  |  |
| 24 | POST | `/cities/` | (same) | `imageUrl`, `isActive`, `name` |  |
| 25 | PATCH | `/cities/:id` | (same) | `imageUrl`, `isActive`, `name` |  |
| 26 | POST | `/cities/:id/areas` | (same) | `imageUrl`, `name` |  |
| 27 | PATCH | `/cities/:id/areas/:areaId` | (same) | `imageUrl`, `name` |  |
| 28 | DELETE | `/cities/:id` | (same) |  |  |
| 29 | DELETE | `/cities/:id/areas/:areaId` | (same) |  |  |
| 30 | POST | `/cities/:id/image` | (same) |  |  |
| 31 | POST | `/cities/:id/areas/:areaId/image` | (same) |  |  |
| 32 | GET | `/places/autocomplete` | (same) |  |  |
| 33 | GET | `/places/details/:placeId` | (same) |  |  |
| 34 | GET | `/places/reverse-geocode` | (same) |  |  |
| 35 | POST | `/places/area-requests/check` | (same) | `cityId`, `name` |  |
| 36 | POST | `/places/area-requests` | (same) | `cityId`, `confirmNotListed`, `name` |  |
| 37 | GET | `/places/area-requests/:id` | (same) |  |  |
| 38 | POST | `/places/areas` | (same) | `cityId`, `name` |  |
| 39 | GET | `/platform-packages/` | (same) |  |  |
| 40 | GET | `/platform-packages/:id` | (same) |  |  |
| 41 | POST | `/platform-packages/` | (same) | `billingCycle`, `description`, `featureFlags`, `featureFlagsJson`, `maxBranches`, `maxMembers`, `maxBusinesses` (was `maxOrganizations`), `maxTrainers`, `name`, `price` |  |
| 42 | PATCH | `/platform-packages/:id` | (same) | `billingCycle`, `description`, `featureFlagsJson`, `maxBranches`, `maxMembers`, `maxBusinesses` (was `maxOrganizations`), `maxTrainers`, `name`, `price`, `status` |  |
| 43 | GET | `/tenants/me` | **`/organizations/me`** |  |  |
| 44 | PATCH | `/tenants/me` | **`/organizations/me`** | `areaId`, `areaRequestId`, `organizationName` (was `businessName`), `cityId`, `email`, `phone` |  |
| 45 | POST | `/tenants/register` | **`/organizations/register`** | `areaId`, `areaRequestId`, `organizationName` (was `businessName`), `cityId`, `email`, `phone` | new organization codes `ORG-` (D-5, F8) |
| 46 | POST | `/tenants/:id/gym-profile` | **`/organizations/:organizationId/first-business`** | `organizationName` (was `businessName`), `firstBusinessName` (was `gymName`), `firstBusinessDescription` (optional; was `gymDescription`), `firstBranch` (`FirstBranch`, A2 H2 / A3 J10), `genderType` (optional), `logoUrl` (optional), `coverImageUrl` (optional) | `kycDocumentsJson` removed (A3 J14) |
| 47 | POST | `/tenants/:id/select-package` | **`/organizations/:organizationId/select-package`** | `packageId` |  |
| 48 | POST | `/tenants/:id/onboarding-images` | **removed** (A3 J16) |  | A first-time host uploads photos through `POST /host/staging-images` (J13) and sends the URLs as `firstBranch.imagesJson` |
| 49 | PUT | `/tenants/:id/onboarding-images` | **removed** (A3 J16) |  | Photos are part of `firstBranch.imagesJson` (replace by sending the whole list in the first-business body) |
| 50 | POST | `/tenants/:id/reapply` | **`/organizations/:organizationId/reapply`** |  |  |
| 51 | POST | `/tenants/:id/finalize` | **`/organizations/:organizationId/finalize`** | `bankTransferRef`, `paymentMethod` |  |
| 52 | POST | `/tenants/:id/kyc-documents` | **`/organizations/:organizationId/kyc-documents`** | `documentType` |  |
| 53 | GET | `/tenants/:id/kyc-documents` | **`/organizations/:organizationId/kyc-documents`** |  |  |
| 54 | GET | `/tenants/:id/kyc-documents/:documentId/stream` | **`/organizations/:organizationId/kyc-documents/:documentId/stream`** |  |  |
| 55 | DELETE | `/tenants/:id/kyc-documents/:documentId` | **`/organizations/:organizationId/kyc-documents/:documentId`** |  |  |
| 56 | GET | `/billing/plans` | (same) |  |  |
| 57 | GET | `/billing/bank-instructions` | (same) |  |  |
| 58 | POST | `/billing/purchase-intent` | (same) | `billingCycle`, `planId`, `platform`, `targetPlanId`, `targetPlatform` |  |
| 59 | POST | `/billing/ios/sync` | (same) | `businessId` (was `organizationId`), `transactionId` |  |
| 60 | GET | `/billing/downgrade-preview` | (same) |  |  |
| 61 | PUT | `/billing/downgrade-choice` | (same) | `billingPlanId`, `keepBranchIds` |  |
| 62 | POST | `/billing/webhooks/apple` | (same) |  |  |
| 63 | POST | `/billing/android/sync` | (same) | `businessId` (was `organizationId`), `productId`, `purchaseToken` |  |
| 64 | POST | `/billing/webhooks/google` | (same) |  |  |
| 65 | POST | `/billing/stripe/checkout-session` | (same) | `billingCycle`, `billingPlanId`, `cancelUrl`, `currency`, `successUrl` |  |
| 66 | GET | `/billing/stripe/session/:id` | (same) |  |  |
| 67 | POST | `/billing/stripe/change-plan` | (same) | `billingCycle`, `billingPlanId` |  |
| 68 | POST | `/billing/stripe/portal-session` | (same) | `returnUrl` |  |
| 69 | POST | `/billing/webhooks/stripe` | (same) |  |  |
| 70 | GET | `/admin/billing-plans/` | (same) |  |  |
| 71 | GET | `/admin/billing-plans/:id` | (same) |  |  |
| 72 | POST | `/admin/billing-plans/` | (same) | `androidAnnualBasePlanId`, `androidMonthlyBasePlanId`, `androidProductId`, `annualPrice`, `branchCount`, `currency`, `iosAnnualProductId`, `iosMonthlyProductId`, `isActive`, `monthlyPrice`, `sortOrder` |  |
| 73 | PATCH | `/admin/billing-plans/:id` | (same) | `androidAnnualBasePlanId`, `androidMonthlyBasePlanId`, `androidProductId`, `annualPrice`, `branchCount`, `currency`, `iosAnnualProductId`, `iosMonthlyProductId`, `isActive`, `monthlyPrice`, `sortOrder` |  |
| 74 | POST | `/admin/billing-plans/:id/sync-stripe` | (same) |  |  |
| 75 | POST | `/admin/billing-plans/:id/mark-synced` | (same) | `provider` |  |
| 76 | PUT | `/admin/billing-plans/:id/prices/:currency` | (same) | `annualPrice`, `monthlyPrice`, `stripeAnnualPriceId`, `stripeMonthlyPriceId` |  |
| 77 | DELETE | `/admin/billing-plans/:id/prices/:currency` | (same) |  |  |
| 78 | POST | `/admin/billing-plans/:id/prices/:currency/sync-stripe` | (same) |  |  |
| 79 | POST | `/admin/tenants` | **`/admin/organizations`** | `organizationName` (was `businessName`), `cityId`, `email`, `ownerEmail`, `ownerFullName`, `ownerPhone`, `packageId`, `phone` |  |
| 80 | GET | `/admin/tenants` | **`/admin/organizations`** |  |  |
| 81 | GET | `/admin/tenants/:id` | **`/admin/organizations/:organizationId`** |  |  |
| 82 | POST | `/admin/tenants/:id/approve` | **`/admin/organizations/:organizationId/approve`** | `photosChecked` |  |
| 83 | DELETE | `/admin/tenants/:id/approval-photos` | **`/admin/organizations/:organizationId/approval-photos`** | `imageUrl` |  |
| 84 | POST | `/admin/tenants/:id/reject` | **`/admin/organizations/:organizationId/reject`** | `reason` |  |
| 85 | POST | `/admin/tenants/:id/suspend` | **`/admin/organizations/:organizationId/suspend`** | `reason` |  |
| 86 | POST | `/admin/tenants/:id/reactivate` | **`/admin/organizations/:organizationId/reactivate`** |  |  |
| 87 | GET | `/admin/tenants/:id/branches` | **`/admin/organizations/:organizationId/branches`** |  |  |
| 88 | PATCH | `/admin/tenants/:id/branches/:branchId/status` | **`/admin/organizations/:organizationId/branches/:branchId/status`** | `reason`, `status` |  |
| 89 | POST | `/admin/tenants/:id/branches/:branchId/suspend` | **`/admin/organizations/:organizationId/branches/:branchId/suspend`** | `reason` |  |
| 90 | POST | `/admin/tenants/:id/branches/:branchId/unsuspend` | **`/admin/organizations/:organizationId/branches/:branchId/unsuspend`** |  |  |
| 91 | DELETE | `/admin/tenants/:id/branches/:branchId` | **`/admin/organizations/:organizationId/branches/:branchId`** | `confirmBusinessDeletion` (was `confirmOrganizationDeletion`) |  |
| 92 | GET | `/admin/tenants/:id/members` | **`/admin/organizations/:organizationId/members`** |  |  |
| 93 | POST | `/admin/tenants/:id/members/:userId/reveal` | **`/admin/organizations/:organizationId/members/:userId/reveal`** | `reason` |  |
| 94 | GET | `/admin/tenants/:id/membership-plans` | **`/admin/organizations/:organizationId/membership-plans`** |  |  |
| 95 | POST | `/admin/tenants/:id/logo` | **`/admin/organizations/:organizationId/first-business/logo`** |  |  |
| 96 | POST | `/admin/tenants/:id/cover` | **`/admin/organizations/:organizationId/first-business/cover`** |  |  |
| 97 | GET | `/admin/area-requests` | (same) |  |  |
| 98 | POST | `/admin/area-requests/:id/approve` | (same) | `applyToGroup`, `latitude`, `longitude`, `name` |  |
| 99 | POST | `/admin/area-requests/:id/merge` | (same) | `applyToGroup`, `areaId` |  |
| 100 | POST | `/admin/area-requests/:id/reject` | (same) | `applyToGroup`, `reason` |  |
| 101 | POST | `/admin/area-requests/:id/retry` | (same) |  |  |
| 102 | GET | `/admin/areas/:areaId/aliases` | (same) |  |  |
| 103 | DELETE | `/admin/area-aliases/:id` | (same) |  |  |
| 104 | GET | `/admin/tenants/:id/gym-listing` | **`/admin/businesses/:businessId`** |  | one business id, no compound `tenantId:listingId` (F7) |
| 105 | POST | `/admin/tenants/:id/gym-listing` | **`/admin/organizations/:organizationId/businesses`** | `areaId`, `cityId`, `contactPhone`, `facilitiesJson`, `genderType`, `latitude`, `longitude`, `description` (was `shortDescription`), `name` (was `title`), `website` | one business id, no compound `tenantId:listingId` (F7) |
| 106 | PATCH | `/admin/tenants/:id/gym-listing` | **`/admin/businesses/:businessId`** | `areaId`, `cityId`, `contactPhone`, `facilitiesJson`, `genderType`, `isFeatured`, `latitude`, `longitude`, `description` (was `shortDescription`), `status`, `name` (was `title`), `website` | one business id, no compound `tenantId:listingId` (F7) |
| 107 | POST | `/admin/tenants/:id/gym-listing/logo` | **`/admin/businesses/:businessId/logo`** |  |  |
| 108 | POST | `/admin/tenants/:id/gym-listing/cover` | **`/admin/businesses/:businessId/cover`** |  |  |
| 109 | POST | `/admin/tenants/:id/gym-listing/images` | **`/admin/businesses/:businessId/images`** |  |  |
| 110 | DELETE | `/admin/tenants/:id/gym-listing/images` | **`/admin/businesses/:businessId/images`** | `imageUrl` |  |
| 111 | POST | `/admin/tenants/:id/branches` | **`/admin/organizations/:organizationId/branches`** | `address`, `addressLine1`, `addressLine2`, `areaId`, `branchName`, `category`, `cityId`, `closingTime`, `currency`, `description`, `establishedYear`, `facilities`, `facilitiesJson`, `floorArea`, `googlePlaceId`, `businessId` (was `gymListingId`), `hours`, `imagesJson`, `latitude`, `longitude`, `openingTime`, `packages`, `phone`, `postalCode`, `tagline`, `timezone` |  |
| 112 | PATCH | `/admin/tenants/:id/branches/:branchId` | **`/admin/organizations/:organizationId/branches/:branchId`** | `address`, `areaId`, `branchName`, `cityId`, `closingTime`, `facilities`, `facilitiesJson`, `googlePlaceId`, `hours`, `latitude`, `longitude`, `openingTime`, `phone`, `status` |  |
| 113 | POST | `/admin/tenants/:id/branches/:branchId/images` | **`/admin/organizations/:organizationId/branches/:branchId/images`** |  |  |
| 114 | DELETE | `/admin/tenants/:id/branches/:branchId/images` | **`/admin/organizations/:organizationId/branches/:branchId/images`** | `imageUrl` |  |
| 115 | PATCH | `/admin/branches/:branchId/traveler-visibility` | (same) | `reason`, `status` |  |
| 116 | GET | `/admin/branches/:branchId/traveler-visibility/history` | (same) |  |  |
| 117 | GET | `/admin/billing-events` | (same) |  |  |
| 118 | GET | `/admin/audit-logs` | (same) |  |  |
| 119 | GET | `/admin/tenants/:id/subscriptions` | **`/admin/organizations/:organizationId/subscriptions`** |  |  |
| 120 | GET | `/admin/tenants/:id/capacity-audit` | **`/admin/organizations/:organizationId/capacity-audit`** |  |  |
| 121 | POST | `/admin/tenants/:id/subscriptions` | **`/admin/organizations/:organizationId/subscriptions`** | `amount`, `autoRenew`, `billingCycle`, `createInvoice`, `packageId`, `startDate` |  |
| 122 | PATCH | `/admin/tenants/:id/subscriptions/:subId/revoke` | **`/admin/organizations/:organizationId/subscriptions/:subId/revoke`** |  |  |
| 123 | POST | `/admin/tenants/:id/subscriptions/:subId/verify-payment` | **`/admin/organizations/:organizationId/subscriptions/:subId/verify-payment`** | `bankTransferRef` |  |
| 124 | GET | `/admin/plan-payments` | (same) |  |  |
| 125 | GET | `/admin/plan-payments/:id/proof` | (same) |  |  |
| 126 | POST | `/admin/plan-payments/:id/approve` | (same) |  |  |
| 127 | POST | `/admin/plan-payments/:id/reject` | (same) | `reason` |  |
| 128 | GET | `/admin/tenants/:id/invoices` | **`/admin/organizations/:organizationId/invoices`** |  |  |
| 129 | POST | `/admin/tenants/:id/invoices` | **`/admin/organizations/:organizationId/invoices`** | `description`, `dueDate`, `notes`, `status`, `subtotal`, `taxAmount`, `organizationSubscriptionId` (was `tenantSubscriptionId`) |  |
| 130 | PATCH | `/admin/tenants/:id/invoices/:invoiceId` | **`/admin/organizations/:organizationId/invoices/:invoiceId`** | `dueDate`, `notes`, `paidAt`, `status` |  |
| 131 | POST | `/admin/tenants/:id/invoices/:invoiceId/send-reminder` | **`/admin/organizations/:organizationId/invoices/:invoiceId/send-reminder`** |  |  |
| 132 | POST | `/admin/tenants/:id/invoices/:invoiceId/send-confirmation` | **`/admin/organizations/:organizationId/invoices/:invoiceId/send-confirmation`** |  |  |
| 133 | GET | `/admin/reports/platform` | (same) |  |  |
| 134 | DELETE | `/admin/tenants/:id` | **`/admin/organizations/:organizationId`** |  |  |
| 135 | POST | `/admin/subscriptions/sync` | (same) |  |  |
| 136 | GET | `/admin/stats` | (same) |  |  |
| 137 | GET | `/admin/analytics` | (same) |  |  |
| 138 | GET | `/admin/reviews` | (same) |  |  |
| 139 | POST | `/admin/reviews/:id/moderate` | (same) | `action`, `adminNote` |  |
| 140 | GET | `/admin/reports` | (same) |  |  |
| 141 | GET | `/admin/reports/:id` | (same) |  |  |
| 142 | PATCH | `/admin/reports/:id` | (same) | `action`, `adminNote` |  |
| 143 | GET | `/admin/moderation/words` | (same) |  |  |
| 144 | PUT | `/admin/moderation/words` | (same) | `words` |  |
| 145 | PATCH | `/admin/reviews/:id/moderate` | (same) | `action`, `adminNote` |  |
| 146 | GET | `/gyms/profile` | **`/organizations/me/businesses/:businessId/profile`** |  | one business per call; the caller names it (no "the" gym, F2) |
| 147 | POST | `/gyms/profile/logo` | **`/organizations/me/businesses/:businessId/profile/logo`** |  |  |
| 148 | POST | `/gyms/profile/cover` | **`/organizations/me/businesses/:businessId/profile/cover`** |  |  |
| 149 | POST | `/gyms/profile/images` | **`/organizations/me/businesses/:businessId/profile/images`** |  |  |
| 150 | DELETE | `/gyms/profile/images` | **`/organizations/me/businesses/:businessId/profile/images`** | `imageUrl` |  |
| 151 | PATCH | `/gyms/profile` | **`/organizations/me/businesses/:businessId/profile`** | `address`, `category`, `contactEmail`, `contactPhone`, `coverImageUrl`, `description`, `email`, `establishedYear`, `genderType`, `idToken`, `imagesJson`, `latitude`, `logoUrl`, `longitude`, `name`, `password`, `paymentDetailsJson`, `phone`, `provider`, `socialLinksJson`, `tagline`, `website` | one business per call; the caller names it (no "the" gym, F2) |
| 152 | GET | `/gyms/branches` | **`/organizations/me/branches`** |  |  |
| 153 | POST | `/gyms/branches` | **`/organizations/me/branches`** | `address`, `addressLine1`, `addressLine2`, `areaId`, `areaRequestId`, `branchName`, `category`, `cityId`, `closingTime`, `currency`, `description`, `establishedYear`, `facilities`, `facilitiesJson`, `floorArea`, `googlePlaceId`, `businessId` (was `gymListingId`), `hours`, `imagesJson`, `latitude`, `longitude`, `openingTime`, `packages`, `phone`, `postalCode`, `tagline`, `timezone` |  |
| 154 | GET | `/gyms/branches/:branchId` | **`/organizations/me/branches/:branchId`** |  |  |
| 155 | PATCH | `/gyms/branches/:branchId` | **`/organizations/me/branches/:branchId`** | `address`, `areaId`, `areaRequestId`, `branchName`, `cityId`, `closingTime`, `currency`, `facilities`, `facilitiesJson`, `googlePlaceId`, `hours`, `imagesJson`, `latitude`, `longitude`, `openingTime`, `phone`, `status`, `timezone` |  |
| 156 | DELETE | `/gyms/branches/:branchId` | **`/organizations/me/branches/:branchId`** | `confirmBusinessDeletion` (was `confirmOrganizationDeletion`), `idToken`, `password`, `provider`, `reauthIdToken`, `reauthProvider` |  |
| 157 | POST | `/gyms/branches/:branchId/images` | **`/organizations/me/branches/:branchId/images`** |  |  |
| 158 | DELETE | `/gyms/branches/:branchId/images` | **`/organizations/me/branches/:branchId/images`** | `imageUrl` |  |
| 159 | GET | `/gyms/branches/:branchId/staff` | **`/organizations/me/branches/:branchId/staff`** |  |  |
| 160 | POST | `/gyms/branches/:branchId/staff` | **`/organizations/me/branches/:branchId/staff`** | `designation`, `userId` |  |
| 161 | DELETE | `/gyms/branches/:branchId/staff/:staffId` | **`/organizations/me/branches/:branchId/staff/:staffId`** |  |  |
| 162 | GET | `/gyms/members/search` | **`/organizations/me/members/search`** |  |  |
| 163 | POST | `/gyms/members/enroll` | **`/organizations/me/members/enroll`** | `branchId`, `email`, `fullName`, `idempotencyKey`, `notes`, `paymentMethod`, `phone`, `planId`, `startDate` |  |
| 164 | GET | `/gyms/members` | **`/organizations/me/members`** |  |  |
| 165 | GET | `/gyms/staff` | **`/organizations/me/staff`** |  |  |
| 166 | POST | `/gyms/staff` | **`/organizations/me/staff`** | `assignToAllBranches`, `branchIds`, `designation`, `email`, `fullName`, `password`, `phone` |  |
| 167 | DELETE | `/gyms/staff/:userId` | **`/organizations/me/staff/:userId`** |  |  |
| 168 | GET | `/discovery/cities` | (same) |  |  |
| 169 | GET | `/discovery/stats` | (same) |  |  |
| 170 | GET | `/discovery/organizations` | **`/discovery/businesses`** |  |  |
| 171 | GET | `/discovery/organizations/:gymId/branches` | **`/discovery/businesses/:businessId/branches`** |  |  |
| 172 | GET | `/discovery/top-hosts` | **`/discovery/top-businesses`** |  |  |
| 173 | GET | `/discovery/gyms/featured` | **`/discovery/branches/featured`** |  |  |
| 174 | GET | `/discovery/gyms/top-rated` | **`/discovery/branches/top-rated`** |  |  |
| 175 | GET | `/discovery/gyms/nearby` | **`/discovery/branches/nearby`** |  |  |
| 176 | GET | `/discovery/gyms/map` | **`/discovery/branches/map`** |  |  |
| 177 | GET | `/discovery/gyms` | **`/discovery/branches`** |  | returns branch cards; the duplicate registration is removed (F4) |
| 178 | GET | `/discovery/gyms/:id` | **`/discovery/businesses/:businessId`** |  | takes a business id only; a branch id is no longer accepted (F4); branch detail is `GET /discovery/branches/:branchId` (new) |
| 179 | GET | `/discovery/gyms/:id/payment-details` | **`/discovery/businesses/:businessId/payment-details`** |  | takes a business id only; a branch id is no longer accepted (F4); branch detail is `GET /discovery/branches/:branchId` (new) |
| 180 | GET | `/discovery/gyms/:id/reviews` | **`/discovery/businesses/:businessId/reviews`** |  | takes a business id only; a branch id is no longer accepted (F4); branch detail is `GET /discovery/branches/:branchId` (new) |
| 181 | POST | `/discovery/gyms/:id/reviews` | **`/discovery/businesses/:businessId/reviews`** | `body`, `branchId`, `rating`, `text`, `title` | takes a business id only; a branch id is no longer accepted (F4); branch detail is `GET /discovery/branches/:branchId` (new) |
| 182 | GET | `/discovery/gyms` | — (removed: duplicate registration) |  |  |
| 183 | GET | `/discovery/gyms/:id` | — (removed: duplicate registration) |  |  |
| 184 | POST | `/discovery/branches/:branchId/inquiries` | (same) | `message` |  |
| 185 | GET | `/discovery/branches/:branchId/reviews/summary` | (same) |  |  |
| 186 | GET | `/discovery/branches/:branchId/reviews` | (same) |  |  |
| 187 | POST | `/discovery/branches/:branchId/reviews` | (same) | `rating`, `text`, `title` |  |
| 188 | GET | `/host/devices/` | (same) |  |  |
| 189 | POST | `/host/devices/` | (same) | `branchId`, `direction`, `importFirst`, `linkMode`, `name`, `serialNumber` |  |
| 190 | GET | `/host/devices/unlinked-users` | (same) |  |  |
| 191 | GET | `/host/devices/branch-settings/:branchId` | (same) |  |  |
| 192 | PUT | `/host/devices/branch-settings/:branchId` | (same) | `alertsEnabled`, `capturePhotos` |  |
| 193 | GET | `/host/devices/capture-photos/:photoId` | (same) |  |  |
| 194 | GET | `/host/devices/:id` | (same) |  |  |
| 195 | PATCH | `/host/devices/:id` | (same) | `attOptions`, `direction`, `enabled`, `name`, `pollDelaySeconds` |  |
| 196 | POST | `/host/devices/:id/repair` | (same) |  |  |
| 197 | DELETE | `/host/devices/:id` | (same) | `confirmName`, `wipeDevice` |  |
| 198 | GET | `/host/devices/members/:memberId/biometric-consent` | (same) |  |  |
| 199 | POST | `/host/devices/members/:memberId/biometric-consent` | (same) | `method` |  |
| 200 | DELETE | `/host/devices/members/:memberId/biometric-consent` | (same) |  |  |
| 201 | GET | `/host/devices/staff/by-user/:userId` | (same) |  |  |
| 202 | PATCH | `/host/devices/staff/:staffId/device-access` | (same) | `deviceAccess` |  |
| 203 | POST | `/host/devices/:id/enroll` | (same) | `memberId`, `type` |  |
| 204 | GET | `/host/devices/:id/members` | (same) |  |  |
| 205 | GET | `/host/devices/:id/access-events` | (same) |  |  |
| 206 | GET | `/host/devices/:id/errors` | (same) |  |  |
| 207 | GET | `/host/devices/:id/commands` | (same) |  |  |
| 208 | GET | `/host/devices/:id/audits` | (same) |  |  |
| 209 | GET | `/host/devices/:id/unlinked-users` | (same) |  |  |
| 210 | POST | `/host/devices/:id/sync` | (same) | `mode` |  |
| 211 | POST | `/host/devices/:id/unlinked-users/:pin/link` | (same) | `memberId` |  |
| 212 | POST | `/host/devices/:id/unlinked-users/:pin/dismiss` | (same) | `removeFromDevice` |  |
| 213 | GET | `/host/devices/:id/imports` | (same) |  |  |
| 214 | GET | `/host/devices/:id/imports/:importId` | (same) |  |  |
| 215 | GET | `/host/devices/:id/imports/:importId/users` | (same) |  |  |
| 216 | GET | `/host/devices/:id/imports/:importId/preview` | (same) |  |  |
| 217 | GET | `/host/devices/:id/cutover` | (same) |  |  |
| 218 | POST | `/host/devices/:id/imports` | (same) |  |  |
| 219 | PUT | `/host/devices/:id/imports/:importId/users/:pin` | (same) | `memberId`, `removeAtGoLive` |  |
| 220 | POST | `/host/devices/:id/imports/:importId/mapping` | (same) | `csv` |  |
| 221 | POST | `/host/devices/:id/imports/:importId/apply` | (same) |  |  |
| 222 | POST | `/host/devices/:id/imports/:importId/rollback` | (same) |  |  |
| 223 | POST | `/host/devices/:id/imports/:importId/cancel` | (same) |  |  |
| 224 | POST | `/host/devices/:id/imports/:importId/reread` | (same) |  |  |
| 225 | POST | `/host/devices/:id/cutover/go-live` | (same) | `removeUnmatched` |  |
| 226 | POST | `/host/devices/:id/cutover/gymbiosync-stopped` | (same) |  |  |
| 227 | PUT | `/host/devices/:id/branch` | (same) | `branchId` |  |
| 228 | POST | `/host/members/:memberId/device-push` | (same) | `deviceIds` |  |
| 229 | POST | `/host/members/:memberId/device-remove` | (same) | `deviceIds` |  |
| 230 | GET | `/host/members/:memberId/device-status` | (same) |  |  |
| 231 | POST | `/host/members/:memberId/biometrics/enroll` | (same) | `deviceId`, `no`, `type` |  |
| 232 | DELETE | `/host/members/:memberId/biometrics/:bioId` | (same) |  |  |
| 233 | GET | `/host/device-push-requests/:requestId` | (same) |  |  |
| 234 | POST | `/host/branches/:branchId/device-push` | (same) |  |  |
| 235 | GET | `/host/branches/:branchId/access-events` | (same) |  |  |
| 236 | GET | `/host/payouts/balance` | (same) |  |  |
| 237 | GET | `/host/payouts` | (same) |  |  |
| 238 | POST | `/host/payouts` | (same) | `amount`, `branchId`, `idempotencyKey`, `notes` |  |
| 239 | GET | `/host/payout-account` | (same) |  |  |
| 240 | PUT | `/host/payout-account` | (same) | `details`, `idToken`, `password`, `provider`, `reauthIdToken`, `reauthProvider` |  |
| 241 | GET | `/host/expense-categories` | (same) |  |  |
| 242 | POST | `/host/expense-categories` | (same) | `name` |  |
| 243 | GET | `/host/branches/:branchId/expenses` | (same) |  |  |
| 244 | POST | `/host/branches/:branchId/expenses` | (same) | `amount`, `categoryId`, `expenseDate`, `isRecurring`, `notes`, `paymentMethod`, `receiptUrl`, `recurrenceEndDate`, `recurrenceFrequency`, `title`, `vendorName` |  |
| 245 | GET | `/host/branches/:branchId/expenses/summary` | (same) |  |  |
| 246 | GET | `/host/branches/:branchId/expenses/:expenseId` | (same) |  |  |
| 247 | PATCH | `/host/branches/:branchId/expenses/:expenseId` | (same) | `amount`, `categoryId`, `expenseDate`, `isRecurring`, `notes`, `paymentMethod`, `receiptUrl`, `recurrenceEndDate`, `recurrenceFrequency`, `title`, `vendorName` |  |
| 248 | DELETE | `/host/branches/:branchId/expenses/:expenseId` | (same) |  |  |
| 249 | GET | `/host/status` | (same) |  |  |
| 250 | GET | `/host/today-summary` | (same) |  |  |
| 251 | GET | `/host/branch-quota` | (same) |  |  |
| 252 | GET | `/host/organization-quota` | **`/host/business-quota`** |  |  |
| 253 | GET | `/host/listings` | **`/host/businesses`** |  | `[Business]`, every non-deleted business of the organization |
| 254 | POST | `/host/listings/staging-images` | **`/host/businesses/staging-images`** |  |  |
| new | POST | (none) | **`/host/staging-images`** | multipart `images` (1 to 10 files) | A3 J13: stateless upload for a first-time host (no organization yet); answer `{ urls: string[] }` |
| 255 | POST | `/host/listings` | **`/host/businesses`** | `businessName` (was `gymName`), `businessDescription` (was `gymDescription`), `genderType`, `contactPhone`, `logoUrl`, `coverImageUrl`, `facilitiesJson`, `firstBranch` (A3 J8: the first branch is nested; no top-level branch keys, no `branchSource`) | Add Business (§3, A2 H2): the first branch is held until approval |
| 256 | GET | `/host/listings/:id` | **`/host/businesses/:businessId`** |  |  |
| 257 | PUT | `/host/listings/:id` | **`/host/businesses/:businessId`** | `areaId`, `areaRequestId`, `category`, `cityId`, `contactEmail`, `contactPhone`, `coverImageUrl`, `establishedYear`, `genderType`, `businessDescription` (was `gymDescription`), `businessName` (was `gymName`), `imagesJson`, `latitude`, `logoUrl`, `longitude`, `website` |  |
| 258 | PATCH | `/host/listings/:id` | **`/host/businesses/:businessId`** | `areaId`, `areaRequestId`, `category`, `cityId`, `contactEmail`, `contactPhone`, `coverImageUrl`, `establishedYear`, `genderType`, `businessDescription` (was `gymDescription`), `businessName` (was `gymName`), `imagesJson`, `latitude`, `logoUrl`, `longitude`, `website` |  |
| 259 | DELETE | `/host/listings/:id` | **`/host/businesses/:businessId`** | `cascade`, `cascadeDelete`, `idToken`, `password`, `provider`, `reauthIdToken`, `reauthProvider`, `strategy` |  |
| 260 | POST | `/host/listings/:id/reserved-slots/transfer` | **`/host/businesses/:businessId/reserved-slots/transfer`** | `count`, `toBusinessId` (was `toListingId`) |  |
| 261 | POST | `/host/branches/:branchId/restore` | (same) |  |  |
| 262 | POST | `/host/branches/:branchId/pause` | (same) |  |  |
| 263 | POST | `/host/branches/:branchId/resume` | (same) |  |  |
| 264 | GET | `/host/subscription/current` | (same) |  |  |
| 265 | GET | `/host/plan-payments` | (same) |  |  |
| 266 | POST | `/host/plan-payments` | (same) | `billingCycle`, `billingPlanId`, `method`, `payerReference` |  |
| 267 | POST | `/host/subscription/upgrade` | (same) | `newPlanId`, `planId` |  |
| 268 | GET | `/host/branches` | (same) |  |  |
| 269 | POST | `/host/branches` | (same) | `address`, `addressLine1`, `addressLine2`, `areaId`, `areaRequestId`, `branchName`, `category`, `cityId`, `closingTime`, `country`, `currency`, `description`, `establishedYear`, `facilities`, `facilitiesJson`, `floorArea`, `googlePlaceId`, `businessId` (was `gymListingId`), `hours`, `imagesJson`, `latitude`, `longitude`, `openingTime`, `packages`, `phone`, `postalCode`, `tagline`, `timezone` |  |
| 270 | GET | `/host/listings/:listingId/branches` | **`/host/businesses/:businessId/branches`** |  |  |
| 271 | GET | `/host/gyms/:gymId/branches` | — (removed) |  | duplicate of `GET /host/businesses/:businessId/branches` |
| 272 | GET | `/host/branches/:branchId/listing-content` | **`/host/branches/:branchId/public-content`** |  |  |
| 273 | PATCH | `/host/branches/:branchId/listing-content` | **`/host/branches/:branchId/public-content`** | `address`, `addressLine1`, `addressLine2`, `areaId`, `areaRequestId`, `branchName`, `category`, `cityId`, `closingTime`, `country`, `description`, `establishedYear`, `facilitiesJson`, `floorArea`, `googlePlaceId`, `hours`, `imagesJson`, `latitude`, `longitude`, `openingTime`, `phone`, `postalCode`, `tagline`, `tagsJson` |  |
| 274 | DELETE | `/host/branches/:branchId` | (same) | `confirmBusinessDeletion` (was `confirmOrganizationDeletion`), `idToken`, `password`, `provider`, `reauthIdToken`, `reauthProvider` |  |
| 275 | GET | `/host/branches/:branchId/dashboard` | (same) |  |  |
| 276 | GET | `/host/branches/:branchId/members/lookup` | (same) |  |  |
| 277 | POST | `/host/branches/:branchId/members` | (same) | `email`, `fullName`, `notes`, `paymentMethod`, `phone`, `planId`, `startDate` |  |
| 278 | GET | `/host/branches/:branchId/members` | (same) |  |  |
| 279 | GET | `/host/branches/:branchId/checkins` | (same) |  |  |
| 280 | GET | `/host/branches/:branchId/announcements` | (same) |  |  |
| 281 | POST | `/host/branches/:branchId/announcements` | (same) | `message`, `status`, `tag`, `title` |  |
| 282 | DELETE | `/host/branches/:branchId/announcements/:announcementId` | (same) |  |  |
| 283 | GET | `/host/branches/:branchId/schedule` | (same) |  |  |
| 284 | POST | `/host/branches/:branchId/schedule` | (same) | `day`, `instructor`, `maxCapacity`, `name`, `time` |  |
| 285 | PATCH | `/host/branches/:branchId/resubmit-visibility` | (same) |  |  |
| 286 | GET | `/host/inbox/inquiries` | (same) |  |  |
| 287 | POST | `/host/inbox/conversations` | (same) | `branchId`, `initialMessage`, `userId` |  |
| 288 | GET | `/host/inbox/inquiries/:inquiryId` | (same) |  |  |
| 289 | POST | `/host/inbox/inquiries/:inquiryId/reply` | (same) | `clientMessageId` (optional), `text` |  |
| 290 | PATCH | `/host/inbox/inquiries/:inquiryId/read` | (same) |  |  |
| 291 | POST | `/host/inbox/inquiries/:inquiryId/block` | (same) |  |  |
| 292 | DELETE | `/host/inbox/inquiries/:inquiryId/block` | (same) |  |  |
| 293 | GET | `/host/inbox/blocks` | (same) |  |  |
| 294 | GET | `/membership-plans/` | (same) |  |  |
| 295 | GET | `/membership-plans/host` | (same) |  |  |
| 296 | GET | `/membership-plans/:id` | (same) |  |  |
| 297 | POST | `/membership-plans/` | (same) | `branchId`, `description`, `durationType`, `durationValue`, `freezeLimitDays`, `isPublic`, `isTrial`, `joiningFee`, `name`, `price`, `securityFee`, `visitLimit` |  |
| 298 | PATCH | `/membership-plans/:id` | (same) | `description`, `durationType`, `durationValue`, `freezeLimitDays`, `isPublic`, `isTrial`, `joiningFee`, `name`, `price`, `securityFee`, `status`, `visitLimit` |  |
| 299 | DELETE | `/membership-plans/:id` | (same) |  |  |
| 300 | POST | `/membership-plans/:id/status` | (same) |  |  |
| 301 | POST | `/membership-plans/:id/public` | (same) |  |  |
| 302 | POST | `/membership-plans/:id/featured` | (same) |  |  |
| 303 | POST | `/membership-plans/:id/poster` | (same) |  |  |
| 304 | POST | `/subscriptions/` | (same) | `autoRenew`, `branchId`, `businessId` (was `gymListingId`), `planId`, `sourceChannel` |  |
| 305 | GET | `/subscriptions/quote` | (same) |  |  |
| 306 | POST | `/subscriptions/:id/freeze` | (same) | `freezeFrom`, `freezeTo` |  |
| 307 | POST | `/subscriptions/:id/cancel` | (same) |  |  |
| 308 | POST | `/subscriptions/:id/renew` | (same) | `planId`, `startDate` |  |
| 309 | POST | `/subscriptions/:id/change-plan` | (same) | `planId` |  |
| 310 | GET | `/subscriptions/:id/detail` | (same) |  |  |
| 311 | GET | `/subscriptions/:id/refund-request` | (same) |  |  |
| 312 | POST | `/subscriptions/:id/refund-request` | (same) | `reason` |  |
| 313 | GET | `/subscriptions/:id/qr-token` | (same) |  |  |
| 314 | POST | `/subscriptions/:id/proof` | (same) |  |  |
| 315 | POST | `/subscriptions/preview` | (same) | `autoRenew`, `branchId`, `planId`, `startDate` |  |
| 316 | GET | `/subscriptions/staff` | (same) |  |  |
| 317 | GET | `/subscriptions/staff/refund-requests` | (same) |  |  |
| 318 | POST | `/subscriptions/staff/refund-requests/:requestId/decide` | (same) | `amount`, `decision`, `reason` |  |
| 319 | GET | `/subscriptions/staff/refund-policy` | (same) |  |  |
| 320 | PUT | `/subscriptions/staff/refund-policy` | (same) | `branchId`, `applyToAllBranches` (new), `refundWindowDays`, `refundsAllowed` | A1 G9 / A2 H4 |
| 321 | GET | `/subscriptions/staff/:id` | (same) |  |  |
| 322 | POST | `/subscriptions/staff/:id/activate` | (same) |  |  |
| 323 | POST | `/subscriptions/staff` | (same) | `branchId`, `notes`, `paymentMethod`, `planId`, `startDate`, `userId` |  |
| 324 | POST | `/subscriptions/staff/:id/freeze` | (same) | `freezeFrom`, `freezeTo` |  |
| 325 | POST | `/subscriptions/staff/:id/cancel` | (same) | `refund`, `refundAmount`, `refundReason` |  |
| 326 | GET | `/subscriptions/staff/:id/refund-quote` | (same) |  |  |
| 327 | GET | `/member/branches/:branchId/subscription-status` | (same) |  |  |
| 328 | GET | `/member/subscriptions/:id/upgrade-options` | (same) |  |  |
| 329 | POST | `/member/subscriptions/:id/upgrade` | (same) | `newPlanId` |  |
| 330 | GET | `/me/profile` | (same) |  |  |
| 331 | PUT | `/me/profile` | (same) | `dateOfBirth`, `fitnessGoal`, `fullName`, `gender`, `heightCm`, `phone`, `weightKg` |  |
| 332 | PATCH | `/me/profile` | (same) | `dateOfBirth`, `fitnessGoal`, `fullName`, `gender`, `heightCm`, `phone`, `weightKg` |  |
| 333 | POST | `/me/password` | (same) | `currentPassword`, `newPassword` |  |
| 334 | POST | `/me/change-password` | (same) | `currentPassword`, `newPassword` |  |
| 335 | POST | `/me/profile-image` | (same) |  |  |
| 336 | POST | `/me/profile/image` | (same) |  |  |
| 337 | GET | `/me/subscriptions` | (same) |  |  |
| 338 | GET | `/me/account-statement` | (same) |  |  |
| 339 | GET | `/me/account-statement/export` | (same) |  |  |
| 340 | GET | `/me/payment-requests` | (same) |  |  |
| 341 | POST | `/me/payment-request` | (same) | `amount`, `method`, `notes`, `subscriptionId` |  |
| 342 | POST | `/me/payment-requests/:id/proof` | (same) |  |  |
| 343 | GET | `/me/payments` | (same) |  |  |
| 344 | POST | `/me/payments` | (same) | `amount`, `method`, `notes`, `subscriptionId` |  |
| 345 | POST | `/me/payments/:id/proof` | (same) |  |  |
| 346 | GET | `/me/subscriptions/:id` | (same) |  |  |
| 347 | GET | `/me/subscriptions/:id/qr-token` | (same) |  |  |
| 348 | GET | `/me/attendance` | (same) |  |  |
| 349 | GET | `/me/biometric-consents` | (same) |  |  |
| 350 | DELETE | `/me/biometric-consents/:tenantId` | **`/me/biometric-consents/:organizationId`** |  |  |
| 351 | GET | `/me/saved-gyms` | **`/me/saved-businesses`** |  |  |
| 352 | POST | `/me/saved-gyms/:gymId` | **`/me/saved-businesses/:businessId`** |  |  |
| 353 | DELETE | `/me/saved-gyms/:gymId` | **`/me/saved-businesses/:businessId`** |  |  |
| 354 | GET | `/me/data-export` | (same) |  |  |
| 355 | GET | `/me/deletion-preflight` | (same) |  |  |
| 356 | POST | `/me/request-deletion` | (same) | `idToken`, `password`, `provider` |  |
| 357 | POST | `/me/cancel-deletion` | (same) |  |  |
| 358 | GET | `/me/inbox` | (same) |  |  |
| 359 | GET | `/me/inbox/:conversationId` | (same) |  |  |
| 360 | POST | `/me/inbox/:conversationId/reply` | (same) | `clientMessageId` (optional), `text` |  |
| 361 | PATCH | `/me/inbox/:conversationId/read` | (same) |  |  |
| 362 | POST | `/me/inbox/:conversationId/block` | (same) |  |  |
| 363 | DELETE | `/me/inbox/:conversationId/block` | (same) |  |  |
| 364 | GET | `/me/blocks` | (same) |  |  |
| 365 | GET | `/me/staff-status` | (same) |  |  |
| 366 | GET | `/me/context` | (same) |  |  |
| 367 | GET | `/me/bootstrap` | (same) |  |  |
| 368 | GET | `/notifications/` | (same) |  |  |
| 369 | GET | `/notifications/unread-count` | (same) |  |  |
| 370 | PATCH | `/notifications/:id/read` | (same) |  |  |
| 371 | PATCH | `/notifications/read-all` | (same) |  |  |
| 372 | POST | `/notifications/read-all` | (same) |  |  |
| 373 | POST | `/notifications/token` | (same) | `appVersion`, `deviceId`, `deviceName`, `locale`, `platform`, `timezone`, `token` |  |
| 374 | DELETE | `/notifications/token` | (same) | `token` |  |
| 375 | POST | `/notifications/test-push` | (same) | `body`, `title` |  |
| 376 | POST | `/payments/` | (same) | `amount`, `branchId`, `currency`, `gatewayName`, `gatewayTransactionId`, `idempotencyKey`, `method`, `notes`, `paymentFor`, `referenceEntityId`, `shift`, `userId` |  |
| 377 | GET | `/payments/` | (same) |  |  |
| 378 | GET | `/payments/:id` | (same) |  |  |
| 379 | POST | `/payments/:id/verify` | (same) | `notes` |  |
| 380 | POST | `/payments/:id/action` | (same) | `action`, `notes`, `rejectedReason`, `shift`, `waiveJoiningFee` |  |
| 381 | GET | `/payments/:id/proof` | (same) |  |  |
| 382 | POST | `/payments/:id/proof` | (same) |  |  |
| 383 | POST | `/payments/:id/printed` | (same) |  |  |
| 384 | POST | `/payments/collection-action` | (same) | `paymentIds` |  |
| 385 | POST | `/payments/:id/refund` | (same) | `amount`, `idempotencyKey`, `reason` |  |
| 386 | GET | `/invoices/` | (same) |  |  |
| 387 | GET | `/invoices/:id` | (same) |  |  |
| 388 | POST | `/attendance/qr-scan` | (same) | `branchId`, `deviceId`, `qrCode` |  |
| 389 | POST | `/attendance/manual` | (same) | `branchId`, `notes`, `subscriptionId`, `userId` |  |
| 390 | GET | `/attendance/` | (same) |  |  |
| 391 | POST | `/attendance/device-notify` | (same) |  |  |
| 392 | GET | `/attendance/today` | (same) |  |  |
| 393 | GET | `/attendance/range` | (same) |  |  |
| 394 | GET | `/attendance/customer/:userId` | (same) |  |  |
| 395 | GET | `/attendance/report/:period` | (same) |  |  |
| 396 | GET | `/attendance/report` | (same) |  |  |
| 397 | POST | `/attendance/check-in` | (same) | `branchId`, `notes`, `subscriptionId`, `userId` |  |
| 398 | PATCH | `/attendance/:id/check-out` | (same) |  |  |
| 399 | GET | `/trainers/` | (same) |  |  |
| 400 | POST | `/trainers/` | (same) | `availabilityJson`, `bio`, `branchId`, `certificationsJson`, `specialization`, `userId`, `yearsExperience` |  |
| 401 | PATCH | `/trainers/:id` | (same) | `availabilityJson`, `bio`, `branchId`, `certificationsJson`, `specialization`, `status`, `yearsExperience` |  |
| 402 | POST | `/trainers/:id/assign` | (same) | `branchId` |  |
| 403 | POST | `/reports/` | (same) | `note`, `reason`, `targetId`, `targetType` |  |
| 404 | GET | `/reports/dashboard` | (same) |  |  |
| 405 | GET | `/reports/monthly` | (same) |  |  |
| 406 | GET | `/reports/monthly/export-pdf` | (same) |  |  |
| 407 | GET | `/reports/monthly/print-layout` | (same) |  |  |
| 408 | GET | `/reports/monthly/export` | (same) |  |  |
| 409 | GET | `/reports/yearly` | (same) |  |  |
| 410 | GET | `/reports/weekly-attendance` | (same) |  |  |
| 411 | GET | `/reports/branch/:branchId` | (same) |  |  |
| 412 | GET | `/team/meta/roles` | (same) |  |  |
| 413 | GET | `/team/meta/permissions` | (same) |  |  |
| 414 | GET | `/team/` | (same) |  |  |
| 415 | GET | `/team/audit` | (same) |  |  |
| 416 | POST | `/team/invites` | (same) | `assignToAllBranches`, `branchIds`, `email`, `fullName`, `jobTitle`, `overrides`, `phone`, `roleKey`, `scopeType`, `validFrom`, `validUntil` |  |
| 417 | GET | `/team/:assignmentId` | (same) |  |  |
| 418 | PATCH | `/team/:assignmentId` | (same) | `assignToAllBranches`, `branchIds`, `expectedVersion`, `jobTitle`, `roleKey`, `scopeType`, `status`, `validFrom`, `validUntil` |  |
| 419 | PUT | `/team/:assignmentId/permissions` | (same) | `expectedVersion`, `overrides` |  |
| 420 | DELETE | `/team/:assignmentId` | (same) |  |  |
| 421 | GET | `/approvals/` | (same) |  |  |
| 422 | GET | `/approvals/mine` | (same) |  |  |
| 423 | GET | `/approvals/policies` | (same) |  |  |
| 424 | PUT | `/approvals/policies/:actionKey` | (same) | `approverPermission`, `autoExpireHours`, `branchId`, `escalateToLevel`, `minApproverLevel`, `slaHours` |  |
| 425 | POST | `/approvals/:id/approve` | (same) | `reason` |  |
| 426 | POST | `/approvals/:id/reject` | (same) | `reason` |  |
| 427 | POST | `/approvals/:id/collect` | (same) | `method`, `notes` |  |
| 428 | POST | `/approvals/:id/cancel` | (same) |  |  |
| 429 | GET | `/actions/available` | (same) |  |  |
| 430 | POST | `/actions/:actionKey` | (same) |  |  |
| 431 | GET | `/ledger/today` | (same) |  |  |
| 432 | GET | `/ledger/open-days` | (same) |  |  |
| 433 | GET | `/ledger/day/:businessDate` | (same) |  |  |
| 434 | GET | `/ledger/weekly` | (same) |  |  |
| 435 | GET | `/ledger/monthly` | (same) |  |  |
| 436 | POST | `/ledger/:ledgerDayId/adjustments` | (same) | `amount`, `branchId`, `idempotencyKey`, `reason`, `relatedPaymentId`, `type` |  |
| 437 | GET | `/users/` | (same) |  |  |
| 438 | POST | `/users/` | (same) | `dateOfBirth`, `email`, `fullName`, `gender`, `password`, `phone`, `role` |  |
| 439 | GET | `/users/:id` | (same) |  |  |
| 440 | PUT | `/users/:id` | (same) | `dateOfBirth`, `email`, `emergencyContactName`, `emergencyContactPhone`, `fitnessGoal`, `fullName`, `gender`, `heightCm`, `medicalNotes`, `phone`, `weightKg` |  |
| 441 | POST | `/users/:id/status` | (same) | `reason`, `status` |  |
| 442 | POST | `/users/:id/password` | (same) | `newPassword` |  |
| 443 | POST | `/users/:id/profile-image` | (same) |  |  |
| 444 | GET | `/users/:id/account-statement` | (same) |  |  |
| 445 | GET | `/users/:id/account-statement/export` | (same) |  |  |
| 446 | GET | `/staff-invites/:staffId` | (same) |  |  |
| 447 | POST | `/staff-invites/:staffId/accept` | (same) | `organizationId` (was `tenantId`) |  |
| 448 | POST | `/staff-invites/:staffId/decline` | (same) | `organizationId` (was `tenantId`) |  |
| 449 | POST | `/staff/branches/:branchId/action-requests` | (same) | `actionType`, `payload` |  |
| 450 | GET | `/staff/host/branches/:branchId/action-requests` | (same) |  |  |
| 451 | POST | `/staff/host/action-requests/:requestId/approve` | (same) |  |  |
| 452 | POST | `/staff/host/action-requests/:requestId/reject` | (same) | `rejectionReason` |  |
| 453 | GET | `/staff/branches/:branchId/my-expenses` | (same) |  |  |
| 454 | GET | `/admin/devices/` | (same) |  |  |
| 455 | POST | `/admin/devices/` | (same) | `branchId`, `ipAddress`, `model`, `name`, `serialNumber`, `organizationId` (was `tenantId`) |  |
| 456 | GET | `/admin/devices/:id` | (same) |  |  |
| 457 | PUT | `/admin/devices/:id` | (same) | `ipAddress`, `name`, `status` |  |
| 458 | DELETE | `/admin/devices/:id` | (same) |  |  |
| 459 | GET | `/admin/devices/:id/members` | (same) |  |  |
| 460 | POST | `/admin/devices/:id/members` | (same) | `label`, `userId`, `zkPin` |  |
| 461 | DELETE | `/admin/devices/:id/members/:memberId` | (same) |  |  |
| 462 | GET | `/devices/` | (same) |  |  |
| 463 | POST | `/devices/` | (same) | `branchId`, `ipAddress`, `model`, `name`, `serialNumber` |  |
| 464 | PUT | `/devices/:id` | (same) | `ipAddress`, `name`, `status` |  |
| 465 | DELETE | `/devices/:id` | (same) |  |  |
| 466 | GET | `/devices/:id/members` | (same) |  |  |
| 467 | POST | `/devices/:id/members` | (same) | `label`, `userId`, `zkPin` |  |
| 468 | DELETE | `/devices/:id/members/:memberId` | (same) |  |  |
| 469 | GET | `/cron/subscription-expiry` | (same) |  |  |
| 470 | GET | `/meta/app-config` | (same) |  |  |
| 471 | GET | `/meta/error-copy` | (same) |  |  |

**New routes** (enterprise P1, new names):

| Method | Route | Note |
|---|---|---|
| GET | `/discovery/branches/:branchId` | branch detail: `{ branch, business, membershipPlans }` as §3 BranchDetail (`branch` = BranchCard keys, `business` = BusinessPublic keys without `branches`); replaces the branch-id form of `/discovery/gyms/:id` |
| POST | `/host/businesses/:businessId/kyc-documents` | body `type` (`PROOF_OF_PREMISES` / `BUSINESS_REGISTRATION`), files `documents` (enterprise D10; A2 H3) |
| GET | `/host/businesses/:businessId/kyc-documents` | business documents |
| GET | `/host/businesses/:businessId/kyc-documents/:documentId/stream` | one document (private) |
| PATCH | `/host/businesses/:businessId/first-branch` | edit the held first branch until approval (body = `FirstBranch`, A2 H2) |
| POST | `/admin/businesses/:businessId/approve` | approve the business (builds the held first branch); 422 `business_requirements_missing` |
| POST | `/admin/businesses/:businessId/reject` | body `reason` |
| POST | `/admin/businesses/:businessId/verify` | verified badge on; 422 `registration_missing` |
| DELETE | `/admin/businesses/:businessId/verify` | verified badge off; also marks `BUSINESS_REGISTRATION` document(s) `REJECTED` with `rejectionReason: "Verification revoked"` |
| GET | `/admin/review-queue` | A1 G1: `{ items: [ReviewItem], page, total }` (query: `kind`, `page`, `limit`) |
| GET | `/admin/businesses/:businessId/documents` | A1 G4 |
| GET | `/admin/businesses/:businessId/documents/:documentId/stream` | A1 G4 |
| POST | `/admin/businesses/:businessId/documents/:documentId/approve` | A1 G4 |
| POST | `/admin/businesses/:businessId/documents/:documentId/reject` | A1 G4, body `reason` |

## 5. Enum values

Stored values as the API sends them. Renamed values are marked; every other value is unchanged.

| Table (new name) | Column | JSON key | Values (after) |
|---|---|---|---|
| `area_requests` | `source` | `source` | `typed`, `google_road`, `google_landmark` |
| `area_requests` | `status` | `status` | `pending_review`, `approved`, `merged`, `rejected` |
| `area_request_links` | `target` | `target` | `organization` (was `tenant`), `first_branch_draft` (was `main_branch`), `business` (was `listing`), `branch` |
| `billing_events` | `provider` | `provider` | `APPLE`, `GOOGLE`, `STRIPE` |
| `billing_events` | `status` | `status` | `RECEIVED`, `PROCESSED`, `IGNORED`, `FAILED` |
| `billing_offers` | `discount_type` | `discountType` | `PERCENTAGE`, `FIXED_AMOUNT`, `FREE_PERIOD` |
| `billing_offers` | `platform` | `platform` | `ALL`, `IOS`, `ANDROID`, `WEB` |
| `billing_plans` | `ios_sync_status` | `iosSyncStatus` | `SYNCED`, `PENDING`, `MISMATCH`, `NOT_CONFIGURED` |
| `billing_plans` | `android_sync_status` | `androidSyncStatus` | `SYNCED`, `PENDING`, `MISMATCH`, `NOT_CONFIGURED` |
| `billing_plans` | `stripe_sync_status` | `stripeSyncStatus` | `SYNCED`, `PENDING`, `MISMATCH`, `NOT_CONFIGURED` |
| `billing_plan_price_checks` | `status` | `status` | `VERIFIED`, `MISMATCH`, `UNVERIFIABLE` |
| `capacity_events` | `action` | `action` | `BRANCH_DELETED`, `BRANCH_RESTORED`, `SLOT_TRANSFERRED`, `SLOT_TRIMMED_DOWNGRADE`, `SLOT_ATTRIBUTED_UPGRADE`, `SLOT_CONSUMED_BUILD`, `BUSINESS_DELETED` (was `ORG_DELETED`), `BUSINESS_BRANCHES_MOVED` (was `ORG_BRANCHES_MOVED`), `BRANCH_BILLING_LOCKED`, `BRANCH_BILLING_UNLOCKED` |
| `capacity_events` | `actor_type` | `actorType` | `HOST`, `ADMIN`, `SYSTEM` |
| `conversations` | `type` | `type` | `MEMBER`, `INQUIRY` |
| `devices` | `status` | `status` | `ACTIVE`, `INACTIVE` |
| `device_tokens` | `platform` | `platform` | `android`, `ios`, `web` |
| `business_listings` | `gender_type` | `genderType` | `MIXED`, `MALE_ONLY`, `FEMALE_ONLY` |
| `business_listings` | `status` | `status` | `ACTIVE`, `INACTIVE`, `PENDING`, `DRAFT`, `REJECTED` |
| `business_reviews` | `status` | `status` | `PENDING`, `APPROVED`, `REJECTED` |
| `idempotency_records` | `status` | `status` | `IN_PROGRESS`, `RESOLVED`, `FAILED` |
| `messages` | `sender_type` | `senderType` | `USER`, `HOST`, `SYSTEM` |
| `notifications` | `role` | `role` | `traveler`, `host`, `admin`, `staff` |
| `notifications` | `priority` | `priority` | `normal`, `high` |
| `otps` | `type` | `type` | `EMAIL_VERIFICATION`, `PASSWORD_RESET` |
| `platform_invoices` | `status` | `status` | `DRAFT`, `ISSUED`, `PAID`, `OVERDUE`, `CANCELLED` |
| `platform_packages` | `billing_cycle` | `billingCycle` | `MONTHLY`, `QUARTERLY`, `YEARLY` |
| `platform_packages` | `status` | `status` | `ACTIVE`, `INACTIVE` |
| `organizations` | `gender_type` | `genderType` | `MIXED`, `MALE_ONLY`, `FEMALE_ONLY` |
| `organizations` | `status` | `status` | `DRAFT`, `PENDING_REVIEW`, `UNDER_REVIEW`, `APPROVED`, `REJECTED`, `SUSPENDED`, `ACTIVE`, `PENDING_DELETION`, `DELETED` |
| `organizations` | `kyc_status` | `kycStatus` | `NOT_SUBMITTED`, `PENDING`, `APPROVED`, `REJECTED` |
| `organization_invitations` | `status` | `status` | `PENDING`, `ACCEPTED`, `EXPIRED`, `REVOKED` |
| `organization_subscriptions` | `platform` | `platform` | `MANUAL`, `IOS`, `ANDROID`, `STRIPE` |
| `organization_subscriptions` | `environment` | `environment` | `SANDBOX`, `PRODUCTION` |
| `organization_subscriptions` | `billing_cycle` | `billingCycle` | `MONTHLY`, `QUARTERLY`, `YEARLY` |
| `organization_subscriptions` | `status` | `status` | `ACTIVE`, `EXPIRED`, `CANCELLED`, `PENDING_MIGRATION`, `PENDING_CANCEL`, `SCHEDULED`, `REVOKED`, `GRACE`, `ON_HOLD`, `PAUSED` |
| `organization_subscriptions` | `payment_status` | `paymentStatus` | `PENDING`, `PAID`, `FAILED` |
| `users` | `role` | `role` | `PLATFORM_ADMIN`, `GYM_HOST`, `BRANCH_MANAGER`, `TRAINER`, `MEMBER` |
| `users` | `status` | `status` | `ACTIVE`, `INACTIVE`, `SUSPENDED`, `PENDING_DELETION`, `DELETED` |
| `member_subscription_index` | `status` | `status` | `PENDING`, `ACTIVE`, `FROZEN`, `EXPIRED`, `CANCELLED` |
| `user_organization_index` | `scope_type` | `scopeType` | `ORG`, `BRANCH` |
| `user_organization_index` | `status` | `status` | `INVITED`, `ACTIVE`, `SUSPENDED`, `REVOKED` |
| `announcements` | `status` | `status` | `draft`, `sent` |
| `approval_requests` | `status` | `status` | `PENDING`, `APPROVED`, `REJECTED`, `EXPIRED`, `CANCELLED` |
| `assignment_overrides` | `effect` | `effect` | `ALLOW`, `DENY` |
| `assignment_overrides` | `data_scope` | `dataScope` | `ALL`, `ASSIGNED`, `OWN` |
| `attendance_logs` | `attendance_type` | `attendanceType` | `CHECK_IN`, `CHECK_OUT` |
| `attendance_logs` | `entry_method` | `entryMethod` | `QR_SCAN`, `MANUAL`, `RFID`, `DEVICE` |
| `branches` | `status` | `status` | `ACTIVE`, `INACTIVE` |
| `branches` | `traveler_visibility_status` | `travelerVisibilityStatus` | `pending`, `active`, `deactivated` |
| `branch_visibility_histories` | `status` | `status` | `pending`, `active`, `deactivated` |
| `capacity_outbox` | `status` | `status` | `PENDING`, `PROCESSED`, `FAILED` |
| `expenses` | `payment_method` | `paymentMethod` | `cash`, `bank_transfer`, `card`, `other` |
| `expenses` | `recurrence_frequency` | `recurrenceFrequency` | `weekly`, `monthly`, `yearly` |
| `expenses` | `status` | `status` | `pending`, `approved`, `rejected` |
| `businesses` | `gender_type` | `genderType` | `MIXED`, `MALE_ONLY`, `FEMALE_ONLY` |
| `gym_staff` | `employment_status` | `employmentStatus` | `ACTIVE`, `INACTIVE`, `TERMINATED` |
| `gym_staff` | `status` | `status` | `pending`, `active`, `declined` |
| `idempotency_records` | `status` | `status` | `IN_PROGRESS`, `RESOLVED`, `FAILED` |
| `invoices` | `invoice_type` | `invoiceType` | `MEMBERSHIP`, `TRAINER`, `PRODUCT` |
| `invoices` | `status` | `status` | `DRAFT`, `ISSUED`, `PAID`, `OVERDUE`, `CANCELLED` |
| `ledger_adjustments` | `type` | `type` | `DISCREPANCY_NOTE`, `VARIANCE_ADJUSTMENT`, `REVERSAL`, `MISSED_DAY_RECONCILIATION` |
| `ledger_days` | `status` | `status` | `OPEN`, `CLOSED` |
| `member_profiles` | `gender` | `gender` | `MALE`, `FEMALE`, `OTHER` |
| `member_subscriptions` | `status` | `status` | `PENDING`, `ACTIVE`, `FROZEN`, `EXPIRED`, `CANCELLED` |
| `member_subscriptions` | `source_channel` | `sourceChannel` | `ONLINE`, `WALK_IN`, `STAFF` |
| `membership_plans` | `duration_type` | `durationType` | `DAILY`, `WEEKLY`, `MONTHLY`, `QUARTERLY`, `YEARLY` |
| `membership_plans` | `status` | `status` | `ACTIVE`, `INACTIVE` |
| `payments` | `payment_for` | `paymentFor` | `MEMBERSHIP`, `TRAINER`, `PRODUCT`, `OTHER` |
| `payments` | `method` | `method` | `CASH`, `BANK_TRANSFER`, `CARD`, `WALLET`, `ONLINE`, `POS`, `TEST` |
| `payments` | `status` | `status` | `PENDING`, `STAFF_COLLECTED`, `COMPLETED`, `FAILED`, `REFUNDED`, `EXPIRED` |
| `payouts` | `status` | `status` | `PENDING`, `APPROVED`, `PROCESSING`, `COMPLETED`, `REJECTED`, `CANCELLED` |
| `role_assignments` | `scope_type` | `scopeType` | `ORG`, `BRANCH` |
| `role_assignments` | `status` | `status` | `INVITED`, `ACTIVE`, `SUSPENDED`, `REVOKED` |
| `staff_action_requests` | `action_type` | `actionType` | `add_member`, `renew`, `change_plan`, `upgrade`, `submit_expense` |
| `staff_action_requests` | `status` | `status` | `pending`, `approved`, `rejected` |
| `trainers` | `status` | `status` | `ACTIVE`, `INACTIVE` |

Also: `role_assignments.scope_type` / Workspace `scopeType` `ORG` | `BRANCH` (unchanged, ORG = the organization);
`user_blocks.blocked_by` `USER` | **`ORGANIZATION`** (was `TENANT`); business `kycStatus`
`NOT_SUBMITTED` | `PENDING` | `APPROVED` | `REJECTED` (new); business document `type` (A2 H3)
`PROOF_OF_PREMISES` | `BUSINESS_REGISTRATION` (new); organization document type `OWNER_ID`; `missingForApproval`
items `PROOF_OF_PREMISES` | `PHOTOS_MIN_3` (new).

## 6. Error codes

Every `code` the server sends today, plus the new ones. HTTP "—" = the status is set where the error is built (`err.code` pattern) and is unchanged. Renamed codes are marked; the copy in
`src/constants/error-copy.js` (`GET /meta/error-copy`) is keyed by the new code.

| Code (after) | HTTP | Note |
|---|---|---|
| `account_over_quota` | — | |
| `account_pending_deletion` | — | |
| `action_not_allowed` | 422 | |
| `approval_pending` | — | |
| `area_alias_not_found` | 404 | |
| `area_change_not_allowed` | 422 | |
| `area_choice_conflict` | 422 | |
| `area_coordinates_invalid` | 422 | |
| `area_exists` | 409 | |
| `area_name_blocked` | 422 | |
| `area_name_invalid` | 422 | |
| `area_not_found` | 404 | |
| `area_not_listed` | 422 | |
| `area_outside_city` | 422 | |
| `area_request_decided` | 409 | |
| `area_request_not_found` | 404 | |
| `area_request_rejected` | 422 | |
| `area_similar_exists` | 409 | |
| `bank_days_lost` | — | |
| `biometric_consent_required` | 409 | |
| `branch_billing_locked` | — | |
| `branch_currency_locked` | — | |
| `branch_inactive` | 409 | |
| `branch_limit_reached` | — | |
| `branch_not_found` | 404 | |
| `branch_status_immutable_here` | — | |
| **`organization_name_blocked`** | 422 | was `brand_name_blocked` |
| **`organization_name_invalid`** | 422 | was `brand_name_invalid` |
| `cancel_needs_approval` | — | |
| `city_not_found` | 404 | |
| `city_required` | — | |
| `consent_not_found` | 404 | |
| `content_blocked` | 422 | |
| `conversation_blocked` | 403 | |
| `cooling_period_active` | — | |
| `csv_header` | 422 | |
| `csv_too_large` | 422 | |
| `deletion_window_ended` | — | |
| `device_admin` | 422 | |
| `device_disabled` | 409 | |
| `device_in_import` | 409 | |
| `device_key_unavailable` | 503 | |
| `device_not_connected` | 409 | |
| `device_not_found` | 404 | |
| `device_not_in_import` | 409 | |
| `device_wiping` | 409 | |
| `enroll_not_supported` | 409 | |
| `forbidden` | 403/— | |
| `grants_changed` | 409 | |
| **`business_not_available`** | 404 | was `gym_not_available` |
| **`branch_not_bookable`** | 409 | was `gym_not_bookable` |
| `hours_invalid` | 422 | |
| `hours_schedule_newer` | 409 | |
| `iap_subscription_active` | — | |
| `idempotency_key_required` | — | |
| `idempotency_key_reuse` | — | |
| `import_applied` | 409 | |
| `import_applied_not_live` | 409 | |
| `import_closed` | 409 | |
| `import_conflicts` | 409 | |
| `import_live` | 409 | |
| `import_not_applied` | 409 | |
| `import_not_found` | 404 | |
| `import_not_ready` | 409 | |
| `insufficient_balance` | — | |
| `invalid_amount` | — | |
| `invalid_bio_type` | 422 | |
| `invalid_consent_method` | — | |
| `invalid_credentials` | — | |
| `invalid_direction` | 422 | |
| `invalid_document_type` | 422 | |
| `invalid_idempotency_key` | — | |
| `invalid_link_mode` | 422 | |
| `invalid_membership_status` | 422 | |
| `invalid_payout_details` | — | |
| `invalid_poll_delay` | 422 | |
| `invalid_refund_amount` | — | |
| `invalid_serial_number` | 422 | |
| `invalid_strategy` | — | |
| `invalid_user_authorize` | 422 | |
| `invalid_user_command_form` | 422 | |
| `invalid_validity_mode` | 422 | |
| **`last_branch_in_business`** | — | was `last_branch_in_organization` |
| `last_visible_plan` | 422 | |
| `ledger_day_closed` | — | |
| `manual_plan_removed` | — | |
| `member_already_matched` | 409 | |
| `member_checkin_grace_expired` | — | |
| `member_entitled` | 409 | |
| `member_has_pin` | 409 | |
| `member_not_found` | 404 | |
| `multiple_currencies` | — | |
| `name_required` | 422 | |
| `no_author` | 422 | |
| `no_deletion_pending` | — | |
| `no_devices` | 409 | |
| `no_payout_destination` | 409 | |
| `not_att_device` | 422 | |
| `not_found` | 404 | |
| `not_pay_later_grace` | — | |
| `not_rejected` | — | |
| `not_reportable` | 400 | |
| **`business_has_branches`** | — | was `organization_has_branches` |
| **`business_limit_reached`** | — | was `organization_limit_reached` |
| **`business_needs_branch`** | 422 | was `organization_needs_branch` |
| `own_content` | 400 | |
| `payment_already_refunded` | — | |
| `payment_not_refundable` | — | |
| `payouts_not_available` | 404 | |
| `photo_not_found` | 404 | |
| `photos_not_checked` | 422 | |
| `pin_in_use` | 409 | |
| `pin_not_numeric` | 422 | |
| `pin_not_on_device` | 404 | |
| `place_not_found` | 404 | |
| `places_not_configured` | 503 | |
| `places_quota` | 503 | |
| `places_unavailable` | 503 | |
| `plan_not_available` | 404 | |
| `proof_missing` | — | |
| `proof_not_found` | — | |
| `provisioning_in_progress` | — | |
| `push_request_not_found` | 404 | |
| `reauth_required` | — | |
| `refund_exceeds_refundable` | — | |
| `refund_not_permitted` | — | |
| `report_closed` | 409 | |
| `request_in_progress` | — | |
| `same_branch` | 422 | |
| `serial_in_use` | 409 | |
| `serial_pairing_off` | 422 | |
| `staff_not_found` | 404 | |
| `store_bundle_mismatch` | — | |
| `store_plan_active` | — | |
| `store_subscription_active` | — | |
| `subscription_owned_by_other_account` | — | |
| `template_not_found` | 404 | |
| **`organization_not_found`** | — | was `tenant_not_found` |
| `tenant_schema_incomplete` | — | |
| `tenant_unavailable` | — | |
| `unauthorized` | — | |
| `unknown_field` | — | |
| `unlinked_user_not_found` | 404 | |
| `validation_error` | 422 | |
| `visible_plan_required` | 422/— | |
| `web_card_payments_disabled` | — | |
| `wipe_confirmation_required` | 422 | |
| **`organization_not_active`** | 409 | was `tenant_not_active` (A1 G16) |
| **`missing_organization_context`** | 400 | was `missing_tenant_context` (A1 G16) |
| `branch_delete_blocked` | 409 | unchanged (A1 G16) |
| `organization_delete_blocked` | 409 | unchanged code; raised on deleting a business (A1 G16) |
| **`first_branch_already_built`** | 409 | new (A2 H6) |
| **`business_not_approved`** | 409 | new: branch create / restore into a business that is not approved |
| **`business_requirements_missing`** | 422 | new: approve without proof of premises or 3 photos; `data.missing` |
| **`registration_missing`** | 422 | new: verify without a registration document |
| **`branch_required`** | 422 | new: refund policy without `branchId` or `applyToAllBranches` |

## 7. What each client changes

- **App, CMS, website:** every call path of §4, every key of §2, the header and claim of §1, the objects of §3, the
  enums of §5, the error codes of §6. Clients never build a business from two ids: there is one `businessId`.
- **App:** branch cards are `BranchCard`, business pages `BusinessPublic`, branch pages `BranchDetail`; Top hosts
  becomes Top businesses; no byline with an organization name; force-update screen unchanged.
- **CMS:** admin queue rows carry one `organizationId` or `businessId` (no compound id); business documents, approve,
  reject, verify routes of §4 "New routes".
- **Website:** public URLs `/gyms/[id]` and `/gyms/[id]/branches/[branchId]` stay (D-7), but the `id` is the
  `businessId` and the data comes from `/discovery/businesses/:businessId` and `/discovery/branches/:branchId`.

## 8. Out of scope (unchanged on purpose)

`GYM_HOST` role key, `isHost`, `businessDate` (accounting day), `traveler*` spelling in keys and values,
`facilitiesJson` / `imagesJson` / `kycDocumentsJson` key style, R2 URL prefixes, `/health/tenant-schema` (tenant
database mechanism), `tenant_unavailable` / `tenant_schema_incomplete` codes (mechanism; `tenant_not_active` and `missing_tenant_context` are renamed by A1 G16), device protocol routes
(`/iclock…`, `cutover/gymbiosync-stopped`: a product name), legacy device routes `/devices…`, `/admin/devices…`.

## 10. Amendment A1 (owner, 2026-11-22, final)

Where this section and §1-§8 differ, this section wins. Items G1-G16 are the owner's numbering (G12-G14 were not
issued).

### G1. Admin organization list and review queue

- `GET /admin/organizations` (was `GET /admin/tenants`) → `{ organizations: [Organization], page, total }`.
- **New** `GET /admin/review-queue` (query: optional `kind=ORGANIZATION|BUSINESS`, `page`, `limit`) → `{ items: [ReviewItem], page, total }`. One item per organization waiting for identity
  review and one per business waiting for approval (replaces the compound `tenantId:listingId` rows, F7):

| Key | Value |
|---|---|
| `kind` | `ORGANIZATION` \| `BUSINESS` |
| `organizationId` | always |
| `businessId` | `BUSINESS` items only (absent on `ORGANIZATION` items) |
| `name` | organization name (`ORGANIZATION`) or business name (`BUSINESS`) |
| `status` | the organization's or the business's `status` |
| `kycStatus` | the organization's or the business's `kycStatus` |
| `submittedAt` | when it was submitted for review (organization: finalize; business: `kycSubmittedAt`, else creation) |

**F7 (NEW-303 M3):** `GET /admin/organizations` holds organizations only. The synthesized
`organizationId:businessId` rows and `isAdditionalOrganization` are gone; a business waiting for approval is in
`GET /admin/review-queue` and is decided at `POST /admin/businesses/:businessId/approve|reject`. An id with a colon is
not accepted anywhere. `GET /admin/organizations/:organizationId` has one `gymListing` (the first business) and
`businesses` (every business, G2).

### G2. Organization detail

`GET /admin/organizations/:organizationId` → `{ organization: Organization & { businesses: [Business], ... } }`: the
organization's businesses are listed under **`organization.businesses`** (summary keys: `id`, `name`, `status`, `kycStatus`, `businessVerified`, `activeBranches`, `reservedSlots`, `createdAt`, `canReceiveBranches`).

### G3. Admin business wrapper

`GET /admin/businesses/:businessId` and `PATCH /admin/businesses/:businessId` → `{ business: Business }` (was
`{ gymListing }`).

### G4. Admin business documents

| Method | Route | Answer / body |
|---|---|---|
| GET | `/admin/businesses/:businessId/documents` | `{ documents: [KycDocument] }` (item shape: A2 H3) |
| GET | `/admin/businesses/:businessId/documents/:documentId/stream` | the file (private) |
| POST | `/admin/businesses/:businessId/documents/:documentId/approve` | — → `{ document }` |
| POST | `/admin/businesses/:businessId/documents/:documentId/reject` | body `reason` → `{ document }` |

Document `status`: `PENDING` \| `APPROVED` \| `REJECTED`. Approving a `BUSINESS_REGISTRATION` document is what the
verified badge reads (enterprise D11); `POST/DELETE /admin/businesses/:businessId/verify` stay (revoking via `DELETE .../verify` also rejects the registration document with `rejectionReason: "Verification revoked"`).

### G5. Business quota

`GET /host/business-quota` → `{ pool: { max, used, reserved, free }, canAddBusiness, blockingBusinessStatus }`.
`canAddBusiness` (bool): a unit is free in the organization pool (or can be transferred) and no business blocks it.
`blockingBusinessStatus`: `null`, or the `status` of the business that blocks adding another (for example
`PENDING` while one is under review, if that rule applies), so the app can say why. Replaces the per-business keys of
§3 BranchQuota for this route.

### G6. Branch delete answer

`organizationDeleted` → **`businessDeleted`** (true when deleting the last branch also deleted its business).

### G7. Two more keys

`tenantName` → **`organizationName`** (admin billing events, `billing-event.service.js:321`); `gymTitle` →
**`businessName`** (data export saved items `data-export.service.js:134`; review lists `discovery.service.js:1067`).

### G8. Capacity audit

`GET /admin/organizations/:organizationId/capacity-audit` → `audit`: `listings` → **`businesses`**,
`driftedListings` → **`driftedBusinesses`** (each row keyed `businessId`); also, as the same rename,
`emptyActiveOrgs` → `emptyActiveBusinesses`, `hasEmptyActiveOrgs` → `hasEmptyActiveBusinesses`;
`tenantId` → `organizationId`, `businessName` → `organizationName` (§2).

### G9. Refund policy

- `GET /subscriptions/staff/refund-policy?branchId=` → `{ branchId, refundsAllowed, refundWindowDays }` (as §3).
- `GET` **without** `branchId` → `{ branches: [{ branchId, branchName, businessId, refundsAllowed,
  refundWindowDays }] }`, every non-deleted branch the caller can see (replaces the 422 `branch_required` on GET).
- `PUT` takes `branchId` **or** `applyToAllBranches: true`, with `refundsAllowed` and `refundWindowDays`; neither id →
  422 `branch_required` (PUT only). With `branchId` it answers `{ branchId, refundsAllowed, refundWindowDays }`; with
  `applyToAllBranches` it answers `{ updatedBranchIds, skippedBranchIds }` (a branch where the caller has no direct
  `payments.refund` is skipped; if every branch is skipped: 403 `refund_not_permitted`). One audit row per branch changed.

### G10. Payout account scope

`scope`: **`ORGANIZATION`** (organization-wide account) \| **`BUSINESS`** (one business; `businessId` set).
Today the values are `TENANT` (organization-wide) and `ORGANIZATION` (one business, `payout-account.service.js:49`),
so **`ORGANIZATION` changes meaning**: clients map by the new table, never by the old word.

### G11. Notification deep links (every string the server sends, new names)

| Before | After | Sent by |
|---|---|---|
| `/traveler/subscriptions` | (same) | subscription events (6) |
| `/traveler/inbox` | (same) | chat (3) |
| `/traveler/staff-invite-confirmation?staffId=<id>&tenantId=<id>` | `/traveler/staff-invite-confirmation?staffId=<id>&organizationId=<id>` | staff invite |
| `/host/subscriptions` | (same) | GymsEra plan events (5) |
| `/host/listings` | **`/host/businesses`** | business approval / rejection (4) |
| `/host/profile` | (same) | (3) |
| `/host/branches` | (same) | (3) |
| `/host/today` | (same) | (2) |
| `/host/devices` | (same) | access devices (2) |
| `/host/inbox` | (same) | chat |
| `/host/gyms/<branchId>/staff` | **`/host/branches/<branchId>/staff`** | staff joined / left (2) |
| `/host/gyms/<branchId>/staff-requests` | **`/host/branches/<branchId>/staff-requests`** | staff requests (2) |
| `/host/gyms?tab=subscriptions&filter=PENDING&subscriptionId=<id>` | **`/host/operations?tab=subscriptions&filter=PENDING&subscriptionId=<id>`** | member subscription to approve (the host tab shown as "Gyms" today; identifiers never "gym", D-7) |
| `/staff/dashboard` | (same) | (4) |
| `/admin/tenants/<id>` | **`/admin/organizations/<organizationId>`** | admin alerts (2) |
| `/admin/plan-payments` | (same) | plan payment requests |
| `/notifications` | (same) | generic |

New with the enterprise model: `/host/businesses/<businessId>` (business approved / needs changes / verified) and `/host/businesses/<businessId>/documents` (`organization_approved` when the first business is waiting for proof of premises).
No other deep link is sent; a test lists them (server work).

### G15. Area-request groups (admin, `GET /admin/area-requests`)

Each group: `gyms` → **`businesses`**, `gymCount` → **`businessCount`**; inside each item `title` → **`name`**
(the organization, business or branch name waiting on the area; `listingId` → `businessId`, `tenantId` →
`organizationId` by §2).

### G16. Error codes

| Code | HTTP | Note |
|---|---|---|
| **`organization_not_active`** | 409 | was `tenant_not_active` (`tenantContext.js:326`, `plan-payment.service.js:118`) |
| **`missing_organization_context`** | 400 | was `missing_tenant_context` (`tenantContext.js:331`) |
| `branch_delete_blocked` | 409 | unchanged |
| `organization_delete_blocked` | 409 | unchanged code (owner); raised when **deleting a business** whose branches cannot be deleted (`gym.service.js:1419,1449`); `data.businessId` (was `listingId`) |

## 11. Amendment A2 (owner, 2026-11-22, final)

Where this section and earlier sections differ, this section wins (except H5, where §3 wins by the owner's word).

### H1. Notification types (`notifications.type`, push `data.type`)

| Before | After | When |
|---|---|---|
| `tenant_approved` | **`organization_approved`** | admin approves the organization (`admin.service.js`); when the first business holds its first branch (`PENDING`), says it is waiting for proof of premises with deep link `/host/businesses/<businessId>/documents`, else `/host/today` |
| `tenant_rejected` | **`organization_rejected`** | admin rejects it (`:596`) |
| `tenant_suspended` | **`organization_suspended`** | admin suspends it (`:631`) |
| metadata `event: 'tenant_status_updated'` | **`organization_status_updated`** | every organization status change (`metadataJson.event` on the four rows above; key `tenantId` → `organizationId`, §2) |
| `tenant_reactivated` | **`organization_reactivated`** | admin reactivates it (`:684`); final (A3 J1) |
| `tenant_submitted_review` | `organization_submitted_review` | to admins, on finalize (`tenant.service.js:404`); follows §2 |
| `listing_approved` / `listing_rejected` | **`business_approved`** / `business_rejected` | business approval (`admin.service.js`); `business_approved` deep link `/host/businesses/<businessId>` (A1 G11); follows §2 |

Every other type is unchanged.

### H2. `FirstBranch` schema

The branch-create body of `POST /host/branches` **without `businessId`** (the business it belongs to is the one
being created or the one in the path). Used as `firstBranch` in `POST /host/businesses` and as the whole body of
`PATCH /host/businesses/:businessId/first-branch`.

| Key | Type | Rule (enterprise D8) |
|---|---|---|
| `branchName` | string | required |
| `cityId` | int | required |
| `areaId` / `areaRequestId` | int | exactly one required |
| `address`, `addressLine1`, `addressLine2`, `postalCode`, `country` | string | `address` required |
| `googlePlaceId` | string | optional |
| `latitude`, `longitude` | number | required (map pin) |
| `phone` | string | required |
| `hours` | WeeklyHours (A3 J15) | optional; default every day 06:00–22:00. `openingTime` / `closingTime` accepted as the one-slot form |
| `timezone`, `currency` | string | optional (server defaults) |
| `tagline`, `description`, `category` | string | optional |
| `establishedYear`, `floorArea` | int | optional |
| `facilitiesJson` | string[] | optional (one amenity list; `facilities` is accepted as the same list) |
| `imagesJson` | string[] (URLs from `POST /host/businesses/staging-images`) | **at least 3** |
| `packages` | MembershipPlan create bodies | at least 1 |

`PATCH /host/businesses/:businessId/first-branch`: any subset of the keys; allowed only while the business is not
approved (409 `business_not_approved` is not used here; after approval the branch is a real branch: 409
`first_branch_already_built`). Answer `{ business: Business }` with `firstBranchDraft` updated.

**Add Business body** (replaces §3 "Add Business request"): `businessName` (required), `businessDescription`,
`genderType`, `contactPhone`, `logoUrl`, `coverImageUrl`, `facilitiesJson`, **`firstBranch: FirstBranch`**
(required). Top-level branch keys are no longer accepted. Answer unchanged: `{ business, branch: null,
heldFirstBranch: true }`.

### H3. Business `kycDocuments` item

`kycDocuments: [{ id, type, status, uploadedAt, reviewedAt, rejectionReason }]` on Business (host and admin views).

| Key | Value |
|---|---|
| `type` | `BUSINESS_REGISTRATION` (optional; drives the verified badge) \| `PROOF_OF_PREMISES` (required for approval) |
| `status` | `PENDING` \| `APPROVED` \| `REJECTED` |
| `uploadedAt`, `reviewedAt` | ISO date-time; `reviewedAt` null until reviewed |
| `rejectionReason` | string or null |

No storage keys, file names or URLs are sent; the file is read only through the `…/stream` routes. The same item
shape is used by `GET /host/businesses/:businessId/kyc-documents` and by the admin `GET
/admin/businesses/:businessId/documents` (A1 G4: `documentType` → `type`; `originalName` removed). Upload body key:
`type` (was `documentType`).

### H4. Refund policy route

`PUT /subscriptions/staff/refund-policy` body keys: `branchId`, **`applyToAllBranches`**, `refundsAllowed`,
`refundWindowDays` (§4 row 320 corrected). Rules as A1 G9.

### H5. Branch detail (§3 wins)

`GET /discovery/branches/:branchId` → `{ branch, business, membershipPlans }`: `branch` has the BranchCard keys,
`business` the BusinessPublic keys without `branches`, `membershipPlans` the plans sold at this branch (§3
BranchDetail). The "New routes" row of §4 now says the same.

### H6. Error code

| Code | HTTP | Note |
|---|---|---|
| **`first_branch_already_built`** | 409 | new: `PATCH …/first-branch` after the business was approved (H2) |

## 12. Amendment A3 (owner, 2026-11-23, final)

Where this section and earlier sections differ, this section wins.

### J1. `organization_reactivated`

Notification type `tenant_reactivated` → **`organization_reactivated`** (A2 H1 had it as "owner may rename"; now final).

### J2. List keys

| Route | Items under | Was |
|---|---|---|
| `GET /discovery/branches`, `/branches/featured`, `/branches/top-rated`, `/branches/nearby`, `/branches/map` | **`branches`** | `gyms` |
| `GET /discovery/businesses/:businessId/branches` | **`branches`** (the duplicate `gyms` key is removed) | `gyms` + `branches` |
| `GET /host/branches`, `GET /host/businesses/:businessId/branches`, `GET /organizations/me/branches` | **`branches`** | (as today) |
| `GET /me/saved-businesses` | **`businesses`** (each the BusinessPublic keys of §3 without `branches`: `id` = `businessId`, `name`, `description`, `logoUrl`, `coverImageUrl`, `city`, `area`, `facilitiesJson`, `businessVerified`, …) | `gyms` |
| `GET /discovery/businesses` | `businesses` (§2) | `organizations` |

### J3. My subscriptions

`GET /me/subscriptions` → `{ memberships: [MemberSubscriptionSummary] }`, each row: `id`, `organizationId`, `businessId`,
**`branchId`**, `businessName`, `subscriptionId`, `planName`, `startDate`, `endDate`, `status`. `branchId` and `businessId`
are new on the row (today the index has no branch). **Server note:** `member_subscription_index` gets a `branch_id` column
(new migration, written with the subscription; rows of a database created before it are filled from the tenant
`member_subscriptions` row); tracked in NEW-312.

### J4. Error table

`branch_delete_blocked` (409) and `organization_delete_blocked` (409) are in the §6 table and in §10 G16; both are
listed again here as the owner asked. `data` for `branch_delete_blocked`: `{ branchId, branchName, counts, reasons, canPause }`;
for `organization_delete_blocked`: `{ businessId, branches, canPause }` (a business whose branches cannot be deleted).

### J5. HostStatus area

`GET /host/status` key is **`area`** (null, or the pending / rejected area request of the organization or its draft first
branch, as `hostStatusArea` sends it today), **not** `pendingArea`. §3 HostStatus is corrected. (`pendingArea` stays on
Organization and Business objects, where the server sends it.)

### J6. Inbox conversations

Every conversation (`GET /host/inbox/inquiries`, `GET /host/inbox/inquiries/:inquiryId`, `GET /me/inbox`, `GET /me/inbox/:conversationId`) nests
**`business { id, name }`** (was `gymListing { id, title, logoUrl, branchId }`) and **`branchName`**. The conversation's own
`branchId` and `organizationId` stay. `logoUrl` is no longer sent inside `business` (owner's shape; ask if a client needs it).

### J7. Staff roles are scoped ORG or BRANCH

A staff role is a `role_assignments` row: `scopeType` **`ORG`** (the whole organization, every branch of every business,
including ones created later) or **`BRANCH`** (the branches listed in `role_assignment_branches`). A response never shows
one business or branch name where the scope is a list.

**`GET /me/staff-status`** → `{ isStaff, organizations: [StaffOrganization] }` (was a flat `branches` list):

| Key | Value |
|---|---|
| `organizationId` | |
| `organizationName` | the organization's name (was `gymName` on each branch) |
| `scopeType` | `ORG` \| `BRANCH`. With several assignments in the organization: `ORG` if any is `ORG`, else `BRANCH` |
| `roleKey` | the highest-level role among the user's active assignments there |
| `designation` | job title, else the role's display name (as today) |
| `branches` | `[{ branchId, branchName, businessId, businessName }]`: **empty for `ORG`**; for `BRANCH` the union of the linked branches that are ACTIVE |

`isStaff` is true when the list is not empty. The client lists an `ORG` user's branches from `GET /me/context`.

**`GET /staff-invites/:staffId`** → `{ staff, organization { id, name }, scopeType, roleKey, branches, host }`
(replaces `branch { id, name }` and `gym { id, name }`); `branches` has the same item shape and is empty for `ORG`. An
invite from the legacy `gym_staff` row has one branch (`scopeType` `BRANCH`, `branches` of length 1). Accept and decline
bodies take `organizationId` (was `tenantId`).

### J8. Add Business

`POST /host/businesses` takes the business fields plus **`firstBranch`**; the schema is the one of `PATCH
/host/businesses/:businessId/first-branch` (A2 H2: `FirstBranch`; the PATCH takes any subset of it). Body keys:
`businessName`, `businessDescription`, `genderType`, `contactPhone`, `logoUrl`, `coverImageUrl`, `facilitiesJson`,
`firstBranch`. §4 row 255 corrected.

### J9. Report only (not changed): staff and role responses that show one name where the scope can be a list

| Response | What it shows | Observation |
|---|---|---|
| `GET /team`, `GET /team/:id` rows (`team.service.js#serializeAssignment`) | `branches: [{ id, name }]` | A list, as it should be, but items lack `businessId` / `businessName` and use `id` / `name`, not the J7 item shape |
| `GET /me/context` `organizations[].branches` (`context.controller.js:56-70`) | `{ id, name, permissions, scopes }` per branch | A list; no `businessId` / `businessName`; `name` is the branch name |
| Approval requests (`approvals.controller.js:48`, `approval.service.js:417,432`) | `branch { id, name }` or null | One branch is correct (a request is made at one branch); `null` means organization-wide |
| `GET /gyms/staff`, `GET /gyms/branches/:branchId/staff` (legacy `gym_staff`) | one row per (person, branch), `branch` single | Scope is represented by several rows; no `scopeType` / `roleKey` (legacy table, F5, deferred) |
| Team welcome e-mail and "You're now {role} at {gymName}" notification (`team.service.js:338-346,752`) | the organization name in `gymName`, branches as text in `scopeText` | Correct, but the payload key `gymName` follows §2 → `organizationName` |
| Approval notification text (`approval.service.js:465`) | "at {branchName}" or "your gym" | One branch for a one-branch request; "your gym" for organization-wide requests (copy only) |

### J10. `FirstBranch` is one schema everywhere (owner, final)

The `FirstBranch` schema of A2 H2 (the branch-create body without `businessId`: `branchName`, `googlePlaceId`, `hours`,
`facilitiesJson`, `imagesJson`, `packages`, plus the address, map pin and phone keys listed there) is the body shape
for all of: `POST /organizations/:organizationId/first-business` (the first business of a new organization: its
`firstBranch` key), `POST /host/businesses` (`firstBranch`), and `PATCH /host/businesses/:businessId/first-branch`
(any subset). One validator, one set of keys. The flat first-branch keys of §4 row 46 (`address`, `latitude`,
`longitude`, `kycDocumentsJson` branch data, `firstBranchDraft` input) are replaced by `firstBranch`.

### J11. Business KYC documents list

`GET /host/businesses/:businessId/kyc-documents` → **`{ documents: [BusinessKycDocument] }`** (item shape: A2 H3). Not a
bare array. The admin `GET /admin/businesses/:businessId/documents` uses the same `{ documents: [...] }` wrapper.

### J12. First-time host drafts are phone-only

> **Replaced by A4 K5 (owner decision R-122, 2026-11-30):** the Become a Host draft is saved on the server. The text
> below is kept for history; for Add Business / Add Branch it still holds (their drafts stay on the phone).

A first-time host's unfinished Become a Host / Add Business form is kept on the phone only. There is **no partial-save
route** and no server draft: the server first sees the business when `POST /host/businesses` (or `POST
/organizations/:organizationId/first-business`) arrives with a complete `firstBranch`. The held first branch
(`firstBranchDraft`, A2 H2) exists only after that call and is edited through the PATCH route.

### J13. Stateless image upload for first-time hosts (owner decision J12)

`POST /host/staging-images` (multipart, field `images`, 1 to 10 files; same file types and size limits as every other image upload). **A4 K1: 1 to 5 files a request; send one photo a request.**

- **Who:** any signed-in user. No organization, no host role and no tenant context needed (a first-time host has none yet). A platform admin is refused (403), as on every host route.
- **Answer 200:** `{ success: true, message: "Images uploaded", data: { urls: string[] } }`, one URL per file, in the order sent. 422 `validation_failed` when no file is sent; 413 / 422 file errors as the other upload routes.
- **Stateless:** the server stores the files (under the caller's own folder) and returns the URLs. It saves **nothing** about a business, an organization or a draft: no row, no link. The client keeps the URLs on the phone and sends them as `imagesJson` of `firstBranch` (A2 H2) or as `logoUrl` / `coverImageUrl` when it submits.
- `POST /host/businesses/staging-images` (§4 row 254) is unchanged: the same upload for an existing organization (stored under its folder).

### J14. First-business body (replaces key notes in J10 and §4 row 46)

`POST /organizations/:organizationId/first-business` body: `organizationName`, `firstBusinessName`, optional
`firstBusinessDescription`, `firstBranch` (`FirstBranch`, A2 H2), and optional `genderType`, `logoUrl`,
`coverImageUrl`. **`kycDocumentsJson` is removed** from this body (and from the Organization object's writable keys):
a business's documents go only through `POST /host/businesses/:businessId/kyc-documents` (A2 H3). Any other key is
refused (`422` `validation_error` / `unknown_field`).

### J15. WeeklyHours (the `hours` value; R-113 H2, H3, H5, H6, written here because §3 only named it)

**Write shape** (`hours` on `POST /host/branches`, branch edits, admin branch routes and `firstBranch`, A2 H2):

```json
{ "v": 1,
  "days": {
    "mon": { "closed": false, "slots": [ { "open": "06:00", "close": "22:00", "for": "all" } ] },
    "tue": { "closed": false, "slots": [ ... ] },
    "wed": ..., "thu": ..., "fri": ..., "sat": ...,
    "sun": { "closed": true, "slots": [] }
  } }
```

| Part | Rule |
|---|---|
| `v` | the number `1` (anything else: `422 hours_invalid`, path `v`) |
| `days` | an object with **all seven keys**, lower-case: `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun`. A missing day, or any other key, is refused (path `days.<key>`) |
| `days.<d>.closed` | boolean. `true` means closed all day: `slots` must then be `[]` |
| `days.<d>.slots` | an array; **1 to 4** slots on an open day. Sent sorted or not; the server returns them sorted by `open` |
| slot `open` | string `HH:MM`, 24-hour clock, two digits each, `00:00` to `23:59` (not `6:00`, not `6:00 AM`) |
| slot `close` | string `HH:MM`, `00:00` to `23:59`, or `24:00` (end of that day). A `close` that is not after `open` means after midnight (`22:00` to `02:00`): allowed only on the **last** slot of a day, and up to `12:00` the next day |
| slot `for` | `all` (default when omitted), `men` or `women` |
| times | local to the branch's `timezone` (IANA name, e.g. `Asia/Karachi`); no seconds, no offset |
| overlap | slots of one day may not overlap, and a slot that runs past midnight may not overlap the next day's first slot (`sun` into `mon` included) |
| open and close equal | refused (`00:00` to `24:00` is the one allowed "open all day") |

**One slot on all seven days** (the website wizard's form) is valid: the same `{ "open", "close", "for": "all" }` slot under each of the seven days, e.g. `06:00` to `22:00`. `for` may be omitted. The server stores it as a uniform week.

**Old pair** (`openingTime`, `closingTime`, both `HH:MM`) is accepted instead of `hours` on create and on edit while the stored week is empty or uniform; it stands for the one-slot form on all seven days. Sending `hours` **and** the pair: `422 hours_invalid`. The pair on a branch that holds a weekly (non-uniform) schedule: `409 hours_schedule_newer`. `hours: null` clears the schedule. The same pair sent back unchanged is no change. When `hours` is sent the server writes `openingTime` (the week's earliest open) and `closingTime` (the latest close, `23:59` for a close at `24:00`) as a summary.

**Errors:** `422 hours_invalid` with `errors: [{ path, message }]` (`path` like `days.mon.slots[0].open`); `409 hours_schedule_newer`.

**Read shape** (every branch object, §3 Branch and BranchCard): `hours` is the same object as above (a branch with only the old pair reads as the uniform week; no hours at all reads `null`); the raw stored column is not sent. Computed beside it: `timezone`, `utcOffsetMinutes`, `hoursToday` `{ day, closed, slots }` (slots may include yesterday's after-midnight slot with `startsYesterday: true`), `openNow` (boolean), `openNowFor` (`all` / `men` / `women` / null) and `nextChange` `{ at (ISO UTC), kind ("opens" | "closes"), for }` or `null` (`null` when open 24 hours every day).

### J16. Admin organization list, and the removed onboarding-images routes

- `GET /admin/organizations` answers `data: { organizations: [Organization], page, total }`. `page` and `total` are inside `data`; the response has **no** envelope `pagination` object and no `limit` / `totalPages` (the client knows the `limit` it sent: `pages = ceil(total / limit)`). Compound-id business rows are excluded (F7; businesses waiting for approval live in `GET /admin/review-queue`).
- `POST` and `PUT /organizations/:organizationId/first-business/images` (was `/tenants/:id/onboarding-images`, §4 rows 48 and 49) are **removed**, not renamed: the server answers `404`. Photos are uploaded with the stateless `POST /host/staging-images` (J13) and sent as `firstBranch.imagesJson` in the first-business body; sending the first-business body again with a new `imagesJson` replaces the list and keeps the other draft keys.

### J17. `clientMessageId` (owner decision)

`POST /host/inbox/inquiries/:inquiryId/reply` (§4 row 289) and `POST /me/inbox/:conversationId/reply` (row 360) take an **optional `clientMessageId`** (string, 1 to 64 characters): the idempotency guard. A retry with the same value in the same conversation by the same sender answers the first message and creates no second one. The snake_case spelling `client_message_id` is **not accepted** (`422 unknown_field`), here or in the chat socket's `message:send` payload.

> **Note on J18 (`businessVerified`):** In `origin/docs/naming-and-contract`, J18 marked `businessVerified` as deferred to `NEW-303`. Since `NEW-303` is now shipped on `main`, `businessVerified` is actively returned on discovery payloads (`BranchCard`, `BusinessPublic`, `BranchDetail`, `TopBusiness`).

## 13. Amendment A4 (owner, 2026-11-30: host journey fixes)

Where this section and earlier sections differ, this section wins. Server: `feat/host-journey-fixes`; spec §13
NEW-317 to NEW-323, decision R-122.

### K1. Photo uploads (`POST /host/staging-images`, `POST /host/businesses/staging-images`)

- **At most 5 files a request** (was 10). Clients send **one photo a request**, up to 3 requests at a time; each
  answers `{ urls: [url] }`. Requests are independent (the route is stateless), so they may run in parallel and be
  retried one by one.
- Each file at most **10 MB** (unchanged). Clients scale photos before upload (longest side 2560 px, JPEG quality
  85); the server scales anything larger to a 2560 px longest side and strips EXIF.
- Refusals (all `{ success: false, message, code, error: { details } }`):

| HTTP | `code` | `details` | When |
|---|---|---|---|
| 413 | `file_too_large` | `{ maxBytes: 10485760, field? }` | one file over 10 MB |
| 413 | `too_many_files` | `{ maxFiles: 5 }` | more files than the route takes in one request |
| 422 | `unsupported_file_type` | | not JPEG / PNG / WebP (e.g. HEIC), or the bytes are not the claimed type |
| 422 | `unexpected_file_field` | `{ field }` | a file under another field name than `images` |
| 422 | `invalid_image` | | the image cannot be decoded, or is over 50 megapixels |
| 422 | (none) | | no file ("At least one image is required") |
| 503 | (none) | | file storage unavailable or slow (30 s); send the photo again |

The same codes apply to every other upload route (logo, cover, documents: `documents` field, PDF also accepted).

### K2. Photo count on submit (FirstBranch `imagesJson`, A2 H2)

`POST /organizations/:organizationId/first-business`, `POST /host/businesses` and `PATCH
/host/businesses/:businessId/first-branch` (merged with the stored draft): **3 to 5** photo URLs. The first is the
cover. Refusal 422 `validation_error` with an `errors[]` item that has its own code:

```json
{ "code": "validation_error", "error": { "details": [
  { "field": "firstBranch", "message": "At most 5 branch images are allowed", "code": "photos_too_many" } ] } }
```

(Shape of `error.details` as amended by A6 M3.)

`photos_too_few` (fewer than 3) / `photos_too_many` (more than 5). On the PATCH route, `field` is `""` when the
body alone is refused and `firstBranch` when the merged draft is. `errors[].code` is optional in general; clients
read it when present.

`coverImageUrl` may be the first photo's URL (the app sends it that way); the server stores it as a pointer to that
photo, and the CMS approval list (`organization.approvalPhotos`) shows that photo **once**, with `kind: "cover"`, in
its place among the photos. Removing it in the CMS removes it everywhere; the next photo becomes the cover.

### K3. Host notifications for business and document decisions

Every one goes through the same path as `organization_approved`: a `notifications` row (in-app list), the socket
events `new_notification` and `notification` to the host's user room, and a push whose `data` carries `type`,
`event`, `deepLink`, `notificationId` and the metadata keys below.

| `type` | When | `deepLink` | `metadataJson` / push `data` |
|---|---|---|---|
| `business_approved` | admin approves a business | `/host/businesses/<businessId>` | `{ event: "business_updated", organizationId, businessId, status: "ACTIVE" }` |
| `business_rejected` (was `listing_rejected`) | admin rejects a business | `/host/businesses/<businessId>` | `{ event: "business_updated", organizationId, businessId, status: "REJECTED", reason, capacityReturned: true }` |
| `business_document_approved` (new) | admin approves one business document | `/host/businesses/<businessId>/documents` | `{ event: "business_updated", organizationId, businessId, documentId, documentType, status: "APPROVED" }` |
| `business_document_rejected` (new) | admin rejects one business document | `/host/businesses/<businessId>/documents` | `{ event: "business_updated", organizationId, businessId, documentId, documentType, status: "REJECTED", reason }` |
| `organization_rejected` (was `tenant_rejected`) | admin rejects the organization | `/host/profile` | `{ event: "organization_status_updated", organizationId, status: "REJECTED", reason }` |
| `organization_suspended` / `organization_reactivated` (were `tenant_*`) | suspend / reactivate | as before | `{ event: "organization_status_updated", organizationId, status }` |
| `organization_submitted_review` (was `tenant_submitted_review`, to admins) | host finalizes | `/admin/organizations/<organizationId>` | `{ event: "organization_status_updated", organizationId, status: "PENDING_REVIEW" }` |

`documentType` is `PROOF_OF_PREMISES` or `BUSINESS_REGISTRATION`. No `listingId` key any more.

### K4. Realtime for administrators: `review_queue_updated`

A socket signed in as a platform administrator (role checked in the database at connect) is in the server room
`platform_admins`; nobody else is. The server emits **`review_queue_updated`**:

```json
{ "kind": "ORGANIZATION" | "BUSINESS",
  "change": "submitted" | "document_uploaded" | "document_reviewed" | "approved" | "rejected",
  "organizationId": "uuid", "businessId": "uuid?", "documentIds": ["uuid"]?, "documentType": "string?",
  "status": "string?", "at": "ISO-8601" }
```

| `kind` / `change` | Sent when |
|---|---|
| `ORGANIZATION` / `submitted` | host finalizes the application (`POST /organizations/:id/finalize`); `status: PENDING_REVIEW` |
| `ORGANIZATION` / `document_uploaded` | host uploads an identity document (`POST /organizations/:id/kyc-documents`); `documentIds`, `documentType` |
| `ORGANIZATION` / `approved`, `rejected` | admin approves / rejects the organization |
| `BUSINESS` / `submitted` | Add Business (`POST /host/businesses`), and the first business when its organization is approved; `status: PENDING` |
| `BUSINESS` / `document_uploaded` | host uploads a business document (`POST /host/businesses/:id/kyc-documents`); `documentIds`, `documentType` |
| `BUSINESS` / `document_reviewed` | admin approves / rejects one business document; `documentIds: [id]`, `documentType`, `status` |
| `BUSINESS` / `approved`, `rejected` | admin approves / rejects the business |

Ids only (no names, reasons or files). The CMS refetches: the review queue (`GET /admin/review-queue`) on any
event, an organization page when `organizationId` matches, a business page when `businessId` matches, and
everything after a reconnect. The per-admin `new_notification` on finalize (the bell) is unchanged.

### K5. Become a Host draft on the server (replaces J12; decision R-122)

1. **Register at the first step:** `POST /organizations/register` (unchanged) creates the DRAFT organization.
2. **Save every step:** `PATCH /organizations/:organizationId/first-business` (owner, `GYM_HOST`; statuses DRAFT,
   PENDING_REVIEW, UNDER_REVIEW as the POST). Body: any subset of the POST keys (`organizationName`,
   `firstBusinessName`, `firstBusinessDescription`, `genderType`, `logoUrl`, `coverImageUrl`, `firstBranch`).
   `firstBranch` is checked in **draft mode**: only the keys sent; `imagesJson` 0 to 5; `packages` may be empty;
   every other FirstBranch rule as A2 H2; unknown keys 422. Keys not sent keep their stored values. The draft save
   does not submit: `kycStatus` and `onboardingStep` are unchanged. Answer `{ onboarding: OnboardingState }`.
3. **Submit:** `POST /organizations/:organizationId/first-business` (unchanged, full FirstBranch, 3 to 5 photos).
4. **Resume on any device:** `GET /organizations/me/onboarding` → `{ onboarding: OnboardingState }`; 404
   `organization_not_found` when the account has no organization (start fresh).

**OnboardingState**

| Key | Type | Notes |
|---|---|---|
| `organization` | `{ id, organizationCode, name, email, phone, cityId, city {id,name}?, areaId, areaRequestId, pendingArea, status, kycStatus, onboardingStep, rejectionReason }` | |
| `business` | `{ name, description, genderType, logoUrl, coverImageUrl }` | `coverImageUrl` falls back to the first photo |
| `branch` | the stored FirstBranch keys except `imagesJson` and `packages` (`branchName`, `cityId`, `areaId` / `areaRequestId`, `address`, …, `hours`, `openingTime`, `closingTime`, `facilitiesJson`, `tagline`, `category`, `establishedYear`, `floorArea`, `currency`) + `pendingArea` | |
| `photos` | `string[]` | `firstBranch.imagesJson`, in order; the first is the cover |
| `plans` | MembershipPlan create bodies | `firstBranch.packages` |
| `plan` | `{ selectedPackageId, selectedPackage {id,name,price,billingCycle}?, paymentMethod, subscription {id,status,paymentStatus,billingCycle,endDate}? }` | |
| `documents` | `[{ id, type, uploadedAt }]` | organization identity documents; no file name or storage key |
| `currentStep` | `organization` \| `business` \| `branchDetails` \| `branchLocation` \| `contactHours` \| `amenities` \| `photos` \| `packages` \| `review` \| `plan` \| `submitted` \| `approved` \| `rejected` | computed (below) |
| `completedSteps` | wizard step names | the steps whose data the submit accepts |
| `updatedAt` | ISO-8601 | |

`currentStep`: DRAFT → the first wizard step whose data the submit would refuse (organization name 2+ characters;
business name 2+; branch name 2+, which defaults to the business name; city, address, area or area request,
latitude and longitude; branch phone; `amenities` is optional and never open; 3 to 5 photos; at least one valid plan),
else `review` before the POST and `plan` after it (`onboardingStep` 3 or more). PENDING_REVIEW / UNDER_REVIEW /
APPROVED → `submitted`; ACTIVE → `approved`; REJECTED → `rejected` (after `reapply` the organization is DRAFT again).

The client builds its wizard from this state (the server wins over a local copy), opens `currentStep`, and keeps a
local copy only as a cache.

### K6. Everything the host app receives: notification types and socket events (as built on `feat/host-journey-fixes`)

**One notification arrives three ways** (`notifications.service.js#createNotification`):

| Channel | Shape |
|---|---|
| In-app (`GET /notifications`) | row `{ id, userId, role, type, title, message, priority, deepLink, isRead, metadataJson, createdAt }` |
| Socket `new_notification` **and** `notification` (same payload, room `user:<id>`) | `{ id, notificationId, title, message, body, type, priority, deepLink, isRead: false, createdAt, metadataJson, event }`, where `event` = `metadataJson.event`, else `type` |
| Push (FCM) `data` | `{ notificationId, type, role, priority, deepLink, title, body, message, event, ...metadataJson }` (`event` as above) |

**`type` is the notification; `event` says what to refresh.** A client switches on `event` (the app's
`invalidateProvidersForEvent` reads `data.event ?? data.type`).

**Business approved is `type: "business_approved"`; `business_updated` is its `event`, not a type.** All four business
decisions carry `event: "business_updated"`. Note for the app: `notification_service.dart` has **no** `business_updated`
case today (it falls to `default`, which only refreshes the bell); it still lists the old `listing_approved` /
`listing_rejected`, which the server no longer sends. Before this branch, a business rejection carried
`event: "branch_updated"` (which the app handles); now it is `business_updated`, so the app must add that case
(refresh host status, businesses, branches, Today, organization) for business screens to refresh live.

**Host notification types (`role: "host"`)**

| `type` | `event` | `deepLink` | `metadataJson` (also in push `data`) | Sent when |
|---|---|---|---|---|
| `organization_approved` | `organization_status_updated` | `/host/businesses/<businessId>/documents` when the first business waits for proof of premises, else `/host/today` | `{ event, organizationId, status, businessId? }` | admin approves the organization |
| `organization_rejected` | `organization_status_updated` | `/host/profile` | `{ event, organizationId, status: "REJECTED", reason }` | admin rejects it |
| `organization_suspended` | `organization_status_updated` | `/host/profile` | `{ event, organizationId, status: "SUSPENDED" }` | admin suspends it |
| `organization_reactivated` | `organization_status_updated` | `/host/today` | `{ event, organizationId, status: "ACTIVE" }` | admin reactivates it |
| `business_approved` | `business_updated` | `/host/businesses/<businessId>` | `{ event, organizationId, businessId, status: "ACTIVE" }` | admin approves a business |
| `business_rejected` | `business_updated` | `/host/businesses/<businessId>` | `{ event, organizationId, businessId, status: "REJECTED", reason, capacityReturned: true }` | admin rejects a business |
| `business_document_approved` | `business_updated` | `/host/businesses/<businessId>/documents` | `{ event, organizationId, businessId, documentId, documentType, status: "APPROVED" }` | admin approves one document |
| `business_document_rejected` | `business_updated` | `/host/businesses/<businessId>/documents` | `{ event, organizationId, businessId, documentId, documentType, status: "REJECTED", reason }` | admin rejects one document |
| `branch_suspended` | `branch_suspended` | `/host/branches` | `{ event, branchId, reason }` | admin suspends a branch |
| `branch_visibility` | `branch_visibility` | `/host/businesses` | `{ branchId }` | admin changes a branch's traveller visibility |
| `branch_quota_reached` | `branch_quota_reached` | `/host/businesses` | `{ organizationId }` | the branch pool is full |
| `area_request_decided` | `area_request_decided` | (none) | `{ areaRequestId, status }` | admin decides a typed-area request |
| `host_update` | `host_update` | `/host/profile` | `{ organizationId }` | provisioning finished |
| `inquiry_received` | `inquiry_received` | `/host/inbox` | `{ conversationId, branchId }` | a traveller sends an inquiry |
| `review_submitted` | `review_submitted` | `/host/businesses` | `{ branchId, reviewId }` | a traveller reviews a branch |
| `review_rejected` | `review_rejected` | `/host/businesses` | `{ reviewId }` | moderation removes a review |
| `subscription` | `host_plan_<kind>` | `/host/subscriptions` | `{ event, subscriptionId, status }` | GymsEra plan notices (renewal, lapse, …) |
| `subscription_pending` | `subscription_pending` | `/host/operations?tab=subscriptions&filter=PENDING&subscriptionId=<id>` | `{ subscriptionId, … }` | a member subscription waits for the host |
| `payment_update` | `payment_update` | `/host/subscriptions` | `{ subscriptionId }` | a member payment changes |
| `staff_action_pending` | `staff_action_pending` | `/host/subscriptions` | `{ subscriptionId, branchId }` | staff action waits for approval |
| `staff_action_requested` | `staff_action_requested` | `/host/branches/<branchId>/staff-requests` | `{ requestId, branchId, organizationId }` | staff submits an expense |
| `staff_invite_accepted` | `staff_invite_accepted` | `/host/branches/<branchId>/staff` | `{ staffId, branchId, organizationId }` | an invitee accepts |
| `staff_invite_declined` | `staff_invite_declined` | `/host/branches/<branchId>/staff` | `{ branchId, organizationId }` | an invitee declines |
| `device_offline` | `device_offline` | `/host/devices` | `{ deviceId }` | an access device stops reporting |
| `approval_request` | `approval_request` | (none; `/host/approvals` is not in G11) | `{ event, requestId, actionKey, branchId }` (NEW-324; was empty) | a staff action needs approval (owner and approvers) |
| `approval_approved` / `approval_rejected` (`role: traveler`, to the staff member who asked) | same as `type` | (none) | `{ event, requestId, actionKey, reason? }` (NEW-324; was empty) | an approver decides |

**Other socket events a host receives**

| Event | Room | Payload |
|---|---|---|
| `new_message` | conversation, branch staff, owner | `{ id, conversationId, senderId, senderType, text, isRead, createdAt, tempId, clientMessageId }` |
| `conversation_updated` | conversation, branch staff, owner, traveller | `{ conversationId, lastMessageText, lastMessageAt, unreadCountUser, unreadCountHost, type, ... }` |
| `messages_read` | conversation | `{ conversationId, readerRole, readAt }` |
| `message_deleted` | conversation | `{ conversationId, messageId }` |
| `user_typing` | conversation (not the sender) | `{ conversationId, userId, userName, isTyping }` |
| `grants.changed` | `user:<id>` | `{ userId }` (re-read permissions; the server re-syncs the socket's rooms) |

**Admin (CMS) event:** `review_queue_updated` to room `platform_admins` (K4):
`{ kind: "ORGANIZATION" | "BUSINESS", change: "submitted" | "document_uploaded" | "document_reviewed" | "approved" | "rejected", organizationId, businessId?, documentIds?, documentType?, status?, at }`.
Admins also receive `organization_submitted_review` as a notification (K3) on `new_notification` / `notification`.

### K7. Removing an application photo is idempotent (NEW-325)

`DELETE /admin/organizations/:organizationId/approval-photos` body `{ imageUrl }`:

| Case | Answer |
|---|---|
| the photo is on the application | 200 `{ removedFrom: "logo" \| "cover" \| "gallery" }`; removed from every field, audited |
| removed from this application before (audit log) | **200 `{ removedFrom: null, alreadyRemoved: true }`**; nothing changes |
| never on this application | 404 `photo_not_found` |

## 14. Amendment A5 (owner, 2026-12-02: a member cancels their own subscription)

Where this section and earlier sections differ, this section wins. Server: `feat/member-cancel-notify`; spec §13
NEW-336 to NEW-339, NEW-344 and NEW-345 (NEW-340 to NEW-343 are app work). Refund rules and money logic are unchanged.

### L1. Host notification `subscription_cancelled_by_member` (adds a row to K6)

Sent when a member cancels their own subscription (`POST /subscriptions/:id/cancel`) to the owner and to the staff who
hold `subscriptions.view` at that branch, never to the person who cancelled. A staff cancel
(`POST /subscriptions/staff/:id/cancel`) sends nothing. Delivered as K6 describes (row, `new_notification` /
`notification`, push). A notification that fails never fails the cancel.

| `type` | `event` | `deepLink` | `role` |
|---|---|---|---|
| `subscription_cancelled_by_member` | `subscription_updated` | `/host/subscriptions` | `host` |

`metadataJson` (also in push `data`, where every value is a string and a `null` key is left out):
`{ event, organizationId, businessId, branchId, subscriptionId, planName, memberName, endDate, refundRequestable,
cancelledAt }`. `memberName` is the first name and the last name's initial (`Ayesha K.`; one word stays as it is;
`A member` when there is no name). `endDate` is `YYYY-MM-DD`, `cancelledAt` ISO-8601. `refundRequestable` (boolean) is
`canRequest` of `GET /subscriptions/:id/refund-request` right after the cancel.

Who reads `role: "host"` rows: see L4.

### L2. `refundPolicy` on the public branch detail

`refundPolicy: { "refundsAllowed": boolean, "refundWindowDays": integer | null }` (days from the payment; `null` = no
limit). Read-only, no new route:

- `GET /discovery/branches/:branchId` → `data.branch.refundPolicy` (`null` only if the policy could not be read; show
  nothing then, do not assume).
- `GET /discovery/businesses/:businessId` → `data.business.branches[].refundPolicy`.

Branch list cards (BranchCard in lists, nearby, map, featured) do not carry it. These responses are public and may be
cached by a CDN for up to 60 s, so a policy change can take that long to show.

### L3. `GET /subscriptions/:id/cancel-preview` (new route)

The member's own subscription only (the same lookup as `POST /subscriptions/:id/cancel`): anyone else's is **404**; no
token 401. Read-only. Answer (`data`):

| Key | Type | Notes |
|---|---|---|
| `canCancel` | boolean | false when CANCELLED or EXPIRED |
| `status` | `PENDING` \| `ACTIVE` \| `FROZEN` \| `EXPIRED` \| `CANCELLED` | |
| `endDate` | `YYYY-MM-DD` | |
| `daysLeft` | integer | days of access lost, in the branch's calendar, from today (or the start date if later); 0 when `canCancel` is false |
| `refundsAllowed` | boolean | the branch policy |
| `refundWindowDays` | integer \| null | |
| `windowEndsAt` | ISO-8601 \| null | set when refunds are on, a payment exists and the branch has a window (also when it has passed) |
| `suggestedRefund` | `{ amount: "1234.00", currency: "PKR" }` \| null | the quote's prorated suggestion; null when nothing would be suggested. Not a promise: the member asks after cancelling and the branch decides |
| `message` | string | one or two English sentences, ready to show |

### L4. Which rows `GET /notifications` covers (NEW-339, NEW-345)

`GET /notifications`, `GET /notifications/unread-count`, `PATCH /notifications/:id/read` and `…/read-all` cover the
caller's own rows with the role of their account (`traveler`, `host`, `staff` or `admin`) **plus `host` and `staff`
while they are active staff in any organization**. An invited team member (account role `MEMBER`) therefore reads
`traveler`, `host` and `staff` rows together; a traveller reads neither `host` nor `staff` rows; removed or suspended
staff stop reading them. Request and response shapes are unchanged.

### L5. Member refund decision notifications (NEW-344)

`refund_approved` / `refund_rejected` (`role: "traveler"`, to the member) carry
`metadataJson: { refundRequestId, subscriptionId }`, on the row, the socket events and push `data`. `event` is the
`type`; there is no deep link.

## 15. Amendment A6 (2026-12-02: verified badge notifications, notification metadata, field names on 422)

Where this section and earlier sections differ, this section wins. Server: `feat/verify-notify-validation-details`;
spec §13 NEW-350 to NEW-353, decision R-124.

### M1. Host notifications `business_verified` and `business_unverified` (add two rows to K6)

Sent to the business's host (else the organization's owner) when `POST` / `DELETE
/admin/businesses/:businessId/verify` **changes** the badge. A repeated verify, or a revoke of a business with no badge,
sends nothing. Delivered as K6 describes (row, `new_notification` / `notification`, push), `role: "host"`, priority
`high`. A notification that fails never undoes the decision.

| `type` | When | `deepLink` | `metadataJson` / push `data` |
|---|---|---|---|
| `business_verified` | admin gives the verified badge | `/host/businesses/<businessId>` | `{ event: "business_updated", organizationId, businessId, status }` |
| `business_unverified` | admin removes the verified badge | `/host/businesses/<businessId>` | `{ event: "business_updated", organizationId, businessId, status }` |

`status` is the business's own `status` (e.g. `ACTIVE`, `PENDING`), not a verification state; the `type` says which way
the badge went. A badge set or removed by a **document** decision still sends only `business_document_approved` /
`business_document_rejected` (K3).

### M2. Metadata of `team_invite` and the payout alert (rows that arrived with none)

| `type` | `event` | `metadataJson` / push `data` |
|---|---|---|
| `team_invite` | `team_invite` (none of its own) | `{ assignmentId, organizationId, roleKey }` |
| `SECURITY_ALERT` (payout bank details changed) | `payout_details_changed` | `{ event: "payout_details_changed", organizationId }` |

The payout alert is pushed once (it also sent a second push with no title or body). Neither has a deep link.

### M3. 422 from request validation: `error.details` is the list of failed fields

Every 422 `validation_error` produced by the server's request validation (every route that validates its body, query
or path, including the unknown-field refusal, and the held first branch check of K2):

```json
{ "success": false, "message": "Validation failed", "code": "validation_error",
  "error": { "code": "validation_error", "message": "Validation failed",
             "details": [ { "field": "name", "message": "Name is required" },
                          { "field": "surprise", "message": "Unknown field", "code": "unknown_field" } ] },
  "errors": [ ...the same list ], "data": { "errors": [ ...the same list ] } }
```

- `field` is the request's own path (`name`, `items[0].id`, a query or path parameter name). It is `""` when a check
  refuses the body as a whole (K2), and `firstBranch` for any refusal inside that object (the `message` names the key).
- `code` is optional (`unknown_field`, `photos_too_few`, `photos_too_many`).
- **Changed:** `error.details` was `{ "errors": [...] }`; it is now the array itself. Status, `code`, `message`,
  top-level `errors` and `data.errors` are unchanged. Read `errors` or `error.details`, not `error.details.errors`.
- Not covered: a 422 raised by business rules keeps its own `details` object (e.g. `business_requirements_missing`:
  `{ missing }`), and so does a model-level validation error (`{ errors }`).

## 16. Amendment A8 (owner, 2026-12-02: member list fields)

Server: `fix/new-247-member-list-verified`. Additive; no client has to change.

- `GET /organizations/me/members`: each member also carries `isVerified` (boolean), the same value `GET /users/:id` reports
  (NEW-404). The join date stays `createdAt` in the list and `memberSince` on `GET /users/:id` (the same instant).

## 17. Amendment A7 (2026-12-02: every plan field of `packages[]`)

Server: `fix/new-370-branch-plan-fields`; spec §13 NEW-370.

On `POST /host/businesses`, `POST /host/branches`, `PATCH /organizations/:organizationId/first-business` and
`/host/businesses/:businessId/first-branch` (built at business approval), each `packages[]` item may carry
`name`, `price`, `description`, `durationType`, `durationValue`, `joiningFee`, `securityFee`, `visitLimit`,
`freezeLimitDays`, `isTrial`, `isPublic`, and the plan built keeps all of them. Before, `joiningFee`, `securityFee`,
`visitLimit`, `freezeLimitDays` and `isTrial` took defaults. A blank, non-numeric or out-of-range number
(`visitLimit` < 1, others < 0) takes the default. `durationValue` counts units of `durationType` (`QUARTERLY` 1 is
3 months, `YEARLY` 1 is 1 year).

## 18. Amendment A9 (2026-12-02: host operations round 2)

Where this section and an earlier section differ, this section wins. Server branch `feat/host-ops-round2`; spec §13 NEW-355 to NEW-359.

### N1. Manual enrollment joining fee and waiver (NEW-355, R-125)

One server rule applies to traveller checkout and every manual staff/host path: `joiningFee` is charged only when the member has no earlier subscription at that branch whose status is other than `PENDING`. An earlier `ACTIVE`, `FROZEN`, `EXPIRED` or `CANCELLED` row makes it zero.

These bodies accept optional boolean `waiveJoiningFee` (unknown fields remain refused):

- `POST /subscriptions/staff`
- `POST /subscriptions/preview` (also optional `userId` for the returning-member check)
- the `members.create` command payload, including `POST /organizations/me/members/enroll` and `POST /host/branches/:branchId/members`

`true` requires `payments.waive_joining_fee` at the branch. It is on by default for OWNER and ORG_ADMIN, off for every other preset, and grantable per role in Team & Access. Without it: 403 `permission_denied`; absent / false is unchanged. `POST /payments/:paymentId/action` with `{ action: "verify", waiveJoiningFee: true }` uses the same permission.

Preview and manual/payment results add these server-computed fields (existing fields stay):

`{ price, joiningFee, securityFee, total, isNewMember, joiningFeeWaived }`.

`joiningFeeWaived` is true only when an explicit permitted waiver removed a positive amount; it is false when a returning member owes no joining fee by rule. The stored payment amount, invoice total and revenue all use `total`. An explicit waiver is stored as the invoice `discountAmount`; invoice `lineItems` includes `{ type: "DISCOUNT", label: "Joining fee waived", amount }`. Audit action `payments.waive_joining_fee` records the actor, waived amount and final payment amount.

### N2. Traveller membership start date on payment approval (NEW-356, R-126)

`POST /payments/:paymentId/action` accepts optional `startDate` in `YYYY-MM-DD` form only with `action: "verify"` for a traveller-created pending `MEMBERSHIP`. It must be from today through 30 calendar days ahead, inclusive, measured in the membership branch timezone. The server recomputes `endDate` from the plan. Supplying it requires grantable `subscriptions.set_start_date`, on by default only for OWNER and ORG_ADMIN; otherwise 403 `permission_denied`. The normal subscription activation writes the dates and QR, synchronizes `UserGymMembership`, triggers device reconciliation, and records audit action `subscriptions.set_start_date`.

### N3. Staff member photo (NEW-357)

`POST /host/branches/:branchId/members/:memberUserId/photo` accepts one sanitized JPEG, PNG or WebP in multipart field `image`, with the shared 10 MB image limit. The target must have a subscription at that branch and the caller needs branch permission `members.update`. It replaces `User.profileImageUrl`, removes the prior managed object when possible, and audits `members.photo.update` without storing image bytes or URLs in the audit. Staff member lists/details, subscription list/detail rows, member lookup, dashboard/check-in rows and attendance list rows expose `profileImageUrl` in their existing user/member object.

### N4. Recurring expenses verified (NEW-358)

Both host expense create/update and the shared `expenses.create` command accept and persist `isRecurring`, `recurrenceFrequency`, and `recurrenceEndDate`. There is no instalment/installment counter in this contract or model.

### N5. Host notification audience (NEW-354)

The payout-details Security Alert addressed to the organization owner and the immediate team-access notification addressed to the added staff user are stored with notification `role: "host"`. Existing `readableRoles` makes host rows readable to active indexed team members whose platform account remains MEMBER.

### N6. Read-only plan anomaly report (NEW-359)

`node scripts/report-host-plan-anomalies.js` performs SELECTs only under read-only sessions and changes nothing. It prints one JSON row per business containing only `organizationId`, `gymId`, anomaly counts and plan-ID arrays, plus count-only summary/failure rows. It never prints business/person names, emails, phone numbers, database names, connection strings, secrets or raw database errors. Become-a-Host provenance is conservatively identified by matching a first-business plan to a package in the stored first-branch onboarding draft; duration thresholds apply to every plan.

## 19. Amendment A10 (2026-12-02: host operations round 2b)

Where this section and an earlier section differ, this section wins. Server branch `feat/host-ops-round2`; spec §13 NEW-360 onwards.

### P1. A waiver in a staff request (NEW-360)

`POST /staff/branches/:branchId/action-requests` with `actionType: "add_member"` and `payload.waiveJoiningFee: true` answers 403 `permission_denied` when the sender does not hold `payments.waive_joining_fee` at the branch the member would join. The same holds for `members.create` requests (as in A9 N1). When a request is approved, a waiver whose requester lacks the permission at that time is ignored: the approval succeeds and the member is charged in full.

### P2. Unknown fields on the A9 N1 routes (NEW-361)

This replaces "unknown fields remain refused" in A9 N1. `POST /organizations/me/members/enroll`, `POST /host/branches/:branchId/members`, `POST /subscriptions/preview` and `POST /subscriptions/staff` are stage-2 routes: an unknown field is logged, and refused only from R-61's switch. `waiveJoiningFee` must still be a boolean.

### P3. Setting a member photo (A9 N3, confirmed; NEW-362)

- `POST /api/v1/host/branches/:branchId/members/:memberUserId/photo`, headers `Authorization` and `X-Organization-Id`.
- Body: `multipart/form-data` with one file field `image` (JPEG, PNG or WebP, at most 10 MB) and no other field.
- Permission: `members.update` at `:branchId`. Held by default by `OWNER`, `ORG_ADMIN`, `MANAGER`, `BR_ADMIN` and `DESK`; `TRAINER` and `SUPPORT` only when it is granted to them. No owner or manager role is needed beyond that. The photo is replaced at once for every holder (no approval step).
- 200 `data: { profileImageUrl }`. Refusals: 403 without the permission; 404 when the member has no subscription at that branch; 413 `file_too_large`; 422 `image_required`, `unsupported_file_type`, `unexpected_file_field`.

### P4. Start date when approving (A9 N2, confirmed)

- `POST /api/v1/payments/:paymentId/action`, headers `Authorization` and `X-Organization-Id`.
- Body (JSON): `{ "action": "verify", "startDate": "YYYY-MM-DD" }`; `waiveJoiningFee` (boolean) and `notes` stay optional.
- Permissions at the payment's branch: `payments.verify` (default `OWNER`, `ORG_ADMIN`, `MANAGER`) and, only when `startDate` is sent, `subscriptions.set_start_date` (default `OWNER`, `ORG_ADMIN`). Either can be granted to another role. A `MANAGER` approves without a date unless granted the second one. `waiveJoiningFee: true` needs `payments.waive_joining_fee` (default `OWNER`, `ORG_ADMIN`).
- Refusals: 404 without `payments.verify`; 403 `permission_denied` without the second permission; 422 `start_date_not_allowed` (not `verify`, or not a traveller's pending membership), 422 `start_date_out_of_range` (before today or more than 30 days ahead, branch timezone), 422 for a wrong format.

### P5. Attendance list fields (NEW-363)

Permission `checkins.view` (default `OWNER`, `ORG_ADMIN`, `MANAGER`, `BR_ADMIN`, `DESK`, `TRAINER`; `SUPPORT` only when granted). No field was renamed or removed.

| Wanted | `GET /api/v1/attendance`, `/today`, `/range?from&to`, `/customer/:userId` (`data.logs[]`) | `GET /api/v1/host/branches/:branchId/checkins` (`data.logs[]`) |
|---|---|---|
| Member name | `user.fullName` | `user.fullName` (also `userName`) |
| Photo (may be null) | `user.profileImageUrl` | `user.profileImageUrl` |
| Branch name | `branch.branchName` (**new**, `branch { id, branchName }`) | `branch.branchName` (**new**) |
| Check-in | `checkInAt` | `checkInAt` (**new**; `createdAt` is the same value) |
| Check-out (null while inside) | `checkOutAt` | `checkOutAt` (**new**, see below) |

The host list holds only open or check-in-only rows (`attendanceType: "CHECK_IN"`); a checked-out visit leaves it. Use `GET /attendance` where check-out times are shown.

### P6. Amount on a pending membership (`POST /api/v1/payments`, NEW-364, R-127)

Applies when `referenceEntityId` is a membership with status `PENDING` and `paymentFor` is `MEMBERSHIP` or left out.

- Minimum = `total` of `POST /subscriptions/preview` for that member, plan and branch (price + joining fee if a new member + security fee). That amount or more is accepted; a lower one is refused.
- New optional body field `waiveJoiningFee` (boolean). `true` needs `payments.waive_joining_fee` at the membership's branch (default `OWNER`, `ORG_ADMIN`) and lowers the minimum by the joining fee. The payment, invoice and revenue hold the amount sent; the invoice `discountAmount` holds the waived part; audit `payments.waive_joining_fee`. Send the field whenever the user turned the waiver on, with the preview's reduced `total` as `amount`.
- Refusal: **422** `error.code` `amount_below_expected`, `message` "The amount is below the 2600.00 due for this membership" (the figure varies), `error.details` `{ expectedAmount, price, joiningFee, securityFee, joiningFeeWaived }` (numbers). Nothing is written.
- Refusal: **403** `permission_denied`, "You do not have permission to waive the joining fee here".
- Every other membership status (renewals) and payments without `referenceEntityId` are not checked.

**Renewing a pending membership (NEW-369, R-131):** `subscriptions.create` (`POST /actions/subscriptions.create`, its approval) and approving a staff `renew` request answer **409** "This membership is still waiting for its first payment" for a `PENDING` membership, as the member's own renew does; it stays `PENDING`.

### P7. Every flow that creates a payment

| Flow | How the payment is created | Pending rule |
|---|---|---|
| Add Member (app, CMS; direct or by approval or staff request) | The server, at the preview total | Not applicable (server amount) |
| Traveller subscribes, renews or upgrades (app, web) | The server (`POST /subscriptions`, `/subscriptions/:id/renew`, `/member/subscriptions/:id/upgrade`), `PENDING` | Not applicable; verifying it later is not re-priced |
| Host Renew (app) | `subscriptions.create` makes the membership `ACTIVE` (a `PENDING` one is refused with 409, NEW-369), then `POST /payments` with the plan price | **Not hit** |
| Choose Plan for a lapsed member (app, owner) | `POST /subscriptions/staff` creates an `ACTIVE` membership and its payment, then `POST /payments` with the plan price (a second payment, as before) | **Not hit** |
| Choose Plan by a team member whose app does not send a request instead (not verified on a device) | Same calls, but the membership is `PENDING` | **Hit**: refused when a security or joining fee is due |
| Record Cash Payment (app, pending membership) | `POST /payments` | **Hit** |
| App `master` (1.1.0+31, and builds back to 1.0.0+18), waiver box "Waive Admission Fee" off | sends price + joining + security | Accepted |
| The same builds, waiver box on | sends the reduced total without `waiveJoiningFee` | **Refused (422)** for a new member |
| App `feat/host-ops-round2` (`4b4758e`, NEW-380) | sends the preview total, with `waiveJoiningFee: true` when the waiver is on | Accepted |
| CMS Record Payment (member page, Subscriptions page) | `POST /payments`, preview total (`main`: price + joining + security); no waiver offered | **Hit**, accepted |
| CMS Payments page, app Payments tab | `POST /payments` without `referenceEntityId`; activates nothing | Not hit |
| Staff request `upgrade`, approved | The server | Not applicable |
| Activate (no payment) | No payment | See P9 |

### P8. One branch only (NEW-365, R-128; NEW-366)

All refusals here are **403** `permission_denied`.

| Route | Rule | `message` |
|---|---|---|
| `POST /actions/:actionKey` and `POST /approvals/:id/approve` | `payload.branchId`, if sent, equals the request's `branchId` | "The branch in this request belongs to another branch" |
| `subscriptions.create`, `subscriptions.plan.change` | the subscription is at `branchId` | "That subscription belongs to another branch" |
| `payments.refund`, `ledger.close` | the payment / ledger day is at `branchId` | "That payment / That ledger day belongs to another branch" |
| `POST /payments` | the membership's branch is the payment's branch; a different `branchId` is refused. Without `branchId` the membership's is used | "That membership belongs to another branch" (or the usual record-payments refusal) |
| `POST /payments/:id/action` `verify`, `/verify` | a payment filed under another branch than its membership needs `payments.verify` at both | "That membership belongs to another branch" |
| `POST /staff/branches/:branchId/action-requests` and its approval | `payload.branchId` and `payload.subscriptionId` belong to `:branchId` | "The branch in this request belongs to another branch" / "That subscription does not belong to this branch" |
| `POST /subscriptions/staff` | `members.create` at `branchId` (default `OWNER`, `ORG_ADMIN`, `MANAGER`, `BR_ADMIN`, `DESK`) | "You do not have permission to add members at this branch" |

`subscriptions.pause` / `subscriptions.cancel` for another branch's membership stay **409**, as before.

### P9. Activate without payment (NEW-368, R-130)

`POST /api/v1/subscriptions/staff/:id/activate` (no body).

- Permission: `payments.verify` at the membership's branch. Held by default by `OWNER`, `ORG_ADMIN` and `MANAGER` (Branch Manager); `BR_ADMIN`, `DESK`, `TRAINER` and `SUPPORT` do not hold it unless it is granted to them.
- Refusal with `subscriptions.view` but without it: **403**, `error.code` `permission_denied`, `message` **"You do not have permission to activate a membership without payment here"**.
- With neither permission at that branch: **404** "Subscription not found". Already active or cancelled: 409, as before.
- Audit `subscriptions.activate_without_payment`.
- Clients: show Activate only when the user holds `payments.verify` at the membership's branch, and show the 403 `message`.

### P10. Contact details in attendance rows (NEW-367, R-129)

This changes P5. On `GET /attendance`, `/today`, `/range`, `/customer/:userId`, `user.email` and `user.phone` are **absent** (not null) on rows at a branch where the caller lacks `members.pii.view` (default holders: every role with `checkins.view` except `TRAINER`). `user.fullName` and `user.profileImageUrl` are always sent.

## 20. Amendment A11 (2026-12-03: My Committee personal tracker — NEW-410, NEW-411, R-142)

Personal savings committee ("BC" / "kisht") tracker for the organization owner. Tracks only what the owner pays in each round, when their payout arrives, and what remains to pay. Not a committee manager: no member lists, draws, organiser tools, or instalment counters.

### Separation & privacy guarantees (NEW-411, R-142)

- **Fully separate tables** (`committees`, `committee_rounds`, `committee_payments` in tenant migration `033_create_committee_tables`; `TARGET_SCHEMA_VERSION = 33`).
- A committee payment or payout is **never** revenue, expense, profit, invoice, tax, or ledger, and never appears in host dashboards, ledger, financial reports, CSV/PDF exports, or payouts.
- **Permission & scope:** New org-scoped permission `committee.manage` (`orgOnly: true`, default granted to `OWNER` only — **not** `ORG_ADMIN`, staff, or members; grantable per org-scoped role via Role & Permission management). Every route requires `authenticate`, `refusePlatformAdmin.committee` (`403 committee_not_for_platform_admins` — platform admins never see or list committees), `tenantContext.forTeamRoutes`, and `can('committee.manage', { orgWide: true })` (`403 forbidden`). No branch header is required; scope is organization-wide (`owner`-level).
- **Money & dates:** Amounts use decimal strings with 2 fractional digits (`"5000.00"`), arithmetic uses minor units (`toMinorUnits` / `fromMinorUnits`). Schedules and `isOverdue` / `today` calculations use the committee's IANA timezone (defaulting to the owner's latest active `DeviceToken.timezone`, then first active/any `Branch.timezone`, then `Asia/Karachi`).
- **Audit & realtime:** Every create, update, archive, payment create/update/delete, and payout recording writes an `AuditLog` entry (`committee.create`, `committee.update`, `committee.archive`, `committee.payment.create`, `committee.payment.update`, `committee.payment.delete`, `committee.payout.record`) and emits socket event `committee_updated` to the organization's host room.

### Common errors across all `/api/v1/host/committees*` routes

| HTTP | `error.code` | When | `error.details` |
|---|---|---|---|
| `401` | `unauthorized` | Missing/invalid bearer token | — |
| `403` | `committee_not_for_platform_admins` | Caller is a `platformAdmin` | — |
| `403` | `forbidden` | Caller lacks `committee.manage` | — |
| `404` | `organization_not_found` / `not_found` | Unresolved `X-Organization-Id` or non-member | — |
| `422` | `validation_error` / `UNKNOWN_FIELD` | Invalid params/body or unknown JSON key (`validate.strict`) | `[{ field, message }]` |

### `GET /api/v1/host/committees`

List committees for the organization.

- **Query:** `status` optional — one of `active`, `completed`, `archived`, `all`. When omitted, returns `active` and `completed` committees (excludes `archived`).
- **Response `200`:** `{ success: true, message: "Committees retrieved", data: { committees: CommitteeSummaryItem[] } }`
  - Each item includes scalar committee fields (`id`, `name`, `roundAmount`, `participants`, `frequency`, `startDate`, `dueDay`, `payoutTurn`, `expectedPayoutAmount`, `currency`, `timezone`, `notes`, `status`, `payoutReceivedAmount`, `payoutReceivedDate`, `payoutNote`, `createdBy`, `archivedAt`, `archivedBy`, `createdAt`, `updatedAt`) and server-computed `summary` (`rounds` is omitted on list items).
  - `summary`: `{ currency, totalScheduled, totalPaid, totalRemaining, expectedPayout, payoutReceived, payoutReceivedDate, netPosition, nextDueDate, nextDueAmount, nextDueRoundNumber, overdueRoundsCount, overdueAmount, paidRounds, totalRounds }`, where `netPosition = (payoutReceived ?? 0) - totalPaid`.

### `POST /api/v1/host/committees`

Create a committee and generate `participants` rounds in one transaction.

- **Body (strict — unknown keys rejected with `422`):**
  - `name` (required, string, trimmed non-empty, max `150`)
  - `roundAmount` (required, positive money `> 0`, `<= 999999999.99`, up to 2 decimal places)
  - `participants` (required, int `2..200` — minimum 2 participants enforced)
  - `frequency` (required, `"weekly"` | `"monthly"`)
  - `startDate` (required, `YYYY-MM-DD`)
  - `dueDay` (optional nullable int; `"monthly"` day `1..31` with month-end clamping e.g. `31` -> `28`/`29` in Feb, `30` in Apr; `"weekly"` ISO 8601 weekday `1..7` where **`1 = Monday`, `2 = Tuesday`, `3 = Wednesday`, `4 = Thursday`, `5 = Friday`, `6 = Saturday`, `7 = Sunday`**; defaults from `startDate`)
  - `payoutTurn` (required, int `1..participants`)
  - `expectedPayoutAmount` (optional nullable positive money; defaults to `roundAmount * participants`)
  - `currency` (optional nullable supported ISO 4217 code; defaults to branch currency or `"PKR"`)
  - `timezone` (optional nullable valid IANA timezone)
  - `notes` (optional nullable string, max `2000`)
- **Schedule generation:**
  - `monthly`: `dueDay` is day of month `1..31` with month-end clamping (`min(dueDay, daysInMonth)` — e.g. `31` -> `28`/`29` in Feb, `30` in Apr/Jun/Sep/Nov). Round `1` lands in `startDate`'s month if `dueDay >= day(startDate)`, otherwise the next month; subsequent rounds advance `+1` calendar month per round with clamping.
  - `weekly`: `dueDay` is ISO 8601 weekday `1..7` (**`1 = Monday` ... `7 = Sunday`**). Round `1` falls on the first matching weekday on or after `startDate`; subsequent rounds step `+7` calendar days per round.
- **Response `201`:** `{ success: true, message: "Committee created", data: { committee } }` (includes full `summary` and `rounds[]` ordered by `roundNumber` ascending).

### `GET /api/v1/host/committees/:committeeId`

Get a single committee with its `summary`, `rounds[]` (`amountRemaining`, `isOverdue`, nested `payments[]` ordered by `paidDate` asc, `createdAt` asc), and status.

- **Params:** `committeeId` (UUID)
- **Response `200`:** `{ success: true, message: "Committee retrieved", data: { committee } }`
- **Errors:** `404 committee_not_found`

### `PATCH /api/v1/host/committees/:committeeId`

Update committee fields. Safe schedule regeneration runs automatically if any of `startDate`, `frequency`, `participants`, `dueDay`, or `roundAmount` changes **while zero payments are recorded**.

- **Body (strict, all optional):** `name`, `roundAmount`, `participants` (`2..200`), `frequency`, `startDate`, `dueDay` (weekly ISO `1..7` Mon..Sun; monthly `1..31`), `payoutTurn`, `expectedPayoutAmount`, `currency`, `timezone`, `status` (`active`|`completed`|`archived`), `notes`.
- **Response `200`:** `{ success: true, message: "Committee updated", data: { committee } }`
- **Errors:**
  - `404 committee_not_found`
  - `409 committee_archived` — archived committees cannot be edited
  - `409 committee_schedule_locked` — one or more payments exist and payload attempts to change `startDate`, `frequency`, `participants`, `dueDay`, or `roundAmount`; `error.details` lists `[{ field, message }]` for each conflicting field
  - `422 validation_error` — e.g. invalid `dueDay` for `frequency` or `payoutTurn > participants` (`error.details` identifies the field)

### `DELETE /api/v1/host/committees/:committeeId`

Soft-archive a committee (sets `status = "archived"`, `archivedAt`, `archivedBy`; idempotent if already archived). Rejects non-empty bodies (`validate.strict`).

- **Response `200`:** `{ success: true, message: "Committee archived", data: { committee, alreadyArchived?: true } }`
- **Errors:** `404 committee_not_found`

### `POST /api/v1/host/committees/:committeeId/rounds/:roundId/payments`

Record a partial or full payment for a round. Round status becomes `"partial"` until `amountPaid == amountDue`, then `"paid"`. Auto-transitions committee `active -> completed` if all rounds are `"paid"` and `payoutReceivedDate` is set.

- **Body (strict):** `amount` (required, positive money), `paidDate` (optional nullable `YYYY-MM-DD`, defaults to today in committee/owner timezone; **cannot be in the future** relative to today in the committee/owner timezone), `note` (optional nullable string, max `1000`).
- **Response `201`:** `{ success: true, message: "Committee payment recorded", data: { payment, round, committee } }`
- **Errors:**
  - `404 committee_not_found`, `404 committee_round_not_found`
  - `409 committee_archived`
  - `422 validation_error` (`error.details: [{ field: "paidDate", message }]`) when `paidDate` is invalid or in the future in committee timezone
  - `422 overpayment_not_allowed` (`error.details: [{ field: "amount", message }]`) when `existingPaid + amount > round.amountDue`

### `PATCH /api/v1/host/committees/:committeeId/payments/:paymentId`

Edit an existing payment's `amount`, `paidDate`, and/or `note`. Recomputes round and committee totals/status. `paidDate` cannot be in the future in the committee/owner timezone.

- **Body (strict, optional):** `amount`, `paidDate`, `note`
- **Response `200`:** `{ success: true, message: "Committee payment updated", data: { payment, round, committee } }`
- **Errors:** `404 committee_not_found`, `404 committee_payment_not_found`, `409 committee_archived`, `422 validation_error` (e.g. future `paidDate`), `422 overpayment_not_allowed` (`field: "amount"`)

### `DELETE /api/v1/host/committees/:committeeId/payments/:paymentId`

Remove a recorded payment and recompute round/committee status (`paid -> partial/pending`, `completed -> active` if needed).

- **Response `200`:** `{ success: true, message: "Committee payment removed", data: { round, committee } }`
- **Errors:** `404 committee_not_found`, `404 committee_payment_not_found`, `409 committee_archived`

### `POST /api/v1/host/committees/:committeeId/payout`

Record or edit payout received for the committee. **A payout can be edited at any time (including when `status` is `"completed"`) by calling `POST /api/v1/host/committees/:committeeId/payout` again** with the updated `amount`, `receivedDate`, and/or `note` (audited with before/after snapshots). Received amount can differ from `expectedPayoutAmount`. Transitions committee `active -> completed` if all rounds are already `"paid"`. Refused only when `archived`.

- **Body (strict):** `amount` (required, positive money), `receivedDate` (optional nullable `YYYY-MM-DD`, defaults to today in committee/owner timezone; **cannot be in the future** relative to today in the committee/owner timezone), `note` (optional nullable string, max `1000`; omitted keeps existing `payoutNote`, `null` clears it).
- **Response `200`:** `{ success: true, message: "Committee payout recorded", data: { committee } }`
- **Errors:** `404 committee_not_found`, `409 committee_archived`, `422 validation_error` (e.g. future `receivedDate`)

### Reminder notifications & cron (`committee-reminders`)

- Scheduled job `'committee-reminders'` (`COMMITTEE_REMINDERS_CRON`, default `'15 * * * *'`), using distributed lock `cron:committee-reminders`.
- For each `active` committee, computes `todayStr` in `committee.timezone` and checks unpaid (`pending` or `partial`) rounds:
  - Day before `dueDate` (`dueDate == addDays(todayStr, 1)`): notification type `committee_due_soon` (`priority: "normal"`).
  - On `dueDate` (`dueDate == todayStr`): notification type `committee_due_today` (`priority: "high"`).
- Dispatched exclusively to `tenant.ownerUserId` with `role: "host"` via `notificationsService.createNotification` (3 channels: in-app DB row, socket event, FCM push). Staff/members/admins never receive these notifications.
- Payload includes `deepLink: "/host/committees/" + committee.id` and `metadataJson: { event: "committee_updated", organizationId, committeeId, roundId, roundNumber, dueDate, amountDue, amountRemaining, currency }`.
- Idempotent across restarts: atomically claims `due_soon_notified_at` / `due_today_notified_at` in `committee_rounds` before dispatching (releasing the claim only if delivery throws).

## 21. Amendment A12 — membership ledger (NEW-420, 2026-12-03)

- **Membership rule:** within one branch, a user is a member iff `member_subscriptions.activatedAt` is non-null. It is set once on first activation and is never cleared; expiry, cancellation, and pending renewals do not remove membership. All member lists, counts, reports, search, attendance, exports, and notifications must use this server rule.
- **Subscriptions:** `GET /subscriptions` keeps its existing default view. `view=new_member_requests` returns rows with `newMemberRequest: true`; `view=regular` excludes them. The response `meta.pendingNewMemberRequests` is the pending badge count. `newMemberRequest` is set only on a direct member-created request before first activation and becomes false on activation. Staff-created rows are never flagged.
- **Ledger:** only collected or verified payments are entries. Entry `status` is `COLLECTED_AWAITING_VERIFICATION` or `VERIFIED`; fields include `collectedBy`, `verifiedBy`, `amount`, `method`, `collectedAt`, `verifiedAt`, `source`, `provider`, `providerReference`, and `providerStatus`. `totals.awaitingVerification` and `totals.verifiedBucket` are `{ count, amount }`; `totals.total` is their sum. Backward-compatible mapping: `expected = total`, `collected = total`, `verified = verifiedBucket.amount`, `pending = awaitingVerification.amount`, and `variance = awaitingVerification.amount`.
- **Collection:** the existing payment action with `action=collect` is the record-collection action and uses `payments.record`; verification continues to use `payments.verify`. A staff `POST /payments` records cash as collected immediately: without `payments.verify` it is `STAFF_COLLECTED` and awaits verification; with it, it is `COMPLETED`.
- **Close Day:** `409 unverified_payments_block_close` includes `{ count, totalAmount, paymentIds }` when collected-but-unverified payments remain for that day. Provider-verified payments do not block close.
- **Rejected collection:** rejecting a pending or collected payment requires a reason (`422 payment_rejection_reason_required`) and cancels its still-issued invoice; the payment remains in history and is excluded from ledger totals.
- **Provider structure:** tenant table `payment_provider_events` deduplicates `(provider, providerEventId)`. `(provider, providerReference)` is unique on payments. Internal `recordProviderConfirmation` has no webhook or SDK; only `succeeded` creates/updates a `source=PROVIDER`, `VERIFIED` entry. Replays are no-ops; pending/failed/cancelled are not ledger entries.
- **Joining fee:** the existing fee code uses “any non-pending subscription” as its prior-membership test. NEW-420 membership eligibility is stricter and based on first activation. This is a known difference retained pending an owner decision; fee behavior was not silently changed.

## 21.1 Amendment A12.1 — ledger follow-ups (NEW-423, 2026-12-04)

Hotfix compatibility rules: an uncollected member payment request reuses the
single open `PENDING` payment for that subscription; a collected open payment
returns `409 pending_payment_exists` with `paymentId`. Staff cash collection
activates membership access immediately, while the payment remains
`paymentStatus: STAFF_COLLECTED` (legacy `status: PENDING`) until a caller with
`payments.verify` verifies it. Direct `POST /host/branches/:branchId/members`
requires `members.create.direct`; request-tier callers use action requests.

- Ledger entries always include `memberName`; `email` and `phone` are included only when the caller has `members.pii.view`. All-branch totals use the same `{ count, amount }` buckets as branch totals. The legacy numeric `totals.total` remains unchanged; additive buckets are `totals.awaitingVerification`, `totals.verifiedBucket`, and `totals.totalBucket`.
- Collection records the supplied real method, preserves the requested method in the audit trail, stamps `collectedAt` and the current branch-local business date, and refuses a closed ledger day. It never backdates a collection.
- An uncollected payment linked to a cancelled, rejected, or failed subscription is not verifiable; a collected payment remains verifiable or rejectable so close-day reconciliation cannot be blocked. Cancelling a subscription never blocks and never rewrites collected or verified money. Cancelling an uncollected request voids its payment and invoice. Payment and subscription responses expose `canRecordCollection`, `canVerify`, and `canReject`.
- `GET /ledger/entries?branchId&from&to&page&limit` returns paged collected/verified entries in the existing entry shape and excludes uncollected payments. Close-day approval checks unverified payments both when requested and when approved.
- Instant completed payments attribute `verifiedBy`/`verifiedAt` to the creator when permitted. The exact raw payment status is additive `paymentStatus`; legacy `status` maps `CANCELLED` to `FAILED` for old clients. Migration 035 adds the cancelled status and verifier backfill columns/data without changing ledger totals; the backfill is additive and idempotent.
- Member lookup includes pending first requests from people who have not activated membership. Member responses expose derived `membershipStatus` beside account status. `VARIANCE_ADJUSTMENT` remains the enum while its display text is “Awaiting verification adjustment”.
- Capability flags are caller-scoped: `canRecordCollection` requires `payments.record` and is true only for an uncollected `PENDING` payment on a non-cancelled/rejected/failed subscription; `canVerify` and `canReject` require `payments.verify` and are true only after collection and before a terminal payment state. Collected money remains actionable even when its subscription is cancelled/rejected/failed. Payment fields are nested under `latestPayment`/`payment`; they never overwrite the subscription's own `status`.
- `POST /payments` reuses exactly one open, uncollected `PENDING` membership payment, collecting it without creating a second row; an already collected-but-unverified row, or an already verified membership payment, returns `409` with code `pending_payment_exists` and `{ paymentId }`.
- `GET /subscriptions/staff`, `GET /subscriptions/staff/:id`, payment reads, and ledger reads preserve the 044f6fc field names/types. Email and phone are omitted unless the caller has `members.pii.view`; ledger entry flags use the same caller permissions as the action routes.
- Payment read serializers keep `status` in the 044f6fc enum (`STAFF_COLLECTED` is exposed as legacy `PENDING`, and `CANCELLED` as legacy `FAILED`) and expose the exact lifecycle value in additive `paymentStatus`.
- A membership cannot receive a second open payment: `PENDING`, `STAFF_COLLECTED`, and an already active `COMPLETED` payment are guarded under a membership row lock, including requests that omit `referenceEntityId`; the response is `409 pending_payment_exists` with the existing `paymentId`.
- `verify` and `reject` payment actions require `payments.verify`; verification of a legacy uncollected payment remains allowed and stamps `collectedBy`/`collectedAt` with the verifier. A payment with `collectedAt` is included in the ledger while non-terminal, regardless of its legacy status string.
- Responses are JSON-serialised before privacy filtering; without `members.pii.view`, only contact keys named `email`, `phone`, `mobile`, or `createdByEmail` (case-insensitive) are removed recursively. Dates remain ISO strings and Sequelize internals are never exposed.
- When exactly one open, uncollected `PENDING` membership payment exists, `POST /payments` collects that row and creates no second row; an already collected-but-unverified row returns `409 pending_payment_exists`. Legacy bodies may omit `paymentFor`, `referenceEntityId`, and `branchId` only when one unique open membership supplies the target; otherwise the API returns `422 membership_required` or `membership_ambiguous`.
- Add Member and staff plan assignment requests carrying collected money use the same `STAFF_COLLECTED`/`COMPLETED` semantics as `POST /payments`; no-money requests remain uncollected. The tenant pool default is `TENANT_POOL_MAX_CONNECTIONS=3`; invoice sequencing and payment creation use one transaction connection.
- Approval payloads are not collection evidence: `paymentCollected: true` (or the equivalent nested collected marker) is required to create collected money; a legacy payload that omits the marker remains uncollected `PENDING`, even when `paymentMethod` is `CASH`. Approval never substitutes the approver as collector.
- A collected renewal activates and applies exactly one new period at collection; verification only changes the payment state. A verified payment in the current period, including after freeze/unfreeze, blocks another charge with `409 pending_payment_exists` and its `paymentId`.
- Subscription reads add `paymentRejected: true` and expose `requestStatus: REJECTED` when the latest membership payment is rejected; the legacy subscription `status` remains unchanged and access is retained. Rejection notifications go to the owner and branch/org managers.

### 21.2 Amendment A12.2 — renewal collection and legacy payment targeting (NEW-423, 2026-12-07)

Host-approved `POST /actions/subscriptions.create` applies the renewed period immediately;
the later payment attaches to that period and does not change its dates. A member's own
renewal remains pending until payment verification. Collection of a member-created renewal
marker applies exactly one period, and a second payment for the same period returns
`409 pending_payment_exists` with the existing `paymentId`.

- A completed payment blocks a new charge only while it belongs to the subscription's current period. An ended/expired period never blocks a new collection; collection starts one new period from the current branch-local day.
- Every collection route (`POST /payments`, payment `action=collect`, and `/payments/collection-action`) applies a pending renewal exactly once and clears its renewal marker. Verification changes only the payment state.
- Reusing an open payment stamps its first real collection with the current branch-local business date, even when the provisional row has an old date. Closed historical days are never used for new collection.
- `GET /host/branches/:branchId/members/lookup` returns eligible branch subscriptions with `id`, `status`, `plan`, `startDate`, and `endDate`. A membership payment may omit `referenceEntityId` only when one unique branch subscription resolves it; ambiguous choices return `422 membership_ambiguous` with IDs.
- `POST /payments/:id/verify` returns `403 permission_denied` when the caller lacks `payments.verify`.

### 21.3 Amendment A12.3 — rejected pre-approval payment records (NEW-423, 2026-12-07)

- Rejecting or cancelling an approval request with membership payment intent creates one immutable terminal payment linked by `referenceEntityId` to the approval request. It retains amount, method, branch business date, collector/timestamp when `paymentCollected: true`, and rejection reason; legacy payloads without that marker remain uncollected.
- The record is audited as `payments.request_rejected`, notified to the owner and rejecting actor, excluded from verified revenue and Close Day blocking, and remains visible in audit history. A request rejected before approval creates no member or subscription.
- Only money-bearing request types with a positive amount create this record; plan-change and cancellation requests do not. Request records add `isRequestRecord`, `requestId`, `requestedFor { fullName }`, and `requestedBy` without changing legacy fields or exposing contact data.
- Host Renew creates a pending renewal payment. Expired or ended memberships start exactly one new period from the current branch day when collected; verification does not extend dates again.

## 9. Change log

### NEW-426 — gym-managed member gender

Tenant member records (`member_subscriptions`) now have nullable `gymGender` with
values `MALE`, `FEMALE`, or `null`. This is separate from personal profile
`gender`; no endpoint reads or writes one from the other. Existing members remain
`null` after tenant migration 036.

`POST /organizations/me/members/enroll` and
`POST /host/branches/:branchId/members` accept optional `gymGender`. Approval
requests may be given it by the approver on `POST /approvals/:id/approve`, on
`POST /payments/:id/action` for `collect`, `recordCollection`,
`collectAndVerify`, or first-approval `verify`, and on
`POST /subscriptions/staff/:id/activate`. The request field is `gymGender` on
each route; it is optional and accepts `MALE`, `FEMALE`, or `null`. Member
profile requests do not carry it. Rejected and cancelled requests never store it.
These approval/activation routes require `members.gender.manage` when the field
is present, and validate it before any payment or member mutation.
`PATCH /host/branches/:branchId/members/:memberUserId/gender` sets, changes, or
clears it with `null` and audits old/new values and actor.

Member list/detail responses include `gymGender` only with
`members.gender.view`; without it the key is absent. Every list row and member
detail carries boolean `canViewGender` and `canEditGender`, resolved against
that row's branch. List responses also carry caller-level
`callerCapabilities: { canViewGender, canEditGender }` for the requested branch
scope. Creation responses and pending new-member-request review responses use
the same `callerCapabilities` or `allowedActions` flag names. Approval inbox
rows for `members.create` also carry `canViewGender` and `canEditGender`,
resolved against the request branch. Staff subscription list/detail serializers,
approval rows, account statements and exports omit `gymGender` when view is
not granted (and member self-statements never expose the gym-managed field).
Lists accept
`gymGender=male|female|unset` only when the caller has view permission.
`/organizations/me/members/summary` and
`/host/branches/:branchId/members/summary` expose `byGender` only with that
permission: `{ male, female, notSet, total }`. “Registered” uses the existing
member-count definition: distinct users with `activatedAt IS NOT NULL` in the
caller's allowed branch scope; `total` equals the three buckets.

Defaults are view for Owner, Org Admin, Manager, Branch Admin and Front Desk;
manage for Owner, Org Admin, Manager and Branch Admin. Denied writes are
`403 permission_denied`; invalid values are `422` with the shared top-level
`validation_error` code and `error.details[].code = invalid_gender`. This keeps
gender validation compatible with every other validator; clients must inspect
the detail code rather than expect a route-specific top-level code.

### Amendment A13 — NEW-425 action parity

Staff subscription detail responses add caller-scoped `allowedActions` for
collection, combined collection/verification, verification, rejection,
activation without payment, cancellation, joining-fee waiver, and start-date
selection. `setStartDate` includes branch-local `minStartDate` and
`maxStartDate`. `POST /subscriptions/staff/:id/collection-preview` returns
the server-priced plan, joining, security, waived and total amounts plus the
period and currency. The confirmed total is recalculated server-side. The
server records that recalculated total even when a client submits a stale or
inflated amount; the client amount is never used to increase the invoice.

`POST /payments/:id/action` with `action: "collectAndVerify"` retains its
existing response shape after deferred activation: HTTP 200 with `data.payment`
only. The payment is `COMPLETED` and carries the immutable
`periodStartDate`/`periodEndDate`; the subscription is not added to the
response. The related subscription is activated and its dates are committed
before the response is sent, so existing app and CMS clients continue to read
the same response keys.

The existing permissions `payments.waive_joining_fee` and
`subscriptions.set_start_date` gate every applicable route. A custom start
date may be today or up to 30 days in the past, cannot overlap a previous
period, and requires a ten-character reason. Payment business dates remain
today; immutable payment period columns carry the membership period.

| Date | Change | By |
|---|---|---|
| 2026-11-22 | Frozen (R-120). | Claude Code (Opus 5.5), session 166 |
| 2026-11-22 | Amendment A1 (§10, owner G1-G11, G15, G16): admin list and review queue, organization detail, business wrapper, admin business documents, business quota, `businessDeleted`, `organizationName` / `businessName` for `tenantName` / `gymTitle`, capacity audit keys, refund-policy list, payout scope values, deep links, area-request groups, error codes. | Claude Code (Opus 5.5), session 166 |
| 2026-11-22 | Amendment A2 (§11, owner): notification types `organization_*`, `FirstBranch` schema and nested Add Business body, business `kycDocuments` item (no storage keys; admin documents use it), `applyToAllBranches` on the refund-policy PUT, branch detail aligned with §3; new code `first_branch_already_built`. | Claude Code (Opus 5.5), session 166 |
| 2026-11-23 | Amendment A3 (§12, owner): `organization_reactivated`; list keys `branches` / `businesses`; my-subscriptions rows with `branchId` + `businessId`; error-table rows listed; HostStatus key `area`; inbox `business { id, name }` + `branchName`; staff roles scoped ORG / BRANCH (`/me/staff-status`, staff invite) with the report of other responses; Add Business nested `firstBranch`. | Claude Code (Sonnet 5.5), session 166 |
| 2026-11-23 | Amendment A3 addendum (§12 J10-J12, owner): one `FirstBranch` schema for first-business, Add Business and first-branch edit; business KYC list is `{ documents: [...] }`; first-time host drafts are phone-only (no partial-save contract). | Claude Code (Sonnet 5.5), session 167 |
| 2026-11-24 | Amendment A3 addendum 2 (§12 J13, owner): first-business body is `organizationName`, `firstBusinessName`, `firstBusinessDescription`, `firstBranch` only; `POST /host/staging-images` (stateless upload for first-time hosts); §3 MemberSubscriptionSummary lists `branchId`. | Claude Code (Sonnet 5.5), session 167 |
| 2026-11-26 | M3e fixes: `GET /admin/review-queue` honours `kind` and returns `{ items, page, total }`; `GET /admin/organizations/:organizationId` lists businesses under `organization.businesses` (F7 note corrected); `GET /discovery/businesses/:id` includes `businessVerified`; `POST /organizations/:organizationId/first-business` accepts `genderType`, `logoUrl`, `coverImageUrl`; `organization_approved` links to `/host/businesses/<businessId>/documents` when first business awaits proof of premises and `business_approved` links to `/host/businesses/<businessId>`. | Antigravity |
| 2026-11-26 | S4: `GET /host/businesses` (and `GET /host/businesses/:businessId`) includes `branchCount` (§3 Business). | Antigravity |
| 2026-11-26 | `DELETE /admin/businesses/:businessId/verify` also rejects `BUSINESS_REGISTRATION` document(s) with `rejectionReason: "Verification revoked"` (§4, §10 G4). | Antigravity |
| 2026-11-27 | Reconciled §3 Business keys with server: `canReceiveBranches` sent on every host/admin Business response and §10 G2 `organization.businesses[]`; `branchCount` scoped to `GET /host/businesses` and `GET /host/businesses/:businessId`; `pendingArea` scoped to host list/detail and `GET /admin/businesses/:businessId`; removed unused `travellerVisible`. | Antigravity |
| 2026-11-28 | Ported J14–J17 from `docs/naming-and-contract` where `main` lacked them: first-business body (`kycDocumentsJson` removed), exact `WeeklyHours` v1 schema/read shape (H2/J15), `GET /admin/organizations` pagination shape & removed `onboarding-images` routes (rows 48–49), and `clientMessageId` camelCase-only rule (rows 289, 360); J18 omitted as `businessVerified` is live on `main`. | Antigravity |
| 2026-11-30 | Amendment A4 (§13, owner): K1 upload limits and error codes (5 files a request, one photo a request, `file_too_large` / `too_many_files` / `unsupported_file_type` / `unexpected_file_field` / `invalid_image`); K2 3 to 5 photos on submit (`errors[].code` `photos_too_few` / `photos_too_many`), cover listed once; K3 host notifications `business_rejected` (was `listing_rejected`), `business_document_approved` / `business_document_rejected`, `organization_*` names (were `tenant_*`); K4 admin realtime `review_queue_updated`; K5 Become a Host draft on the server (`PATCH .../first-business`, `GET /organizations/me/onboarding`), replacing J12 (R-122). | Claude Code (Opus 5.5), session 174 |
| 2026-11-30 | A4 K6: the full list of notification types and socket events a host receives (payload fields per channel), the admin event, and the `business_updated` event-vs-type note. | Claude Code (Opus 5.5), session 174 |
| 2026-11-30 | A4 K7: approval-photo removal is idempotent (200 `alreadyRemoved` for a photo already removed; 404 only for one never on the application). | Claude Code (Opus 5.5), session 174 |
| 2026-11-30 | A4 K6: `approval_request` and `approval_<outcome>` carry their metadata (NEW-324). | Claude Code (Opus 5.5), session 174 |
| 2026-12-02 | A5 L1 (§14, owner): host notification `subscription_cancelled_by_member` (event `subscription_updated`) when a member cancels their own subscription. | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A5 L2 (§14, owner): `refundPolicy { refundsAllowed, refundWindowDays }` on `GET /discovery/branches/:branchId` and on the branches of `GET /discovery/businesses/:businessId`. | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A5 L3 (§14, owner): new route `GET /subscriptions/:id/cancel-preview`. | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A5 L4 (§14, owner): the notification list, unread count and mark-read routes include `role: "host"` rows for active staff (NEW-339). | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A5 L4 (§14, owner): active staff also read `role: "staff"` rows (NEW-345). | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A5 L5 (§14, owner): `refund_approved` / `refund_rejected` carry `refundRequestId` and `subscriptionId` (NEW-344). | Claude Code (Sonnet 5.5), session 176 |
| 2026-12-02 | A6 M1 (§15): host notifications `business_verified` / `business_unverified` (event `business_updated`) (NEW-350). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A6 M2 (§15): `team_invite` and the payout `SECURITY_ALERT` carry their metadata (NEW-351, NEW-352). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A6 M3 (§15, R-124): `error.details` of a request-validation 422 is `[{ field, message, code? }]` (was `{ errors }`) (NEW-353). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A8 (§16): `isVerified` on `GET /organizations/me/members` (NEW-404). | Claude Code (Sonnet 5.5), Agent C |
| 2026-12-02 | A7 (§17): every `packages[]` plan field reaches the plan built (NEW-370). | Claude Code (Sonnet 5.5), Agent B |
| 2026-12-02 | A9 N1 (§18): one-time joining fee on manual enrollment; permissioned waiver, reduced payment/invoice/revenue and audit (NEW-355, R-125). | Codex (GPT-5), Agent A |
| 2026-12-02 | A9 N2 (§18): permissioned branch-local traveller start date on payment approval (NEW-356, R-126). | Codex (GPT-5), Agent A |
| 2026-12-02 | A9 N3 (§18): branch-scoped, sanitized and audited staff member-photo replacement plus photo response surfaces (NEW-357). | Codex (GPT-5), Agent A |
| 2026-12-02 | A9 N4 (§18): confirmed recurring expense fields on host CRUD and shared command; no instalment counter (NEW-358, NOT REPRODUCED). | Codex (GPT-5), Agent A |
| 2026-12-02 | A9 N5 (§18): payout security and immediate team-access notifications use the host in-app audience (NEW-354). | Codex (GPT-5), Agent A |
| 2026-12-02 | A9 N6 (§18): SELECT-only cross-tenant plan anomaly report, identifiers/counts/plan IDs only (NEW-359). | Codex (GPT-5), Agent A |
| 2026-12-02 | A10 P2 (§19): the four member-add / preview routes of A9 N1 log unknown fields until R-61, as before (NEW-361). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A10 P3-P6 (§19): member photo and start date routes confirmed; attendance rows add `branch` (host list also `checkInAt` / `checkOutAt`); payment amount unchanged (NEW-362 to NEW-364). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A10 P1 (§19): a joining-fee waiver in a staff request needs the requester's permission (NEW-360). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-02 | A10 P6-P10 (§19), replacing the earlier P6: amount rule on pending memberships, payment flows, one-branch rule, activate permission, attendance contact details (NEW-364 to NEW-368, R-127 to R-130). | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-03 | A11 (§20): My Committee personal tracker (`committees`, `committee_rounds`, `committee_payments`, `/api/v1/host/committees*`, `committee.manage`, `committee-reminders` cron, table/report separation — NEW-410, NEW-411, R-142). | Gemini, Agent A |
| 2026-12-03 | A11 Round 3b (§20, NEW-412, R-143): min `2` participants, non-future `paidDate`/`receivedDate` in owner timezone, payout editable by re-calling `POST .../payout`, explicit weekly `dueDay` (`1=Mon..7=Sun`) and monthly (`1..31` month-end clamp). | Gemini, Agent A |
| 2026-12-03 | NEW-414: no contract change. One-time data correction `scripts/correct-wrong-joining-fee.js` (runbook `docs/runbooks/joining-fee-correction.md`): two payments and invoices drop from 4,000 to 2,500; `payment.notes` gains "Joining fee corrected". No client change. | Claude Code (Sonnet 5.5), Agent A |
| 2026-12-03 | NEW-415: no contract change. The NEW-414 script takes a required `--organization-code`. | Claude Code (Sonnet 5.5), Agent A |
