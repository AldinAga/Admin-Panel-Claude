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
