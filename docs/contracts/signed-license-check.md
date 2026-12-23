# Signed licence check

Status: implemented and merged (PR #45). Additive: older hotel hubs keep working.

## Problem

`POST /v1/licenses/check` is called by the hotel hub with a `hosted_service` token. The hub
believed the answer because the token was valid. The answer itself was plain JSON, so anything
that can sit between the hub and the Admin Panel (a proxy, the NAS tunnel, a captured and
replayed response) could hand the hub `active` with any modules and limits.

## Plan

1. Add a `signed` field to the check response: an envelope signed with the same Ed25519 signing
   keys that sign licences and key sets, published through `GET /v1/keys`.
2. Keep every existing field as it is. New hubs verify `signed` and ignore the rest.
3. Bind the signature to what was asked (product, client, optional installation, optional nonce)
   and make it stale after 10 minutes, so a replay does not work.
4. Fail closed: with no active signing key the endpoint answers `503 no_signing_key`. It never
   returns an unsigned `active`.
5. Tests in `apps/admin-api/test/hosted-api.e2e-spec.ts` (verify, tamper, rotation).

Files: `hosted-api.service.ts` (`check`, `licenseCheckPayload`; signing is the kit's `signLicenseCheck`),
`hosted-api.module.ts` (imports `KeysModule`).

## Request

`POST /v1/licenses/check`, `Authorization: Bearer <hosted_service token>`, unchanged except for two
optional fields:

```json
{ "clientId": "<uuid>", "installationId": "<uuid, optional>", "nonce": "<16-64 chars [A-Za-z0-9_-], optional>" }
```

- `installationId`: if given, it must be an `active` installation of this client's live
  subscription to the token's product. Otherwise the answer is `none`.
- `nonce`: echoed into the signed payload. The hub MUST send a fresh random nonce with every
  request and MUST verify that `payload.nonce` equals it. Without a nonce, a captured answer stays
  valid for 10 minutes plus the 5 minute skew, so it can be replayed to the hub after the
  subscription was suspended. Same pattern as `NONCE_PATTERN` in `@platform/licensing`.
- Any other field is `422 unknown_field`. A malformed value is `422 validation_error`.

## Response (200)

All previous fields, plus `signed`:

```json
{
  "status": "active",
  "subscriptionStatus": "active",
  "modules": ["kds", "pos"],
  "limits": { "sms": 100, "installations": 1 },
  "currentPeriodEnd": "2026-12-31T00:00:00.000Z",
  "graceUntil": "2027-01-07T00:00:00.000Z",
  "signed": {
    "format": 1,
    "key_id": "sig-20261201120000-ABCDEF",
    "payload": {
      "type": "license_check",
      "product": "hotel",
      "client_id": "<uuid>",
      "installation_id": null,
      "nonce": null,
      "result": "active",
      "subscription_status": "active",
      "modules": ["kds", "pos"],
      "limits": { "sms": 100, "installations": 1 },
      "current_period_end": "2026-12-31T00:00:00.000Z",
      "grace_until": "2027-01-07T00:00:00.000Z",
      "error_code": null,
      "issued_at": "2026-12-21T10:00:00.000Z",
      "expires_at": "2026-12-21T10:10:00.000Z"
    },
    "signature": "<base64url Ed25519>"
  }
}
```

Payload fields are always present; `null` means "does not apply".

| Field | Meaning |
| --- | --- |
| `type` | Always `license_check`. Keeps the signature from being reused as a licence or key set. |
| `product` | Product key of the token. |
| `client_id` | The client asked about. |
| `installation_id` | The installation asked about, or `null`. |
| `nonce` | The request nonce, or `null`. |
| `result` | `active`, `expired`, `suspended`, `none` or `error`. Same values as the unsigned `status`. |
| `subscription_status` | `trial`, `active` or `past_due` when `result` is `active`, else `null`. |
| `modules`, `limits` | As in the unsigned answer. Empty unless `result` is `active`. A limit the plan does not carry is absent, not `null` (`null` means unlimited). |
| `current_period_end`, `grace_until` | ISO UTC when `result` is `active` or `expired`, else `null`. |
| `error_code` | When `result` is `error`, else `null`: a catalogue-drift code (for example `invalid_limit`), or `license_check_invalid` when the stored data cannot be expressed as a valid licence (a grace so long that its date is past year 9999, or a date that is NaN; a fractional limit is `invalid_limit` instead). Either way `modules` and `limits` are empty and a hub treats it as an outage. |
| `issued_at` | Server time of signing. Never earlier than the signing key's `active_from`. |
| `expires_at` | `issued_at` + 10 minutes (`CHECK_MAX_AGE_MS`). |

### Signature

Ed25519 over the RFC 8785 canonical JSON of `payload` (UTF-8), base64url without padding. This is
the scheme of licences and key sets; `verifyPayloadSignature(payload, signature, publicKey)` from
`@platform/licensing` verifies it. Since 0.5.1 we sign with the kit's own `signLicenseCheck`, which
copies the payload and throws a TypeError for any answer a hub would reject (contradictory result,
modules, limits, dates or error code; a lifetime over 10 minutes). The service catches that
refusal and answers a signed `error` with code `license_check_invalid` (no modules, no limits, no
dates), which a hub treats as an outage and holds its state; the log line carries the code and the subscription id, nothing else. The
error branches inside `evaluate()` (a NaN period end or grace, catalogue drift) also answer a signed
`error`, but without a log line. A key that cannot sign stays a 503, and other failures are not caught. `license-check-payload.spec.ts` pins each of those rules against our payloads.

Since 0.5.2 the kit copies the payload with its own `copyJson`, which throws a TypeError without the
`signLicenseCheck: ` prefix for values JSON cannot hold (NaN, Infinity, BigInt, a non-plain object, too many
nodes). We do not catch those: `signCheck` only turns prefixed refusals into a signed `error`, so an unprefixed one
propagates as a 500 and is never signed. `license-check-payload.spec.ts` pins this.

0.6.1 changes nothing here. Per the kit's changelog it adds `checkLicense`, `walkKeyChain` and
`parseKeySetsResponse` (the hub-side client) and a `detail` on a rejected `unknown_key`; the signing and verifying
of the check are as in 0.5.2. `keys.e2e-spec.ts` feeds `GET /v1/keys` to the kit's `parseKeySetsResponse`.

0.7.1 changes nothing here either. Its news is the new entry point `@platform/licensing/adapter`
(`createLicenceChecker`, the kit's `KeyStore` interface, `safeCause`) for products that call the check; the Admin
Panel is the issuing side and does not import it. The main entry and `/contract`, which we use, are unchanged.

0.9.2 (vendored in place of 0.7.1) changes nothing we sign. Signing, canonicalisation and the licence and key-set formats are
unchanged; `expires_at` on a key set stays optional and we do not set it. What is new is on the verifying side: `evaluateLicense`
returns an extra `highestNow` in the memory and can answer `expired_keyset` for a key set that carries `expires_at`.

Signing is done under the shared key-rotation lock that licence issuance uses, so a rotation
cannot commit between reading the key and stamping `issued_at`.

### Errors

`503 no_signing_key` (no active key), `503 signing_key_unavailable` (key file missing or not
matching its row). Both are the existing key-store errors. Nothing unsigned is returned.

## What a verifying hub must do

1. Hold the key set it already trusts from `GET /v1/keys` (root set pinned, later sets accepted
   with `acceptKeySet`).
2. Read `signed`. If it is missing, treat the check as failed (do not fall back to the unsigned
   fields; that is the hole this closes).
3. Require `format === 1`, `payload.type === 'license_check'`.
4. Find the key with `findKey(keySet, signed.key_id, new Date(payload.issued_at))`, then
   `verifyPayloadSignature(payload, signed.signature, entry.public_key)`. After a rotation, a hub
   holding an older key set sees a `key_id` it does not know: it refetches the key set from
   `GET /v1/keys` (or `?since`), accepts it with `acceptKeySet`, and retries the verification
   once. If the key is still unknown, the check failed.
5. Require `payload.product`, `payload.client_id` (and `installation_id` if sent) to equal what it
   asked.
6. Require `payload.nonce` to equal the fresh nonce sent with this request. A hub that sends none
   accepts replays for up to 15 minutes (10 minute lifetime + 5 minute skew).
7. Require `issued_at <= now + skew` and `now < expires_at + skew` (skew of 5 minutes matches
   `MAX_CLOCK_SKEW_MS`). With a 10 minute window, a hub that caches the verified payload may
   serve it until `expires_at` only.
8. Take `result`, `modules`, `limits`, dates from `payload`, never from the top level.

## What the hotel side must change

For `docs/contracts/admin-panel.md` in the hotel repo (owned by chat 1,
session `local_f9c34153-0556-4773-9a1d-49d77db62467`; not edited from here):

- Request: add optional `installationId` and `nonce` (rules above). Recommend always sending a
  fresh `nonce`.
- Response: document `signed` with the exact fields above, and state that top-level `status`,
  `subscriptionStatus`, `modules`, `limits`, `currentPeriodEnd`, `graceUntil` are legacy and not
  to be trusted once the hub verifies.
- Mapping of names: `result` (not `status`), snake_case inside the payload, camelCase outside.
- State the 10 minute lifetime and the 5 minute skew allowance, and the fail-closed rule for a
  missing or invalid `signed`.
- State that the hub verifies against the `/v1/keys` set, not against a key shipped in its config.
- New error responses of `/v1/licenses/check`: `503 no_signing_key`, `503 signing_key_unavailable`.
- Hub code: add the verification steps above before it grants any module.

## Deploy note

Because the endpoint now needs an active signing key, a deployment without a rotated key answers
`503` to every check. Any environment that issues licences has one; confirm before deploying.
Roll out the Admin Panel first; hubs that do not read `signed` are unaffected.
