# Admin API: operator endpoints (installations)

All `/admin/v1` routes need an operator session (`Authorization: Bearer <token>`).
Errors are JSON `{ "code": "...", "message": "..." }` (message in Serbian).

## POST /admin/v1/installations/:id/revoke

Revokes an installation (from `pending` or `active`). Needs the
`installation.revoke` permission (owner, support) and a fresh TOTP code in the
`X-TOTP` header.

Body: `{ "reason": "<1-500 characters>" }`. Unknown fields are rejected.

Response `200`:

```json
{ "id": "<installation uuid>", "status": "revoked" }
```

Effects, all in one transaction: the installation becomes `revoked`; its unused
activation codes expire immediately; an `installation.revoke` audit event
(before/after status and reason) is written; an `installation.revoked` outbox
event is queued. From then on a validly signed request from the installation
gets `403 installation_revoked`.

| Status | `code`                   | Meaning                                              |
| ------ | ------------------------ | ---------------------------------------------------- |
| 401    | `totp_required`          | Missing, wrong or already used `X-TOTP`.             |
| 403    | `forbidden`              | The operator's roles lack `installation.revoke`.     |
| 404    | `installation_not_found` | Malformed or unknown id.                             |
| 409    | `already_revoked`        | The installation was already revoked.                |
| 409    | `installation_busy`      | Rare lock conflict with a parallel change; retry.    |
| 422    | `validation_error` / `unknown_field` | Missing, empty or over-long `reason`, or an extra field. |

## Hosted-service endpoints (service token, not an operator session)

Authenticated by a `hosted_service` token (`Authorization: Bearer pk_...`).
The product is always the token's own.

A `hosted_service` token is scoped to one product, not to one client. Whoever holds it can read the name, PIB,
e-mail and address of every client that has a subscription to that product, list their ids in the change feed, and
request an installation (with its one-time activation code) for any of them, up to the plan's installation limit.
Another product's data stays closed: the guard refuses a `:productKey` that is not the token's. The token belongs on the
child's server only, never in a browser, an installer or a log. If it leaks: revoke it at once with
`DELETE /admin/v1/products/:productId/service-tokens/:tokenId`, issue a new one and give it to the child's server, then look in
the audit trail for `installation.create` events with `requestedBy: "servisni token <ime>"` that nobody asked for and revoke
those installations (`POST /admin/v1/installations/:id/revoke`).

- `GET /v1/products/:productKey/changes?since=<seq>&limit=<1-500>`: change feed,
  `{ changes: [{ seq, kind, clientId, subscriptionId }], nextSince }`. `seq` is
  increasing in commit order but not dense; resume from `nextSince`.
  `since` must be a non-negative integer (else `400 validation_error`).
- `POST /v1/licenses/check { clientId, installationId?, nonce? }`: every answer below also
  carries `signed`, an envelope signed with the `GET /v1/keys` signing keys; a verifying hub
  trusts only that. Shape, verification steps and the 503 on a missing key:
  [contracts/signed-license-check.md](contracts/signed-license-check.md). The unsigned fields:
  - `{ status: 'active', subscriptionStatus, modules, limits, currentPeriodEnd, graceUntil }`
    while the subscription is trial/active/past_due and now <= `graceUntil`.
    `graceUntil` is `currentPeriodEnd` plus the product's `graceDays` (ISO 8601 UTC):
    the same end an on-prem licence carries.
  - `{ status: 'expired', modules: [], limits: {}, currentPeriodEnd, graceUntil }` once
    now > `graceUntil`: a hosted product sees expiry exactly like an installation.
  - `{ status: 'suspended' | 'none', modules: [], limits: {} }` otherwise.
  - `{ status: 'error', code }` when the stored rights no longer compute.
- `GET /v1/products/:productKey/clients/:clientId`: the client behind a subscription
  (any status) to the token's product, `{ id, name, legalName, pib, email, address, status }`.
  A client with no subscription to that product, an unknown id and a malformed id
  all answer `404 client_not_found`: a child never learns about another product's client.
- `POST /v1/products/:productKey/installations { clientId, name }`: requests an
  `on_prem` installation on the client's live (trial/active) subscription to the
  token's product. `kind` is not accepted (always `on_prem`). Same rules as the operator
  route (`InstallationsService.create`), answer `201`
  `{ installationId, activationCode, activationCodeExpiresAt }`; the code is shown once
  and works on `POST /v1/installations/activate`. The audit row (`installation.create`)
  has actor type `service`, the token's id, and `requestedBy: "servisni token <ime>"`.
  Errors: `404 client_not_found` (no subscription to the product),
  `409 subscription_not_live` (suspended, past_due or cancelled, or a period that has ended),
  `409 installation_limit`, `422 delivery_kind_not_allowed` (as on the operator route),
  `422 validation_error` / `unknown_field`.
- `GET /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite`: the current
  owner invite of a subscription to the token's product, `{ email, expiresAt, usedAt }`
  (the live invite, else the most recent one). It does **not** carry the code or any hash of
  it: an unsalted hash of a 12-character code could be brute-forced offline, bypassing the
  attempt limit. A subscription of another product, an unknown or malformed id and a
  subscription without an invite all answer `404 invite_not_found`.
- `POST /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite/claim
  { code, email }` (both required): the child sends what the owner typed and the server
  decides. `code` is normalised (upper-case, spaces and dashes removed) and its SHA-256 is
  compared with the stored hash in constant time; `email` is compared case-insensitively.
  Only when both match is the invite claimed, by one conditional UPDATE
  (`used_at IS NULL AND voided_at IS NULL AND expires_at > now()`) on the row locked for the
  claim, so of two parallel claims exactly one wins. Answer `200 { usedAt }`. Audit rows
  (`owner_invite.claim`, `owner_invite.claim_failed`) have actor type `service` and never
  contain the code or its hash. Errors: `404 invite_not_found`; `409 invite_invalid` (wrong
  code OR wrong email, one answer for both; counts as a failed attempt; the 5th failed attempt
  voids the invite); `409 invite_locked` (voided by failed attempts, issue a new one);
  `409 invite_used`; `409 invite_expired` (also a superseded invite); `409 subscription_not_live`
  (the subscription is no longer trial/active, or its period has ended); `422 validation_error` / `unknown_field`.

## Owner invites (operator)

`POST /admin/v1/subscriptions/:subscriptionId/owner-invite { email }`: permission
`subscription.write` and a fresh `X-TOTP`. Issues a one-time invite for the owner of the
child product's account and answers `201 { code, expiresAt }`. The code (12 characters from the
activation-code alphabet, about 59 bits) is shown once; only its SHA-256 is stored and the audit
row (`owner_invite.issue`: subscription, e-mail, expiry, number of superseded invites) never
contains it. Valid 72 hours, computed by the database. A new invite voids every earlier unused
one of the same subscription (`voided_at`); a unique index allows at most one unused, unvoided
invite per subscription. Allowed on `trial` and `active` subscriptions only.
Errors: `401 totp_required`, `403 forbidden`, `404 subscription_not_found`,
`409 subscription_not_live` (also when the period has ended), `422 validation_error` / `unknown_field` (missing, malformed or
over-long e-mail, extra field).

## Products: lease and grace

`POST /admin/v1/products` and `PATCH /admin/v1/products/:id` take `leaseDays`
(1-90, default 30) and `graceDays` (0-60, default 7). Their sum may not exceed
90 days, the licence span the installation SDK accepts: a larger sum is refused
with `422 lease_grace_too_long`. A PATCH is checked against the stored value of
whichever of the two it does not send, and only when it touches one of them.

## Product manifests: versions

`POST /v1/products/:productKey/manifests` (publisher token) requires `version` in the
form `x.y.z` (non-negative integers, no pre-release or build suffix, no leading
zeros); anything else is `422 manifest_invalid`. The version must be strictly greater
(numerically, `1.10.0` > `1.9.0`) than the highest version already published for the
product: the same version again is `409 manifest_version_exists`, an older one is
`409 manifest_version_not_newer`. Nothing is written in either case, so re-running an
old CI job cannot deprecate modules a newer manifest introduced.

Success is `201 { version, moduleCount, limitTypeCount, deprecatedModules,
deprecatedLimitTypes }`. The body has the top-level fields `version`, `modules`,
`limit_types`, `metric_types` and `expiry_modes`; any other field is a problem. More than
500 modules or 200 limit types is `422 manifest_too_large`. A metric type is
`{ key, name, type, unit?, warnAbove?, warnBelow? }`: `type` (`number`, `string` or `boolean`)
is required, and `warnAbove` and `warnBelow` are allowed only for `number`. The heartbeat
keeps only the metrics a product's newest manifest declares (see `installation-api.md`).
`422 manifest_invalid` lists every problem found, not just the first.

## POST /v1/products/:productKey/releases

Product CI publishes a release here, with a `product_publisher` service token
(`Authorization: Bearer pk_...`) of that product, like manifests. The same per-token
throttle applies (60 per minute, plus an address backstop). Audited as `release.publish`
(actor: the token). Body, no other field is accepted (`422 unknown_field`):

```json
{
  "version": "1.5.0",
  "channel": "stable",
  "artifacts": [{ "name": "site-gateway", "ref": "https://example.test/bundle.zip", "digest": "sha256:<64 hex characters>" }],
  "protocolMin": 2,
  "protocolMax": 3,
  "manifest": { "version": "1.5.0", "modules": [], "limit_types": [], "metric_types": [], "expiry_modes": ["hard_lock"] },
  "notes": "Release notes text."
}
```

- `version`: `x.y.z`, same form as for manifests.
- `channel`: `stable` or `beta`.
- `artifacts`: 1 to 20 objects `{ name, ref, digest }` and nothing else. `name` is 1 to 64 characters,
  `ref` 1 to 500, `digest` is `sha256:` followed by 64 lower-case hex characters.
- `protocolMin`, `protocolMax`: integers, 1 to 1000000, `protocolMin` at most `protocolMax`.
- `manifest` (optional): checked like a manifest publish (and stored with the release), but it does
  not change the product catalogue; publish a manifest through its own route for that.
- `notes` (optional): up to 10000 characters, default empty.

Success `201 { id, version, channel, publishedAt }`. Unlike manifests, a release may be older than
one already published; only the same `version` twice is refused.

| Status | `code`                | Meaning                                                              |
| ------ | --------------------- | -------------------------------------------------------------------- |
| 401    | `token_invalid`       | Missing, malformed, unknown or revoked token.                        |
| 403    | `forbidden_role`      | The token is not a `product_publisher` token.                        |
| 403    | `forbidden_product`   | The token belongs to another product than `:productKey`.             |
| 409    | `release_exists`      | This version is already published for the product. Nothing is written. |
| 409    | `product_archived`    | The product is archived.                                             |
| 422    | `validation_error`    | The message lists every problem found in the body or the manifest.   |
| 422    | `unknown_field`       | A top-level field outside the list above.                            |

## Archived products and clients; delivery kinds

An `archived` product takes no new plans, subscriptions, installations or manifests
(`409 product_archived`); an `archived` client takes no new subscriptions
(`409 client_archived`). Everything already there stays readable and editable.
An installation's `kind` must be one of the product's `deliveryKinds`, else
`422 delivery_kind_not_allowed`.

Changing a product's `leaseDays`, `graceDays` or `defaultExpiryMode` queues a
`subscription.changed` outbox event and an `updated` change-feed row for every
non-cancelled subscription of the product, in the same transaction, so their
installations get re-issued licences. The audit trail still has one
`product.update` event.

`DELETE /admin/v1/products/:productId/service-tokens/:tokenId` needs a fresh
`X-TOTP` code, like minting a token (`401 totp_required` otherwise).

## Request bodies and errors

JSON bodies are limited to 1 MB. Too large is `413 payload_too_large`, a body that is
not valid JSON is `400 invalid_json`; both use the usual `{ code, message }` shape and
never echo the body. Database failures are logged by SQLSTATE, message and constraint
only, never with the statement parameters.

## Operator write endpoints

Every route needs an operator session and the permission named. `POST` answers `201` unless
stated; `PATCH` answers `200` with the changed object. A body is checked as a whole, no
field outside the lists below is accepted (`422 unknown_field`), and a `PATCH` must name at
least one field (`422 validation_error`). A `PATCH` that changes nothing writes no audit
event. Routes marked TOTP need a fresh `X-TOTP` code (`401 totp_required`).
Malformed ids in a path answer the `404` of that object. Lists and reads of these objects
are described under "Operator read endpoints" and below each write.

### Session

- `POST /admin/v1/auth/login { email, password, totp }` (no session needed): `200 { token, expiresAt, absoluteExpiresAt }`.
  One answer, `401 invalid_credentials`, for a wrong email, password or code. `429 rate_limited` after repeated attempts.
- `POST /admin/v1/auth/logout`: `204`, ends the session.
- `GET /admin/v1/auth/me`: `{ id, email, name, roles, permissions }` (both lists sorted).

### Clients (`client.write`; reads `client.read`)

- `POST /admin/v1/clients`: `name` (1 to 200, required), and optional `legalName` (300), `pib` (exactly 9 digits,
  else `422 invalid_pib`), `registrationNumber` (50), `address` (500), `contactEmail` (254, must look like an email),
  `sefId` (100), `notes` (5000), `status` (`active` default, or `archived`). Response: the client
  `{ id, createdAt, name, legalName, pib, registrationNumber, address, contactEmail, sefId, status, notes }`.
- `PATCH /admin/v1/clients/:id`: any of the same fields. `404 client_not_found`. An empty string or `null` clears an optional field.
- `GET /admin/v1/clients/:id`: the same object (an archived client stays readable), `404 client_not_found`.

### Products (`product.write`; reads `product.read`)

- `POST /admin/v1/products`: `key` (lower-case letter first, then lower-case letters, digits and `_`, 2 to 32 characters,
  else `422 invalid_product_key`), `name` (1 to 200), and optional `status`, `defaultExpiryMode` (`hard_lock` default or
  `safe_mode`), `deliveryKinds` (non-empty list of `on_prem` and `hosted`, default both), `leaseDays`, `graceDays`
  (see "Products: lease and grace"). Response `{ id, createdAt, key, name, status, defaultExpiryMode, deliveryKinds, leaseDays, graceDays }`.
  `409 product_key_taken`.
- `PATCH /admin/v1/products/:id`: any of the fields except `key` (`422 product_key_immutable`). `404 product_not_found`.
  Changing lease, grace or expiry mode re-issues licences (see "Archived products and clients").
- `GET /admin/v1/products` (`status`, `limit`, `cursor`) and `GET /admin/v1/products/:id`: the same object, `404 product_not_found`.

### Plans (`plan.write`; reads `plan.read`)

- `POST /admin/v1/products/:productId/plans`: `name` (1 to 200), `priceMinor` (integer of minor units, 0 or more, else
  `422 invalid_price`), `currency` (`RSD` only; `EUR` answers `422`, and PATCH may keep an old plan's EUR but not move a plan to it), `period` (`month` or `year`) required; `modules` (list of module keys,
  default empty), `limits` (object of key to integer 0 or more, or `null` for unlimited; `422 invalid_limit`),
  `trialDays` (0 to 365, default 0), `active` (default `true`) optional. The plan must be a valid grant on its own:
  `422` with `unknown_module`, `core_module_removed`, `module_dependency`, `invalid_limit` or `unknown_limit`.
  Errors: `404 product_not_found`, `409 product_archived`. Response
  `{ id, createdAt, productId, name, modules, limits, priceMinor, currency, period, trialDays, active }`.
- `PATCH /admin/v1/products/:productId/plans/:id`: any of the fields. `404 plan_not_found`. A change of modules or limits
  announces `updated` to every non-cancelled subscription on the plan, and a module change that would break one of them is
  refused with the entitlement code and the subscription id in the message.
- `GET /admin/v1/products/:productId/plans` (`limit`, `cursor`) and `GET /admin/v1/products/:productId/plans/:id`.

### Subscriptions (`subscription.write`; reads `subscription.read`)

- `POST /admin/v1/clients/:clientId/subscriptions`: `planId`, `status` (`trial`, `active`, `past_due`, `suspended`; not
  `cancelled`), `currentPeriodStart`, `currentPeriodEnd` (ISO 8601 with a time zone, end after start, else
  `422 invalid_period`) required; `extraModules`, `removedModules` (module-key lists), `limitOverrides` (as plan `limits`) optional.
  Response: the subscription, as in `GET /admin/v1/subscriptions/:id` without `effective`. A client has one live (not cancelled)
  subscription per product: `409 subscription_exists`.
- `PATCH /admin/v1/clients/:clientId/subscriptions/:id`: any of `planId`, `extraModules`, `removedModules`, `limitOverrides`,
  `status`, `currentPeriodStart`, `currentPeriodEnd`, plus an optional `reason`. Setting `status` to `cancelled` is final: a cancelled subscription is
  `409 subscription_cancelled` for every later change, and the audit action is `subscription.cancel`.
  `reason` is trimmed text of at most 500 characters without control characters (also no line break, no U+0000) and without lone UTF-16 surrogates; anything else is
  `422 invalid_reason`. It is required when a PATCH moves the status to `suspended` or `cancelled` from another status
  (`422 reason_required`; absent, `null` and blank all count as missing) and optional for every other change, reactivation
  included. A PATCH that changes nothing, such as suspending an already suspended subscription, needs none and writes nothing.
  The reason is stored only in the audit event (`after.reason`, returned by `GET /admin/v1/audit`; the audit page shows it as
  text). It is not a subscription field and is never put in the outbox payload, the change feed, the signed licence or a log
  line, because it can contain personal data. `POST` does not accept it (`422 unknown_field`).
  A `suspended` or `past_due` subscription whose period has not ended cannot have `currentPeriodEnd` moved later:
  `409 extend_requires_active`. Reactivate it first (status only), then extend. A lapsed one is extended in one request.
  An optional `expectedPeriodEnd` (ISO 8601) is a precondition, not a stored field: when it differs from the stored
  `currentPeriodEnd` the request is `409 period_changed` and nothing is written. The web "Produži za period" button sends
  `currentPeriodEnd` (one plan period after the saved end) together with the end and the plan it saw, so a stale second click cannot extend twice.
  An optional `expectedPlanId` (uuid) is checked the same way, under the same row lock: when the stored `planId` differs the request is
  `409 period_changed` and nothing is written, so a stale tab cannot add 12 months after the plan was changed to monthly.
  A malformed `expectedPlanId` is `422`. Neither expected field is stored or audited, and neither changes anything alone.
  The expectations apply to every PATCH that carries them, not only to the extension button: the web form's ordinary "Sačuvaj" sends
  the end and plan it loaded, so an old tab cannot put an older end or plan back (it gets `409 period_changed`, nothing written).
  They are required when the PATCH really moves the value: a request that changes `currentPeriodEnd` without `expectedPeriodEnd`, or
  `planId` without `expectedPlanId`, is `422 precondition_required` and nothing is written. Re-sending the stored value, and any
  change of modules or limits alone, needs no expectation. Scripts that move an end or a plan must send what they read first.
  The same holds for the status: an optional `expectedStatus` (one of the status values) is compared with the stored `status` under the same
  row lock, and a mismatch is `409 status_changed` with nothing written (a stale form cannot silently undo someone else's suspension).
  A PATCH that changes `status` without `expectedStatus` is `422 precondition_required`; re-sending the stored status needs none.
  The web form freezes all three expectations (end, plan, status) when it is opened, not when the page is refetched.
  A status change to `suspended` or `cancelled` therefore sends both `reason` and `expectedStatus`; a missing `expectedStatus` is
  answered (`422 precondition_required`) before a missing `reason` (`422 reason_required`).
  Known limitation: periods are added with end-of-month clamping, in "Produži" as well as "Produži za period", and the clamped day is not
  remembered. A subscription ending 31.01. becomes 28.02. after one monthly extension and 28.03. after the next, not 31.03.; the days are lost.
  Set the date by hand in "Kraj perioda" when the exact day matters.
  The rights are recomputed and a `subscription.changed` event is queued, so the worker re-issues the licences. Status-only or period-only edits do not
  recompute rights, so a catalogue drift cannot block a suspend or cancel.
- Subscription discount: `discountPercent` (a JSON number from 0 to 100 inclusive with at most two decimals, default `0`;
  anything else, a string included, is `422 invalid_discount`) and `discountUntil` (ISO 8601 with a time zone, or `null` for no end date,
  default `null`) are accepted by `POST` and `PATCH` of a subscription and returned by every subscription view. Both are in the audit
  `before` and `after`. Migration 0023 also holds the 0 to 100 range as a CHECK on the column. **Billing is switched off, so the discount
  changes no invoice today.** It will be applied where an invoice line is priced from the plan (`billing/invoice-issuer.ts`, the price
  taken from `plan.priceMinor`): the line is reduced by `discountPercent` while `discountUntil` is empty or still ahead of the invoice's
  period start. Nothing expires the discount: after `discountUntil` it stays stored and simply stops applying. A discount-only PATCH
  follows the rules of every PATCH (a cancelled subscription is `409 subscription_cancelled`) and queues a `subscription.changed` event. Known limit: unlike the period, plan and status, the discount has no `expected...` precondition, so two writers at once are last-write-wins; the audit row keeps before and after of each.
- `POST /admin/v1/subscriptions/:id/extend { days, expectedPeriodEnd, reason? }` (`subscription.write`, `200`, the subscription view):
  "add `days` (1 to 366) to the end I saw". It builds the PATCH of `currentPeriodEnd` (`expectedPeriodEnd` + `days`, with
  `expectedPeriodEnd` as the precondition) and runs `SubscriptionsService.patch`, so there is one set of rules: `409 period_changed`
  for a stale end (a repeated call therefore cannot extend twice), `409 extend_requires_active`, `409 subscription_cancelled`, the same
  audit row (`subscription.update`) and the same `subscription.changed` event. `expectedPeriodEnd` is required
  (`422 precondition_required`); `days` outside 1 to 366 is `422 invalid_days`. `422 extend_period_in_past` when `expectedPeriodEnd` + `days` is still not in the future. `404 subscription_not_found` for an unknown id.
- `GET /admin/v1/subscriptions` (the fleet-wide list) also carries `discountPercent` (number) and `discountUntil` (ISO or `null`).
- `GET /admin/v1/clients/:clientId/subscriptions` (`status`, `limit`, `cursor`) and `.../:id`: `404 subscription_not_found`.
- Refusals shared by both writes (and by `POST /admin/v1/subscriptions/preview`, which names the same code): `404 client_not_found`;
  `409 client_archived`; `409 product_archived`; `422` with `plan_not_found`, `plan_inactive` (only when moving onto it),
  `plan_product_mismatch`, `invalid_status`, `module_not_remote_toggle`, and the entitlement codes of the plan list above.

### Installations (`installation.create`; revoke is described at the top of this file)

`POST /admin/v1/subscriptions/:subscriptionId/installations { kind, name }`: `kind` is `on_prem` or `hosted`
(`422 invalid_kind`), `name` 1 to 200. Response `{ id, subscriptionId, kind, name, status: "pending", createdAt, activationCode,
activationCodeExpiresAt }`. The activation code is shown only here and works for 72 hours on
`POST /v1/installations/activate`. A pending or active installation holds a slot of the subscription's installation limit.
Errors: `404 subscription_not_found`, `409 subscription_not_live` (only trial and active subscriptions whose period has not ended), `409 product_archived`,
`409 installation_limit`, `422 delivery_kind_not_allowed`.

### Operators (`operator.manage`, TOTP on both writes)

- `POST /admin/v1/operators { email, name, password, roles }`: `password` at least 12 characters, `roles` a non-empty list of role
  keys. Response `201 { id, email, name, status, roles, otpauthUri }`; the `otpauthUri` carries the new operator's TOTP secret and is
  shown only here. Errors: `400 validation_error` (bad email, name, password or an unknown role), `409 email_taken`.
- `PATCH /admin/v1/operators/:id { roles?, status? }`: `status` is `active` or `disabled`. Disabling ends every session of the
  operator. `409 last_owner` when it would leave no active owner. `404 operator_not_found`.

### Signing keys (`key.rotate`)

Production procedure (owner only): [runbooks/key-rotation.md](runbooks/key-rotation.md).

`POST /admin/v1/keys/rotate` (TOTP): creates a new signing key, retires the active one after every licence it signed has
run out, and publishes a new signed key set. Response `201 { newKeyId }`. Only key ids are audited, never key material.

`POST /admin/v1/keys/:keyId/revoke` (TOTP, same permission): drops a retiring key from the published set now. The key becomes
`retired`, `retire_after` = now, and a new set without it is published (signed by the current key, `issued_at` strictly
after the previous set; same advisory lock as rotation). Response `200 { keyId, status: "retired", alreadyRetired }`; a repeat
is `200` with `alreadyRetired: true` and writes nothing. Errors: `404 key_not_found`, `409 key_is_current` (rotate first).
Audit `keys.revoke`. Licences signed by the key stop verifying once gateways fetch the set; a `subscription.changed` outbox
event is queued for each subscription with an active installation holding one, so the worker re-issues them.

### Service tokens (`service_token.manage`)

- `POST /admin/v1/products/:productId/service-tokens { role, name }` (TOTP): `role` is `product_publisher` or `hosted_service`,
  `name` 1 to 100. Response `201 { id, createdAt, productId, role, name, revokedAt, token }`. The `token` is shown only here; only
  its hash is stored. `404 product_not_found`.
- `DELETE /admin/v1/products/:productId/service-tokens/:tokenId` (TOTP): `200` with the token (without `token`) and `revokedAt` set.
  `404 service_token_not_found`, `409 token_already_revoked`.

## Automation keys (`mk_...`)

A key lets a tool (the MCP server) call the operator routes without a session. It acts for the operator who made it and never
holds more than that operator. The key stores a snapshot of the operator's permissions taken when it is issued, and on every
request it gets the intersection of that snapshot and the permissions the operator's roles grant now. A role taken away takes
effect on the key at once; a role added later does not widen the key (make a new key for that), and changing a role does not
revoke the key. Migration `0026_api_key_permissions.sql` filled the snapshot of keys that already existed with their operator's
permissions at migration time. A disabled operator's keys answer `401`, and disabling an operator (`PATCH /admin/v1/operators/:id { status: "disabled" }`) revokes all their keys in the same transaction, like their sessions, so enabling them again revives nothing. Operator runbook (Serbian): `docs/runbooks/mcp-kljucevi.md`.

### Managing keys (session only, TOTP on all three)

Any signed-in operator manages their own keys. Every call needs a **session** bearer token and a fresh `X-TOTP`; a key is refused
on all three (`403 api_key_not_allowed`), so a key can never make, list or revoke keys.

- `POST /admin/v1/api-keys { name, scope, expiresInDays? }`: `name` 1 to 80 characters; `scope` a non-empty list from `read`,
  `write`, `sensitive` (`422 invalid_scope`); `expiresInDays` an integer from 1 to 365, default 90 (`422 invalid_expiry`).
  `201` with `Cache-Control: no-store`:
  `{ id, name, keyPrefix, scope, createdAt, expiresAt, revokedAt: null, lastUsedAt: null, status: "active", key }`.
  **`key` (`mk_` plus 43 URL-safe base64 characters) is in this response and nowhere else, ever**; only its SHA-256 is stored.
  `keyPrefix` is the first 11 characters, to recognise a key in a list. `409 too_many_keys` at 20 active keys per operator.
  The insert runs in one transaction that locks the operator row (`FOR UPDATE`, must be `active`) and the session row (`FOR SHARE`,
  must be unrevoked and inside both deadlines), so a logout, a refresh or a disable that lands between the guard and the insert
  cannot leave a key behind: `401 session_invalid` (session gone) or `403 operator_inactive`.
- `GET /admin/v1/api-keys`: `{ items }` of the caller's own keys, newest first (100 at most), the same shape without `key`; `status` is
  `active`, `expired` or `revoked`.
- `DELETE /admin/v1/api-keys/:id`: `204`. Own keys only; another operator's key or an unknown id is `404 api_key_not_found`.
  Revoking a revoked key is a `204` no-op. A revoked key stays in the table (`revokedAt`), it is never deleted.

### Using a key

`Authorization: Bearer mk_...` on any `/admin/v1/*` operator route except login. Environment: `API_KEY_RATE_LIMIT_PER_MINUTE`
(default 120, 1 to 100000, counted per key in the API process; a bad value stops the start).

| Answer | When |
| ------ | ---- |
| `401 api_key_invalid` | Unknown, malformed, expired or revoked key (also one revoked for 5 wrong `X-TOTP` codes), or the operator is not `active`. One answer for all of them. |
| `403 api_key_not_allowed` | The route is `session_only` or is missing from the classification table. |
| `403 scope_insufficient` | The key's scope does not include the route's class (the scopes are separate: `sensitive` does not imply `read` or `write`). |
| `403 forbidden` | The operator's roles lack the route's permission. |
| `401 totp_required` | The route needs `X-TOTP` and the header is missing, wrong or already used. A key does not relax this: the operator supplies the code. |
| `429 totp_locked` | Session only: the operator sent 5 wrong `X-TOTP` codes within 15 minutes (see "TOTP lockout"). Body `{ code, message, retryAfterSeconds }` and the `Retry-After` header (seconds). A key never gets this. |
| `403 operator_inactive` | Making a key for an operator that is not `active` (session route). |
| `429 rate_limited` | Over the per-key allowance (counted for every request of a valid key, refused ones included). |

Order of checks: key (401), rate limit (429), classification and scope (403), permission (403), TOTP (401 `totp_required`).

#### TOTP lockout

Two counters, one per kind of caller, both in the database (they survive a restart and are shared by every process).

**Session (per operator).** `SessionsService.checkFreshTotp`. A wrong or malformed `X-TOTP` is counted on the operator
(`operator.totp_fail_count`, migration 0024). The 5th miss within 15 minutes sets `totp_locked_until` (15 minutes ahead). While it is
set, a session's TOTP check answers `429 totp_locked` (body `{ code, message, retryAfterSeconds }`, header `Retry-After`), a correct code
included, with the same body as for a wrong one. The count and the lock are one conditional `UPDATE ... RETURNING`, and the `UPDATE` that
consumes a correct code also requires the lock to be absent, so parallel requests cannot get a correct code past a lock set a moment
earlier. Login does not get this condition (it has its own throttle). A missing header and a reused code are not counted, and a correct code
does not reset the count. The 5th miss writes one audit row `operator.totp_locked` (actor `system`, `after` `{ failures, lockMinutes }`).
The lock ends by itself. Routes that need no code, other operators and the operator's keys are not affected.

**Key (per key).** `SessionsService.checkKeyTotp`. A wrong or malformed `X-TOTP` sent with a key is counted on the key
(`api_key.totp_fail_count`, migration 0025), for the key's whole life: neither time nor a correct code resets it. The 5th miss
sets `revoked_at` on that key and writes the audit row `api_key.revoked_totp_failures` (actor the operator, `after` `{ failures }`, never the
code). The request that makes the 5th miss is `401 totp_required`; every later request with that key is `401 api_key_invalid`, a correct
code included, and a correct code is consumed only by an `UPDATE` that also requires the key not to be revoked. A key never locks the operator,
so whoever holds a stolen key cannot stop the owner from revoking it with a session.

Env (both counters): `TOTP_MAX_FAILURES` (default 5, 1 to 100); `TOTP_LOCK_MINUTES` (default 15, 1 to 1440; the session window and lock).
Audit: a request through a key that is not a `GET` and has passed every check writes an `api_key.use` row before the route runs
(actor: the operator, `entityType` `api_key`, `entityId` the key id, `after` `{ channel: "mcp", apiKeyId, route, method, path }`; `path` is the URL path without the query string, so it names the subscription, payment or client the request touched), next to the
route's own row (`client.update`, ...). A `GET` writes none and only moves `lastUsedAt` (at most once a minute). Key text and hash are
in no audit row and no log line; the request log never records the `Authorization` header.

### Route classification

One table, `apps/admin-api/src/operators/api-key-scopes.ts`, keyed `Controller.handler`. `test/api-key-scopes.e2e-spec.ts` walks every
registered `/admin/v1` route and fails when one is missing, when an entry names a route that does not exist, when a non-`GET` is
classed `read` (except the listed read-only `POST` preview), and when a route that asks for TOTP is not `sensitive` or `session_only`.
A new route therefore cannot ship until someone classifies it. A route missing from the table is closed to keys.

| Class | Routes |
| ----- | ------ |
| `read` | Every `GET`; `POST /subscriptions/preview` (computes, stores nothing); `GET /auth/me`. |
| `write` | Products create; bank import upload; `POST /alerts/test`. |
| `sensitive` | Clients create/patch (PIB, legal name and SEF id go on invoices and to SEF); plans create/patch (price, modules); subscriptions create, PATCH and `extend` (status, period, plan, discount); product PATCH (lease, grace and expiry mode re-issue every licence); owner invite; installation activation code and revoke; service tokens create/revoke; signing keys rotate/revoke; release targets set/clear and the installation channel switch (they decide which software runs at the customer); operators create/patch; outbox discard; invoice create/void and delivery retry (re-sends to SEF); credit note create; payment post/allocate/reverse; bank line ignore, post and post-exact. |
| `session_only` | `POST /auth/refresh`, `POST /auth/logout`, and the three `/api-keys` routes. `POST /auth/login` has no guard at all. |

Contract for the MCP server: send the key in `Authorization`, send the operator's `X-TOTP` on routes that need it
(`totp_required` tells the tool to ask a human for a code), treat `scope_insufficient` and `forbidden` as final, and never retry a
`429` before a minute has passed.

## Operator read endpoints

Every route below needs an operator session. Timestamps are ISO 8601 UTC. Lists
return `{ items, nextCursor }`: `limit` is 1-200 (default 50, larger values are
clamped, `0`/non-numbers are `400 validation_error`), `cursor` is the opaque
`nextCursor` of the previous page (`null` on the last page; a cursor that is not
one is `400 validation_error`). A repeated or empty query parameter is
`400 validation_error`. A permission the role lacks is `403 forbidden`; no or an
expired session is `401`. No response carries password hashes, TOTP secrets,
token or activation-code hashes, or private keys.

### POST /admin/v1/auth/refresh

Any live session (no permission). Swaps it for a new one that keeps the same
absolute deadline; the old token stops working at once. Response `200`:
`{ token, expiresAt, absoluteExpiresAt }`. Errors: `401 session_invalid` (revoked,
idle-expired, past the 24 h absolute deadline, already refreshed, or the operator
is disabled). Not behind the login throttle.

### GET /admin/v1/clients

`client.read`. Query: `status` (`active` | `archived`), `q`, `limit`, `cursor`. Newest first.
`q` (the command palette's search) is a case-insensitive substring match on `name` or
`legalName`, 1 to 100 characters after trimming; `%`, `_` and the backslash match
themselves, not as wildcards. A blank, repeated or over-long `q` is `400 validation_error`.

### GET /admin/v1/installations

`installation.read`. Query: `clientId`, `subscriptionId`, `productId` (uuids),
`status` (`pending` | `active` | `revoked`), `licenceState` (`valid` | `grace` | `expired` | `locked` | `none`), `limit`, `cursor`. Newest first.
Item: `{ id, subscriptionId, clientId, clientName, productKey, kind, name, status,
version, releaseChannel, lastHeartbeatAt, createdAt, latestRevision,
latestValidUntil, latestGraceUntil, latestIssuedAt, licenceState, licenceCause, silent }`. `silent` is the same rule as the dashboard count and the fleet
(active on-prem only, a fresh activation is not silent), so a screen never recomputes it.
`licenceState` is the server's verdict on the newest stored licence, computed with the verifier's rule
(`evaluateLicense`, docs/license-state-matrix.md): `valid` (now up to `valid_until`), `grace` (up to
`grace_until`, both ends inclusive), `expired` (past grace on a `safe_mode` product: only safe actions),
`locked` (installation revoked; subscription suspended or cancelled, by the live row or by the stored
licence; past grace on a product that is not `safe_mode`), `null` while no licence exists. `licenceCause`
is one Serbian sentence naming the cause. The server does not know which revision the gateway holds:
`latestRevision` is the newest issued one. A client filter never returns another client's installation,
even with a `subscriptionId` of someone else's (empty list). Errors:
`400 validation_error` (malformed uuid, unknown status or cursor).

### GET /admin/v1/installations/:id

`installation.read`. The list item plus `publicKey`, `activationCodeActive`
(an unused, unexpired activation code exists; the code itself is never returned)
and `licenses` (the newest 50 rights changes, not every revision: a revision that
differs from the one before in modules, limits, status, `valid_until` or `grace_until`;
`{ revision, issuedAt, validUntil, keyId, resigned, lastSignedAt,
subscriptionStatus, modules, limits, expiryMode }`, where `resigned` counts the hourly
re-signs after that revision and `lastSignedAt` is the newest signature among them). Error: `404 installation_not_found`
(unknown or malformed id).

### GET /admin/v1/products/:id/catalogue

`product.read`. `{ modules, limitTypes, manifests }`: modules
`{ key, name, description, dependsOn, core, remoteToggle, requiredByProfile,
deprecated }` (description comes from the newest manifest, else `null`),
limit types `{ key, name, unit, deprecated }`, and the newest 20 manifests
`{ version, publishedAt }`. Error: `404 product_not_found`.

### GET /admin/v1/subscriptions

`subscription.read`, across all clients. Query: `productId`, `clientId` (uuids),
`status` (`trial` | `active` | `past_due` | `suspended` | `cancelled`), `limit`,
`cursor`. Item: `{ id, clientId, clientName, productId, productKey, planId,
planName, status, currentPeriodStart, currentPeriodEnd, installationCount }`
(`installationCount` counts active installations only). Errors:
`400 validation_error` (malformed uuid or cursor), `422 invalid_status`.

### GET /admin/v1/subscriptions/:id

`subscription.read`. The same view as `GET /admin/v1/clients/:clientId/subscriptions/:id`
(`id, createdAt, clientId, productId, planId, extraModules, removedModules,
limitOverrides, status, currentPeriodStart, currentPeriodEnd, cancelAt`) plus
`effective: { modules, limits, grantDrifted }`, what licence issuing grants today.
When the catalogue has changed so that grant no longer computes, `grantDrifted` is
`true` and `modules`/`limits` are the stored set. Error: `404 subscription_not_found`
(unknown or malformed id).

### POST /admin/v1/subscriptions/preview

`subscription.read` (a read with a structured body; it writes nothing). Body:
exactly one of `subscriptionId` (change an existing subscription) or `clientId`
(a new one), plus `planId` and optionally `extraModules`, `removedModules`,
`limitOverrides`, `status`. Response `200`, always:

- `{ ok: true, modules, limits, added, removed, limitsChanged, affectedInstallations, grantDrifted }`
- `{ ok: false, code, detail }` when the real create/PATCH would be refused, with
  the same `code` it would return (e.g. `module_dependency`, `invalid_status`,
  `subscription_exists`, `subscription_not_found`).

Request-shape errors: `400 validation_error` (both or neither id, malformed id),
`422 unknown_field`, `422 validation_error` (malformed `planId` or module list),
`422 invalid_status` (unknown `status`).

### GET /admin/v1/operators and GET /admin/v1/operators/:id

`operator.manage`. Item: `{ id, email, displayName, status, roles, createdAt,
lastLoginAt }`. `lastLoginAt` is the newest login (`null` if none); a session
refresh does not move it. List is newest first, with `limit` and `cursor`.
Detail error: `404 operator_not_found`.

### GET /admin/v1/products/:productId/service-tokens

`service_token.manage`. `{ items: [{ id, role, name, createdAt, revokedAt }] }`,
newest first, `limit` only (no cursor). Error: `404 product_not_found`.

### GET /admin/v1/keys

`key.rotate`. `{ keys: [{ keyId, status, activeFrom, activeUntil, retireAfter,
publicKey }], latestKeySetIssuedAt }`, newest first. Only public keys.

### GET /admin/v1/outbox

`outbox.manage`. Unprocessed events, newest `seq` first. Query: `stuck`
(`true` | `false`; `true` = 10 or more failed attempts), `limit`, `cursor`. Item:
`{ seq, kind, payload, attempts, lastError, lastAttemptAt, createdAt }`. Errors:
`400 validation_error` (bad `stuck` or cursor).

### POST /admin/v1/outbox/:seq/discard

`outbox.manage` and a fresh `X-TOTP`. Body `{ "reason": "<1-500 characters>" }`
(unknown fields rejected). Response `200`: `{ seq, discarded: true }`. Audited as
`outbox.discard` in the same transaction. Errors: `401 totp_required`,
`404 outbox_event_not_found` (unknown or malformed seq),
`409 outbox_event_not_pending` (already processed or discarded; nothing audited),
`422 validation_error` (missing or over-long reason) or `422 unknown_field`.

### GET /admin/v1/dashboard

`client.read`. `{ clients: { active, archived }, subscriptions: [{ productKey,
trial, active, pastDue, suspended }], installations: { pending, active, revoked,
silent, silentAfterMinutes }, outbox: { pending, stuck }, keys: { activeKeyId,
lastRotationAt }, alerts: { channel, undelivered, gaveUp, abandoned } }`. `alerts.channel` je
`off` kad je `ALERT_PROVIDER` noop. `undelivered` broji alarme čije je poslednje slanje
bilo neuspešno. `gaveUp` broji alarme na rasporedu sporijih pokušaja posle najmanje
pet neuspeha, a `abandoned` one koji nikada nisu stigli i čiji je problem nestao,
pa se više ne šalju. Stanje slanja proverava i `GET /v1/health/alerts` (vidi
[Alarm koji nije stigao](alerts.md#alarm-koji-nije-stigao)). `silent` counts active on-prem installations whose last
heartbeat (or, before the first one, first licence or creation) is older than
`silentAfterMinutes` (env `SILENT_AFTER_MINUTES`, default 30).

### GET /admin/v1/dashboard/backup

`client.read`. Poslednji proveren backup samog Centralnog admina, iz fajla na koji
pokazuje `BACKUP_STATUS_FILE` (upisuje ga `backup.sh`, bez tajni). Odgovor
`{ configured, lastSuccessAt, ageHours, stale, staleAfterHours }`. Bez
`BACKUP_STATUS_FILE`: `configured: false`, `stale: false`. Sa njim je `stale: true` kad je
backup stariji od `BACKUP_STALE_AFTER_HOURS` (podrazumevano 26) ili fajla nema, nije
čitljiv ili nema važeće UTC vreme (tada su `lastSuccessAt` i `ageHours` `null`). Samo čita;
ništa se ne upisuje ni beleži u reviziju.

### GET /admin/v1/dashboard/trends

`client.read` (same as the summary). Query `days` is required and must be `7` or `30`
(anything else, a repeat or a missing value: `400 validation_error`). Response
`{ days, series: { clientsActive, subscriptionsLive, installationsActive },
previous: { clientsActive, subscriptionsLive, installationsActive }, byProduct: [{
productKey, name, live }] }`. Every array has exactly `days` integers, oldest first,
one per UTC day, the last being today; `previous` is the same totals at the end of
the day before the window, so `last - previous` is the change over the window.
"Live" subscriptions are `trial`, `active` and `past_due`. The schema keeps no
status history, so a point counts rows created by the end of that day that have the
wanted status NOW: a subscription cancelled yesterday leaves the whole series, and
the last point always equals the live total of `GET /dashboard`. `byProduct` lists
every product (a product nobody subscribed to is a flat zero line) ordered by key.
The web "Danas" period uses the 7-day series and compares its last two points
(today with yesterday); there is no hourly data.

### GET /admin/v1/audit

`audit.read`. Newest first. Query: `entityType`, `entityId` (needs `entityType`,
since ids are only unique per type), `limit`, `cursor`. Response
`{ items, nextCursor }`; item `{ id, createdAt, actorType, actorId, action,
entityType, entityId, before, after, ip }`. The cursor is keyed on the event's
sequence number, so events written in one transaction are neither skipped nor
repeated across pages. Errors: `400 validation_error` (`entityId` alone, bad
limit, bad cursor).

## Phase 3: monitoring and updates

Operator routes, same conventions as the read endpoints above (pages are `{ items,
nextCursor }`, a malformed uuid in a filter is `400 validation_error`, a malformed uuid in a
path is the `404` of that object).

### GET /admin/v1/fleet

`installation.read`. One row per installation, newest first. Query: `productId`,
`state` (`all` default, `silent`, or `ok` = active and not silent), `warning`
(`silent`, `stale_backup`, `old_version` or `lease_expiring`: only rows that carry it),
`limit`, `cursor`. Any other value is `400 validation_error`. Item:

```
{ installationId, name, clientId, clientName, productId, productKey, kind, status, version,
  releaseChannel, protocolVersion, lastHeartbeatAt, silentSince, lastBackupAt,
  lastUpdateResult, latestValidUntil, targetVersion, warnings }
```

`lastUpdateResult` is the last `updateResult` the installation sent. `targetVersion` is the version of the
release an operator set for the installation, or else for its product and channel (`null`
if none; it ignores the update window and the protocol check, so it is what is planned, not what the
installation is being offered now). `warnings` lists the labels that apply:

- `silent`: the installation is silent (see the dashboard below).
- `stale_backup`: it has sent a heartbeat, and `lastBackupAt` is missing or older than 48 hours.
- `old_version`: its `version` is `x.y.z` and lower than the newest `stable` release of the product.
- `lease_expiring`: the newest licence ends within 7 days or has already ended.

### GET /admin/v1/fleet/:installationId

`installation.read`. The same item. `404 installation_not_found`.

### GET /admin/v1/installations/:id/heartbeats

`installation.read`. The history of accepted heartbeats, newest first, with `limit` and `cursor`.
Item `{ id, receivedAt, version, protocolVersion, uptimeSec, services, lastBackupAt, errorCount,
updateResult, metrics, metricsDropped }` (`null` for a field the heartbeat did not carry; `metrics` is `{}`
when none). Raw rows are kept 90 days. `404 installation_not_found`, `400 validation_error` (bad limit or cursor).

### GET /admin/v1/installations/:id/heartbeats/daily

`installation.read`. Query `days` is required and must be `30`, `90` or `730` (else
`400 validation_error`). Response `{ days, points: [{ day, beats, uptimeShare, errorCount, lastVersion,
lastBackupAt }] }`, oldest first. A point is one UTC day (`YYYY-MM-DD`); a day without heartbeats has no point.
`uptimeShare` is `beats` divided by 288 (one heartbeat per 5 minutes), at most 1. `errorCount` is the sum of
the day's `errorCount` values. The summary is built hourly from the raw rows, so today may be missing or partial.
`404 installation_not_found`.

### GET /admin/v1/silent-events

`installation.read`. Newest first. Query: `installationId`, `limit`, `cursor`. Item
`{ id, installationId, installationName, clientName, kind, lastHeartbeatAt, notifyError, createdAt }`.
`kind` is `silent` (the worker marked the installation silent) or `recovered` (a heartbeat arrived afterwards).
`notifyError` is the text of a failed notification, `null` when none failed. Until a notification channel is configured
(a later phase), every event carries `channel_not_configured`: the in-app list is the only alert.

### GET /admin/v1/releases

`product.read`. Published releases, newest first. Query: `productId`, `channel` (`stable` or `beta`), `limit`, `cursor`.
Item `{ id, productId, productKey, version, channel, artifacts, protocolMin, protocolMax, notes, publishedAt }`.
Releases arrive through `POST /v1/products/:productKey/releases` (see above); an operator cannot create one.

### GET /admin/v1/release-targets

`product.read`. `{ items }` (all targets, most recently changed first, no paging). Query: `productId`. Item
`{ id, productId, productKey, installationId, installationName, channel, releaseId, version, windowStart,
windowEnd, windowTz, updatedAt }`. A target is for one installation (`installationId` set, `channel` `null`)
or for a channel of a product (`channel` set, `installationId` `null`). `windowStart` and `windowEnd` are `HH:MM` or `null`.

### POST /admin/v1/release-targets

`release.target`. Sets which release an installation, or every installation of a channel, should move to.
Body `{ releaseId, installationId?, channel?, windowStart?, windowEnd?, windowTz? }`, exactly one of `installationId` and
`channel` (`stable` or `beta`). The update window is local time in an IANA zone (`windowTz`, default
`Europe/Belgrade`): both `windowStart` and `windowEnd` as `HH:MM`, start inclusive, end exclusive, not equal, wrapping over
midnight when start is later, and at least 10 minutes wide; or neither, for any time. Response `200`:

```json
{ "target": { "id": "...", "version": "1.5.0" }, "protocolUnknown": 0 }
```

`target` is the full item of the previous route. It is an upsert: an installation has at most one target and a product
channel has at most one, and setting it again replaces the release and the window. Audited as `release_target.set`
with the previous and new item.

`protocolUnknown` is the number of installations covered that have not reported a `protocolVersion` yet (1 or 0 for an
installation; for a channel, the count among its active installations). They are allowed through; only a known incompatible
protocol is refused.

| Status | `code`                  | Meaning                                                                 |
| ------ | ----------------------- | ----------------------------------------------------------------------- |
| 404    | `release_not_found`     | Unknown or malformed `releaseId`.                                       |
| 404    | `installation_not_found` | Unknown or malformed `installationId`.                                 |
| 409    | `protocol_incompatible` | The installation reports a protocol outside the release's `protocolMin` to `protocolMax`; for a channel: at least one active installation of the channel does (the message gives the count). Nothing is written. |
| 422    | `product_mismatch`      | The release belongs to another product than the installation.           |
| 422    | `window_invalid`        | Only one bound, a bound that is not `HH:MM`, equal bounds, a window shorter than 10 minutes or an unknown time zone. |
| 422    | `validation_error` / `unknown_field` | Missing `releaseId`, none or both of `installationId` and `channel`, a channel that is not `stable` or `beta`, an extra field. |

### DELETE /admin/v1/release-targets/:id

`release.target`. `204`, no body. Audited as `release_target.clear`. `404 release_target_not_found`.
Afterwards the installations get `target: null` again.

### PATCH /admin/v1/installations/:id/channel

`release.target`. Body `{ channel }` (`stable` or `beta`), response `{ id, releaseChannel }`. This is the only way a channel
changes. Audited as `installation.channel`. Only an active installation on its own server (`on_prem`) can change channel;
the product row is locked first, so a switch and a channel target change cannot race into an incompatible pair.
`404 installation_not_found`, `409 protocol_incompatible` (the installation reports a protocol outside the `protocolMin` to
`protocolMax` of the target of its new channel; nothing is written), `422 installation_not_eligible` (hosted, pending or revoked
installation), `422 validation_error`. A channel without a target, or an installation that has not reported a protocol, is let through:
the installation is offered the target of its new channel from its next heartbeat.

### GET /admin/v1/crash-reports and GET /admin/v1/crash-reports/:id

`installation.read`. The list is newest first by receive time, with `productId`, `installationId`, `limit` and `cursor`. Item
`{ id, installationId, installationName, clientName, product, version, occurredAt, receivedAt, message }`. The detail adds
`stack` (`null` when not sent) and `context`. `404 crash_report_not_found`. Reports come from
`POST /v1/crash-reports` and are deleted after 90 days.

### GET /admin/v1/dashboard (changed)

The dashboard installation counts carry `silent` and `silentAfterMinutes`; see the dashboard section above.
`silent` is the number of installations the fleet list shows with the `silent` warning, so the dashboard banner and the list
agree.

### Audit actions

| Action                          | Actor    | When                                                     |
| ------------------------------- | -------- | -------------------------------------------------------- |
| `release.publish`               | service  | A release is published (`entityType` `release`).         |
| `release_target.set`, `release_target.clear` | operator | A target is set or removed.                |
| `installation.channel`          | operator | An installation's channel changes.                       |
| `installation.silent`, `installation.recovered` | system | The worker marks or clears silent.        |
| `subscription.expire`           | system   | The worker moves a subscription to `past_due` or `suspended`. |
| `subscription.cancel`           | system   | The worker cancels a subscription whose `cancelAt` has passed (an operator cancel carries the same action with the operator as actor). |
| `api_key.create`, `api_key.revoke` | operator | An automation key is made or revoked (`entityType` `api_key`; no key text, no hash). |
| `api_key.use`                   | operator | A non-`GET` request through a key passed every check (`after.channel` is `mcp`, with the key id, route and method). |
| `operator.totp_locked`           | system   | An operator's 5th wrong `X-TOTP` within the window; TOTP checks are refused until it ends (no code recorded). |
| `api_key.revoked_totp_failures` | operator | A key's 5th wrong `X-TOTP`: the key is revoked (no code recorded). |

Heartbeats and crash reports are never audited.

## Phase 4: billing

How the rules work (numbering, reference, VAT, delivery, switching providers) is in [billing.md](billing.md).
This section lists the routes. All are `/admin/v1`, need an operator session, and answer errors as
`{ code, message }` with a Serbian `message`. Money is an integer in minor units (para, cent), dates are
`YYYY-MM-DD`, timestamps are ISO strings. A bad body is `422 validation_error`, an unknown field `422 unknown_field`,
a bad query parameter `400 validation_error`. A malformed id in a path is the `404` of that object, `retry-delivery` included. The bank import routes differ: `GET /bank-imports/:id/lines` and `.../ignore` answer `400 validation_error` for a malformed id, `.../post` answers `409 line_not_open`, and `.../post-exact` answers `200 { posted: 0, failed: [] }`.

Permissions: reads use `client.read`. Every write uses `invoice.write` (roles `owner` and `finance`).
Two routes also need a fresh `X-TOTP` code (`401 totp_required`): void and reverse.
Paged lists return `{ items, nextCursor }`, take `limit` (1 to 100, default 25) and `cursor`, and sort newest first
(bank lines sort by `lineNo`).

### Invoices

| Route | Permission | Body or query | Answer and errors |
| --- | --- | --- | --- |
| `GET /invoices` | `client.read` | `clientId`, `status` (`issued`, `paid`, `void`), `overdue=true`, `sef=failed` | Page of invoices. |
| `GET /invoices/:id` | `client.read` | | `InvoiceDetail`. `404 invoice_not_found`. |
| `POST /invoices` | `invoice.write` | `{ subscriptionId, mode: "next" or "renew", force?: boolean }` | `201 InvoiceDetail`. `404 subscription_not_found`. `409 invoice_exists`. `409 unpaid_invoice_exists` (`renew` while an older unpaid invoice exists; send `force: true` to issue anyway). `422 not_billable` (free plan, cancelled, or `renew` while the paid period still runs). `422 seller_not_configured`. |
| `POST /invoices/:id/void` | `invoice.write`, fresh TOTP | `{ reason }` (1 to 500 characters) | `200 InvoiceDetail`. `404 invoice_not_found`. `409 invoice_locked` (paid, has a posted payment, SEF holds it or its outcome is unknown). |
| `POST /invoices/:id/retry-delivery` | `invoice.write` | `{ channel: "sef", "pdf" or "email", confirmDuplicateRisk? }` | `200 InvoiceDetail`. `404 invoice_not_found`. `400 validation_error` (bad channel, or `confirmDuplicateRisk` not a boolean). `409 not_failed` (that channel is not `failed`). `409 invoice_void`. `409 confirm_required` (SEF channel failed with `outcome_unknown` and `confirmDuplicateRisk` is not `true`). |

Invoice list item: `id, number, reference, clientId, clientName, subscriptionId, productKey, periodStart, periodEnd,
issueDate, dueDate, currency, netMinor, vatMinor, totalMinor, paidMinor, status, overdue, sefStatus, sefError,
pdfStatus, emailStatus, createdAt`. `InvoiceDetail` adds `vatRateBp, vatNote, buyer, seller, sefId, pdfError,
emailError, voidedAt, voidReason, paidAt, lines[{ position, description, quantity, unitPriceMinor, netMinor }],
allocations[{ paymentId, amountMinor, receivedOn, paymentStatus }], notices[{ kind, day, error, createdAt }]`.
`paidMinor` and `overdue` are computed on every read. `reference` is the digits without the model: 17 for new invoices (control, 6-digit client number, `YYYYNNNNN`), 11 for older ones. `seller.paymentCode` is the payment code frozen at issue time. A plan in another currency than RSD answers `422 currency_not_supported` on `POST /invoices`.

`confirmDuplicateRisk`: SEF may already hold an invoice whose send ended `outcome_unknown`. A retry can then create
a duplicate there. The operator must check SEF first and send `"confirmDuplicateRisk": true`. Without it the answer is
`409 confirm_required` and nothing changes. The flag is kept in the audit entry.

### Payments

| Route | Permission | Body or query | Answer and errors |
| --- | --- | --- | --- |
| `GET /payments` | `client.read` | `clientId`, `status` (`posted`, `reversed`) | Page of payments. `400 validation_error`. |
| `GET /payments/:id` | `client.read` | | `Payment`. `404 payment_not_found`. |
| `POST /payments` | `invoice.write` | `{ clientId, amountMinor (1 to 10^13) for RSD, or for cash in EUR (needs BILLING_EUR_CASH=true, else 422 eur_cash_disabled) eurMinor (euro cents) and nbsRate (string, dot, at most 4 decimals, 50 to 300) with no amountMinor; the RSD amount is derived, rounded half up, and the Payment then carries eurMinor and nbsRate; currency ("RSD" or "EUR"), receivedOn, reference?, note?, allocations?: [{ invoiceId, amountMinor }], force?: boolean }` (at most 50 allocations, one per invoice) | `201 Payment` plus `periodElapsed`. `404 client_not_found`. `404 invoice_not_found`. `409 over_allocation`. `409 duplicate_payment` (an identical unallocated manual payment in the last minute; send `force: true` to record it anyway, the audit entry then carries `forced: true`). `422 invoice_not_open` (void), `client_mismatch`, `currency_mismatch`, `validation_error` (also a future `receivedOn`). |
| `POST /payments/:id/allocations` | `invoice.write` | `{ invoiceId, amountMinor }` | `201 Payment` (with `periodElapsed`). `404 payment_not_found`, `404 invoice_not_found`. `409 over_allocation` (more than the payment's credit or the invoice's open amount), `409 payment_reversed`. `422 client_mismatch`, `currency_mismatch`, `invoice_not_open`. Audit `payment.allocate`. |
| `POST /payments/:id/reverse` | `invoice.write`, fresh TOTP | `{ reason }` (1 to 500 characters) | `200 Payment`. `404 payment_not_found`. `409 payment_reversed`. |
| `GET /clients/:id/billing-summary` | `client.read` | | `{ currencies: [{ currency, openMinor, overdueMinor, creditMinor }], openInvoices, overdueInvoices, lastPaymentOn }`. `404 client_not_found`. |

`Payment`: `id, clientId, clientName, amountMinor, allocatedMinor, currency, receivedOn, source ("manual" or
"bank_import"), bankLineId, reference, note, status ("posted" or "reversed"), reversedAt, reverseReason,
allocations[{ invoiceId, invoiceNumber, amountMinor }], createdAt`. The unallocated rest is credit on the client.

An allocation that brings an invoice to its total marks it `paid` and extends the subscription in the same
transaction (audit `subscription.extend`, outbox `subscription.changed`). `periodElapsed: true` means a paid
invoice's period was already over, so the subscription status stayed as it was. Issue a `renew` invoice.
Reversal flips invoices back to `issued` but does not roll the subscription period back.

### Bank imports

| Route | Permission | Body or query | Answer and errors |
| --- | --- | --- | --- |
| `GET /bank-imports` | `invoice.write` | | Page of imports. |
| `POST /bank-imports` | `invoice.write` | `{ filename (1 to 200), content }` (CSV text) | `201 BankImport`. `409 import_exists` (same file). `413 payload_too_large` (over 512 KiB). `422 csv_invalid` (message names row and column). |
| `GET /bank-imports/:id/lines` | `invoice.write` | `status` (`unmatched`, `suggested`, `posted`, `ignored`, `duplicate`) | Page of lines, by `lineNo`. `400 validation_error`. |
| `POST /bank-imports/:id/lines/:lineId/ignore` | `invoice.write` | none | `200 BankLine`. `409 line_not_open` (only `unmatched` and `suggested` lines). |
| `POST /bank-imports/:id/lines/:lineId/post` | `invoice.write` | `{ clientId, allocations?: [{ invoiceId, amountMinor }] }` (amount, date and currency come from the line, other body fields are ignored) | `201 Payment` plus `periodElapsed`. Errors as `POST /payments`, plus `409 line_not_open`. |
| `POST /bank-imports/:id/post-exact` | `invoice.write` | none; query `after?` (line number) | `200 { posted, failed: [{ lineId, code }], next }`. Posts the `suggested` lines of the import whose `matchExact` is true, each in its own transaction, at most 500 per call in line order. A failed line does not stop the others. `next` is null when done; otherwise call again with `?after=<next>`. `400` for a bad `after`. |

`BankImport`: `id, filename, createdAt, lineCount, creditCount, skippedDebits, duplicates, posted, suggested,
unmatched, ignored` (the per-status counts follow later posts and ignores). `BankLine`: `id, lineNo, bookedOn,
amountMinor, currency, payerName, payerAccount, reference, purpose, bankTxId, status, suggestedInvoice { id, number,
clientId, clientName, openMinor } or null, matchExact, paymentId`.

### Audit actions (phase 4)

| Action | Actor | When |
| --- | --- | --- |
| `invoice.issue` | operator, or system for the worker | An invoice is created. |
| `invoice.void` | operator | A void. |
| `invoice.delivery_retry` | operator | A failed channel goes back to `pending`. After carries `confirmDuplicateRisk: true` when it was given. |
| `invoice.sef`, `invoice.pdf`, `invoice.email` | system | A delivery claim ends (`sent`, `ready` or `failed`), or a stale claim becomes `outcome_unknown`. |
| `payment.post` | operator | A payment is posted, by hand or from a bank line. |
| `payment.reverse` | operator | A payment is reversed. After says `period not rolled back`. |
| `subscription.extend` | operator | A paid invoice moved the subscription period. |
| `bank_import.create` | operator | A file is imported. |
| `bank_line.ignore` | operator | A line is ignored. |

Reminders are not audited. Their rows are `invoice_notice`.

## Bank statement CSV format

`POST /admin/v1/bank-imports` takes `{ filename, content }`. The content is CSV text: UTF-8 (a BOM is allowed),
at most 512 KiB of bytes and 5000 data rows. The first row is the header. The delimiter is `;` or `,`, whichever is more
frequent in the header line. Quotes follow RFC 4180. Column order is free, header names are exact (case aside).

Columns: `datum` (`DD.MM.YYYY` or `YYYY-MM-DD`), `iznos` (decimal comma or dot, `-` for a debit), `valuta` (`RSD` or `EUR`)
are required. `uplatilac`, `racun`, `poziv_na_broj`, `svrha`, `id_transakcije` are optional.

```
datum;iznos;valuta;uplatilac;racun;poziv_na_broj;svrha;id_transakcije
15.12.2026;1.200,00;RSD;Hotel Primer d.o.o.;265-1000000000123-45;97 32-202600042;Uplata po fakturi;TX-8841
15.12.2026;-350,00;RSD;JKP Primer;160-0000000000012-34;;Troskovi;TX-8842
16.12.2026;50,00;EUR;Jane Doe;;;Gift;
```

The example has one credit with a reference, one debit (skipped and counted) and one credit with no
reference (stays `unmatched`). A row error rejects the whole file with `422 csv_invalid`. Full rules,
matching and the real-bank caveat are in [billing.md](billing.md#bank-statement-import).

### Bank import

`POST /admin/v1/bank-imports` takes `{ filename, content }` (CSV text, at most 512 KiB of UTF-8 and 5000 rows). `GET /admin/v1/bank-imports` lists imports, `GET /admin/v1/bank-imports/:id/lines?status=duplicate` lists the lines of one import (filter by status to see the duplicates and the other lines), `POST /admin/v1/bank-imports/:id/lines/:lineId/ignore` drops an open line.

### Which lines count as duplicates

A line is a duplicate when its fingerprint matches a line stored earlier (or an earlier line of the same file). A duplicate is stored with status `duplicate`, is never offered for posting, and is counted in `duplicates` of the import.

- With `id_transakcije`: the fingerprint is the bank id together with the booked date, the amount and the currency. The same transaction in an overlapping export matches. A bank that reuses ids (a per-day or per-statement running number) does not, because the date or amount differs. Payer, reference and purpose are not part of it, since banks format them differently between exports. Two lines in one file with the same id, date, amount and currency are one transaction listed twice.
- Without `id_transakcije`: date, amount, currency, payer account, reference and purpose, plus the occurrence number of that exact content within the file. Two identical transfers on one day are two lines, and stay two lines in a later overlapping export.

The fields are hashed as a JSON array, so a `|` or a quote in a text field cannot shift a boundary between fields. Residual risk: a bank that reuses an id for a different transaction on the same day with the same amount and currency is still read as one.

## Worker (admin-worker)

The worker issues licences from the outbox and runs eight periodic jobs (nonce pruning, subscription expiry, silent installations,
heartbeat and crash report retention, and the phase 4 invoice generation, delivery and reminders). Behaviour, intervals, `WORKER_POLL_MS` and `SILENT_AFTER_MINUTES` are in [worker.md](worker.md).
