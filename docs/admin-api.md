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

- `GET /v1/products/:productKey/changes?since=<seq>&limit=<1-500>`: change feed,
  `{ changes: [{ seq, kind, clientId, subscriptionId }], nextSince }`. `seq` is
  increasing in commit order but not dense; resume from `nextSince`.
  `since` must be a non-negative integer (else `400 validation_error`).
- `POST /v1/licenses/check { clientId }`:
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
  `409 subscription_not_live` (suspended, past_due or cancelled only),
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
  (the subscription is no longer trial/active); `422 validation_error` / `unknown_field`.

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
`409 subscription_not_live`, `422 validation_error` / `unknown_field` (missing, malformed or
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

## Operator read endpoints (phase 1b-api)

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
`status` (`pending` | `active` | `revoked`), `limit`, `cursor`. Newest first.
Item: `{ id, subscriptionId, clientId, clientName, productKey, kind, name, status,
version, releaseChannel, lastHeartbeatAt, createdAt, latestRevision,
latestValidUntil }`. A client filter never returns another client's installation,
even with a `subscriptionId` of someone else's (empty list). Errors:
`400 validation_error` (malformed uuid, unknown status or cursor).

### GET /admin/v1/installations/:id

`installation.read`. The list item plus `publicKey`, `activationCodeActive`
(an unused, unexpired activation code exists; the code itself is never returned)
and `licenses` (newest 50: `{ revision, issuedAt, validUntil, keyId,
subscriptionStatus, modules, limits, expiryMode }`). Error: `404 installation_not_found`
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
lastRotationAt } }`. `silent` counts active on-prem installations whose last
heartbeat (or, before the first one, first licence or creation) is older than
`silentAfterMinutes` (env `SILENT_AFTER_MINUTES`, default 30).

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
