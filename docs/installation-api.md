# Installation API

Public and installation-facing endpoints of Centralni admin: the public key sets
(`GET /v1/keys`), activation, and the signed-request endpoints a running
installation uses (`GET /v1/license`, `POST /v1/heartbeat`, `GET /v1/releases/target`,
`POST /v1/crash-reports`).

## GET /v1/keys

Public, no authentication. Returns the signed key set an installation uses to
verify licences.

- `GET /v1/keys` returns the latest signed key set (an envelope with
  `format`, `key_id`, `payload`, `signature`). `Cache-Control: public, max-age=300`.
  `503 no_key_set` if no set has been published yet.
- `GET /v1/keys?since=<issued_at>` returns `{ "keySets": [envelope, ...] }` with
  every set whose `issued_at` is later than `since`, oldest first, at most 50.
  `since` must be an ISO 8601 UTC timestamp ending in `Z`; anything else is
  `400 invalid_since`. Error responses carry `Cache-Control: no-store`.

### Walking the chain of trust

An installation never trusts a key set because of where it came from, only because
the set it already trusts vouches for it (`acceptKeySet`). A set is signed by a key
that is open-ended in the previously trusted set, so sets must be accepted in order.

Clients therefore:

1. Keep the trusted set (including its `issued_at`) next to the licence memory.
2. When a licence fails with `unknown_key` (the licence was signed by a key the
   trusted set does not list), call `GET /v1/keys?since=<trusted issued_at>`.
3. Feed the returned sets to `acceptKeySet` one by one, oldest first, replacing the
   trusted set after each acceptance. Stop and keep the old trust if one is rejected.
4. If the page held 50 sets, repeat from the newest accepted `issued_at`.
5. Re-evaluate the licence against the new trusted set.

Do not skip ahead to the latest set: it is signed by a key the client may not yet
trust. A key missing from an accepted set is revoked.

### Pinning the root set

> **Pin the bare form `{ "issued_at": <payload.issued_at>, "keys": <payload.keys> }` taken from
> the current set. It is valid on every build and is the safe choice.**
>
> After the first rotation or revoke, an older parser rejects the signed envelope from
> `GET /v1/keys`: it verifies the pasted envelope against its own keys, but the latest set is
> signed by the previous key, which the same set lists with a non-null `active_until`, so it
> answers `unknown_key` (POS gateway: `no_trusted_keys`; hotel API: does not start).
>
> - Hotel API (`HOTEL_ROOT_KEYSET`) and hub (`HUB_ROOT_KEYSET`): since commit `17a41b2`
>   (19 Dec 2026) both the envelope and the bare form are accepted. A hotel build from before
>   19 Dec 2026 needs the bare form.
> - POS gateway (`CENTRAL_ADMIN_ROOT_KEYSET`): not confirmed whether it is fixed. Use the bare
>   form until it is.
>
> Steps and commands: [production-deploy-plan.md](production-deploy-plan.md), section 8,
> "Pinning a gateway after a rotation".

## Signed requests

After activation (`POST /v1/installations/activate`, which binds the installation's
Ed25519 public key) every call to `/v1/license`, `/v1/heartbeat`, `/v1/releases/target`
and `/v1/crash-reports` is authenticated by a signature made with the installation's private key. There is
no session and no token.

### Headers

| Header              | Value                                                                         |
| ------------------- | ----------------------------------------------------------------------------- |
| `X-Installation-Id` | The installation's UUID (returned by activation).                             |
| `X-Timestamp`       | The client's current time, ISO 8601 UTC ending in `Z`, e.g. `2026-10-10T10:00:00.000Z`. Fractional seconds optional; offsets such as `+02:00` are refused. |
| `X-Nonce`           | 16 to 64 characters from `A-Z a-z 0-9 - _` (base64url). Fresh random value per request, never reused. |
| `X-Signature`       | base64url (no padding) Ed25519 signature, 64 bytes, over the UTF-8 bytes of the canonical request string below. |

### Canonical request string

Five lines joined by a single `\n` (LF), no trailing newline:

```
METHOD
pathWithQuery
timestamp
nonce
sha256HexOfBody
```

- `METHOD`: upper-case HTTP method (`GET`, `POST`).
- `pathWithQuery`: the request target exactly as it is sent on the wire: path
  plus `?query` if there is one, byte for byte, no normalisation, no scheme or
  host (`/v1/license`, `/v1/heartbeat`, `/v1/license?x=1`). The server uses
  Express `req.originalUrl`, so a reverse proxy must not rewrite the path or
  reorder the query.
- `timestamp` and `nonce`: the header values verbatim.
- `sha256HexOfBody`: lower-case hex SHA-256 of the raw body bytes exactly as sent.
  A request without a body hashes the empty string:
  `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`. Sign the
  bytes you put on the wire, not a re-serialisation of an object. Only bodies
  with content type `application/json` or `application/x-www-form-urlencoded`
  are hashed, and they are hashed after `Content-Encoding` decoding (the
  decoded bytes, not the compressed ones); any other body is not captured, so
  it hashes as empty.

Reference implementation (Node):

```ts
import { createHash, createPrivateKey, sign } from 'node:crypto';

function signRequest(method, pathWithQuery, timestamp, nonce, body /* Buffer */, privateKeyPem) {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const canonical = [method.toUpperCase(), pathWithQuery, timestamp, nonce, bodyHash].join('\n');
  return sign(null, Buffer.from(canonical, 'utf8'), createPrivateKey(privateKeyPem)).toString('base64url');
}
```

### What the server checks, in order

1. All four headers are present and well formed, and the installation exists.
2. The installation is `active`. `pending` or unknown is rejected as unauthenticated.
3. `|server time - X-Timestamp| <= 300 s` (either direction). A client whose clock
   is more than five minutes off cannot call the API: fix the clock.
4. The signature verifies against the installation's public key.
5. Only then is the nonce recorded (`INSERT ... ON CONFLICT DO NOTHING`). A nonce
   already seen for this installation is a replay. Nonces are kept 15 minutes,
   longer than the 10 minutes (twice the skew) a captured request stays replayable,
   then deleted by the worker.

Because the nonce is stored only after the signature verifies, a request that was
rejected earlier (for example for a stale timestamp) did not consume its nonce.
Use a fresh nonce for every attempt anyway, including retries.

### Errors

Every error is JSON `{ "code": "...", "message": "..." }` (message in Serbian) with
`Cache-Control: no-store`.

| Status | `code`                    | Meaning                                                                 |
| ------ | ------------------------- | ----------------------------------------------------------------------- |
| 401    | `request_unauthenticated` | Missing or malformed header, unknown or pending installation, timestamp outside the window, bad signature, or replayed nonce. Deliberately one code and one message for all of them; the server logs the specific reason. |
| 403    | `installation_revoked`    | The installation was revoked. Sent only to a request with a valid signature. |
| 404    | `license_not_found`       | `GET /v1/license` and no licence has been issued for the installation yet. |
| 422    | `validation_error` / `unknown_field` / `invalid_timestamp` / `product_mismatch` / `seq_out_of_range` | The body of `POST /v1/heartbeat` or `POST /v1/crash-reports` is invalid; see those sections. |
| 429    | `rate_limited`            | Over the per-minute limit of the route (see each section). |

### Example

```
GET /v1/license HTTP/1.1
X-Installation-Id: 6f0c1a3e-5b7d-4c64-9a52-1d7c7f1e0b11
X-Timestamp: 2026-10-10T10:00:00.000Z
X-Nonce: q3Zk0v8mXn2LrT5aYb7HcA
X-Signature: <86 base64url characters>
```

The signed string for this request is (the last line is the empty-body hash):

```
GET
/v1/license
2026-10-10T10:00:00.000Z
q3Zk0v8mXn2LrT5aYb7HcA
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

## GET /v1/license

Returns the installation's latest licence envelope (`format`, `key_id`, `payload`,
`signature`), the same shape activation returns, ready for `evaluateLicense`.
It never returns another installation's licence.

- **On-demand renewal.** If the subscription is `trial`, `active` or `past_due`,
  the licence has less than half of a full lease left (`valid_until - now < span / 2`, or it has
  already run out, where `span` is the longest lease the issuer can grant the product:
  `min(lease_days, 90 days - grace_days)`) and a new licence would actually run longer (the paid
  period does not end at or before the current `valid_until`), the server first
  issues a new revision and returns that one. Parallel requests produce one new
  revision, not one each. `suspended` and `cancelled` subscriptions never earn a
  renewal by the clock.
- **Hourly re-sign (fresh `issued_at`).** A licence whose `issued_at` is at least one hour old
  (`LICENSE_FRESHNESS_MS`, 3 600 000 ms) is re-signed on `GET /v1/license`, so a client whose
  clock ran ahead can recover through the kit's `acceptTrustedTime` without waiting for a
  rights change. The new revision has a new `issued_at` and exactly the previous `valid_until`
  and `grace_until` (the issuer is called with `notLaterThan = previous valid_until`), so it
  never extends rights; the term only grows through the on-demand renewal above or after the
  subscription changes. It does not happen for `suspended`/`cancelled` licences that already
  say so, for a licence that locks (past grace on a product that is not `safe_mode`), or on the
  heartbeat. It writes no audit event and no outbox event. Parallel requests produce one
  revision. Each such re-sign is a new row: at most 24 per installation per day (about 8 760 per
  year, roughly 10 to 20 MB), when the client polls hourly. The admin installation view folds
  them into a counter on the revision they follow. Retention of old revisions is not
  implemented yet (proposed: keep the last N).
- **Status change.** If the subscription's status differs from the one in the stored
  licence (suspended or cancelled after the last issue, or paid again), the server
  issues a new signed revision first, whatever the lease says, and returns it: a
  suspended installation sees the lapsed licence on its next fetch, not when the
  outbox worker gets to it. A stored `suspended` or `cancelled` licence of a
  `hard_lock` product that still lists modules (signed before the lapsed-licence
  rule below) is replaced the same way. If that issue fails, the old licence comes
  back with `X-License-Refresh-Error` (see below). A status change is never held back
  by a lease failure, and is paused for 60 seconds only after repeated failures of
  the same kind, as described under "Honest failure".
- **Lapsed licences carry no rights.** A licence issued for a `suspended` or
  `cancelled` subscription, or after the subscription's grace has ended, has
  `modules: []` and `limits: {}` unless the product's expiry mode (a per-product
  setting) is `safe_mode`. Products in `safe_mode` keep their modules and limits,
  because safe mode reads them (only if the catalogue has drifted is a suspended
  or cancelled `safe_mode` licence issued with empty rights). A licence that only runs out
  by the clock after it was issued still lists its modules, so always run
  `evaluateLicense`; the verifier is the authority. The resolver then answers
  `module_not_licensed` for the empty list, not `expired_hard_lock`.
- **Honest failure.** If a renewal was due but could not be issued (for example no
  usable signing key, or the subscription's stored rights no longer compute), the
  response is still `200` with the last licence and a header
  `X-License-Refresh-Error: <code>`. The installation keeps working on that
  licence and may log or surface the code; it must not read the 200 as a renewal.
  Compare `payload.revision` to know whether you got a new one. After a failed
  lease renewal (the clock, not a status change) the server does not try again for
  that installation for 60 seconds (per process, in memory): within that minute the
  same licence and the same error code come back at once. A failed status renewal
  that does not lock the installation (the subscription is `trial`, `active` or
  `past_due`) is retried once; only after it failed twice within five minutes with
  the same code for the same subscription status are further calls held back for 60
  seconds. A renewal whose result is a lock (`suspended` or `cancelled`) is never
  held back: it is attempted on every call until it succeeds, so a lock is never
  delayed, at the price of one transaction per call while the cause persists. A new
  subscription status, or nothing being due any more, ends the pause at once. A revision conflict, a
  database error or any other unexpected failure is not remembered; an unexpected
  failure is still a `500`.
  A refresh that locks (a suspend or cancel, or a subscription past its grace) is
  never paused, so while its cause lasts (for example `no_signing_key`) every GET
  and heartbeat of that installation opens one transaction with the shared
  key-rotation advisory lock. That is intended: delaying a lock is worse than the
  load, and the load is bounded by the installation's own request rate. What
  reports it: each failure is logged as a warning ("Licence refresh for installation
  ... failed: <code>") and answered with `X-License-Refresh-Error`. The Telegram
  alerts of `docs/alerts.md` catch it only indirectly: the stuck-outbox alert fires
  when a `subscription.changed` event for the same subscription cannot be issued
  either (10 failed attempts by default). A failure that exists only on the
  installation's own GET or heartbeat, with no outbox event waiting, raises no
  alert. That is a known limitation.
- **Caching.** `ETag: "<revision>"` and `Cache-Control: private, no-cache`. Send
  `If-None-Match: "<revision>"` to avoid the download: if it equals the current
  revision (after any renewal above) the answer is `304` with no body. A client
  holding revision 3 whose lease is running out therefore receives revision 4
  rather than `304`. Weak (`W/"3"`) and listed validators are accepted. Because of the hourly
  re-sign, a client that polls more than an hour after the last signature gets a new revision
  (same rights, new `issued_at`) instead of `304`.
- `404 license_not_found` if no licence exists yet.

## POST /v1/heartbeat

Signed. `Content-Type: application/json`. Only `version` is required, so a gateway
that sends just `{ "version": "1.4.2" }` keeps working unchanged. Every other field
is optional; a field that is not sent leaves the stored value as it was.

```json
{
  "version": "1.4.2",
  "protocolVersion": 3,
  "uptimeSec": 86400,
  "services": { "api": "ok", "printer": "degraded" },
  "lastBackupAt": "2026-12-07T01:00:00Z",
  "errorCount": 2,
  "seq": 118,
  "updateResult": { "status": "failed", "version": "1.5.0", "reason": "health check timeout", "at": "2026-12-07T02:10:00Z" },
  "metrics": { "orders_open": 4 }
}
```

| Field             | Rule                                                                                   |
| ----------------- | -------------------------------------------------------------------------------------- |
| `version`         | Text, 1 to 64 characters. Required.                                                    |
| `protocolVersion` | Integer, 1 to 1000000. The wire protocol the installation speaks.                      |
| `uptimeSec`       | Integer, 0 to 315360000.                                                               |
| `services`        | Object with at most 20 keys. A key is lower-case, starts with a letter and may contain letters, digits, `_`, `.` and `-` (at most 64 characters). A value is `ok`, `degraded` or `down`. |
| `lastBackupAt`    | ISO 8601 time with an offset (`Z` or `+02:00`), at most 5 minutes in the future.       |
| `errorCount`      | Integer, at least 0. A value above 1000000 is stored as 1000000 (clamped, still `200`), so a counter that keeps climbing while the gateway waits for a `200` cannot lock itself out. |
| `seq`             | Optional integer, at least 0: the client's own heartbeat counter, rising with each beat it means to count. The server keeps the highest `seq` accepted per installation. A beat with `seq` at or below that value is a repeat (for example a resend after a lost answer): it gets the same `200` answer as a normal beat, but its values are not applied and no history row is added, so `errorCount` and the daily summary are not counted twice; only the time of the last heartbeat moves. Without `seq` every beat is stored, as before. A `seq` that is not an integer of at least 0 is ignored, and the beat is stored as one without `seq`. Activation (including a reinstall that activates again) resets the stored `seq`, so a client may count from 1 again. A `seq` more than 1,000,000 above the stored value (or above 1,000,000 on the first counted beat) is refused with `422` and code `seq_out_of_range`, so one bad value cannot freeze the installation. After a restart without re-activation the client must not go back below its last acknowledged `seq`. |
| `updateResult`    | Object `{ status, at, version?, reason? }`. `status` is `succeeded`, `failed`, `rolled_back` or `skipped`; `at` follows the `lastBackupAt` rule; `version` is 1 to 64 characters, `reason` 1 to 500. Any other key is `422 unknown_field`. A `version` or `reason` that is too long or contains a NUL character is left out of the stored result and counted in `metricsDropped`; the heartbeat is still `200`. |
| `metrics`         | Object of product metrics, see below.                                                  |

Any top-level field outside this table is `422 unknown_field`; nothing is stored.
A value outside its limits is `422 validation_error`; a timestamp that is not ISO 8601
with an offset, or lies more than 5 minutes ahead, is `422 invalid_timestamp`.

**Metrics.** A product declares its metrics in the `metric_types` of its newest published
manifest (`{ key, name, type, unit?, warnAbove?, warnBelow? }`, `type` is `number`, `string` or
`boolean`; a manifest stored before `type` existed reads as `number`). The server keeps a
metric only when its key is declared and its value has the declared type (a `number` must be
finite). Every other key is dropped and counted in `metricsDropped`. Liveness comes first:
an unknown, mistyped, too large (over 4096 bytes of JSON) or too many (over 50 keys)
metrics object never fails the heartbeat. In the last two cases `metrics` is stored empty and
every key counts as dropped. A product with no manifest declares no metrics, so all are
dropped. Only a `metrics` value that is not an object is `422`.

What is stored: the installation row takes `version`, the time of the call, and every
of `protocolVersion`, `lastBackupAt` and `updateResult` that was sent. Each accepted heartbeat
also adds one row of history (all fields, `metrics` and `metricsDropped`). Operators read
that history in the admin API; the server keeps raw rows 90 days and a per-day summary
(UTC days) for 2 years. A heartbeat does not mark the installation as recovered by itself:
the worker does that within a minute.

Response `200`, `Cache-Control: no-store`:

```json
{
  "serverTime": "2026-12-07T02:15:00.000Z",
  "latestRevision": 7,
  "releaseChannel": "stable",
  "target": null,
  "metricsDropped": 0
}
```

- `serverTime` lets a client detect its own clock drift before the five-minute window rejects it.
- `latestRevision` is the highest licence revision issued for the installation, or `null`.
  When it is higher than the revision the client holds, call `GET /v1/license`.
  If the subscription's status changed since the last licence, the heartbeat issues
  that licence first (status check only, never the lease check), so the number is
  already the higher one. If that issuing fails (any error, a business rule or not), the
  heartbeat still answers `200` with the revision it has, and it does **not** send
  `X-License-Refresh-Error` (only `GET /v1/license` does): the client gets no signal.
  The server logs the error name only; the stuck-licence alert and the outbox are what catch it.
  The re-issue takes the shared key-rotation advisory lock, so a heartbeat that needs one
  waits while a key rotation is running (a rotation is a short transaction, normally well
  under a second). The server sets no lock timeout of its own: the client simply sees a slow
  response and should keep its usual request timeout and retry on the next beat. A heartbeat
  with no status change does not touch the lock.
- `releaseChannel` is `stable` or `beta`. Only an operator changes it.
- `target` is `null` or the same object `GET /v1/releases/target` returns, decided by
  the same rules (next section). A `protocolVersion` sent in this very heartbeat counts.
- `metricsDropped` is the number of optional values not stored: metric keys, string metrics containing NUL, and an `updateResult` `version` or `reason` that was too long or contained NUL.
- Optional telemetry never fails a heartbeat for size or content. Only `version` (required, 1 to 64 characters, no NUL), an unknown top-level field and a malformed field of the wrong type or range stay `422`.

Errors: `403 installation_revoked` (the installation was revoked, nothing is stored),
`422` as above, `429 rate_limited`. All signed-request errors apply too.
The limit is 120 requests per minute per installation, one bucket shared with
`GET /v1/license` and `GET /v1/releases/target`, plus a 600 per minute backstop per address.

An older server answers `422 unknown_field` to the fields above, so an installation should
send them only to a centre that has been updated; a client ignoring response fields it does
not know is safe against the newer centre.

## GET /v1/releases/target

Signed, no body. Answers which release this installation should move to, if any.
Response `200`, `Cache-Control: no-store`:

```json
{
  "releaseChannel": "stable",
  "target": {
    "version": "1.5.0",
    "channel": "stable",
    "artifacts": [{ "name": "site-gateway", "ref": "https://example.test/bundle.zip", "digest": "sha256:<64 hex characters>" }],
    "protocolMin": 2,
    "protocolMax": 3,
    "notes": "Release notes text."
  }
}
```

`target` is `null` when there is nothing to do. The server picks the target like this:

1. A target an operator set for this installation wins. Otherwise the target set for the
   product and the installation's `releaseChannel`. If neither exists, `target` is `null`.
2. The target has an update window: local start and end time (`HH:MM`) in an IANA time zone,
   start inclusive and end exclusive, wrapping over midnight when start is later than end.
   Outside the window `target` is `null`. No window means any time. A window is at least 10 minutes wide (an operator cannot set a shorter one), because a gateway beats every 5 minutes and could miss it every night.
3. If the installation has reported a `protocolVersion` and it lies outside
   `protocolMin` to `protocolMax`, `target` is `null`. An installation that has never
   reported one is not held back.

A target chosen for one installation is not replaced by the channel target when it is
withheld by rule 2 or 3. The installation downloads the `artifacts` itself and checks each
`digest` (`sha256:` followed by 64 lower-case hex characters); the centre never calls an
installation. Report the outcome in the next heartbeat's `updateResult`.

Errors and throttle: as for the heartbeat (`403 installation_revoked`, `429 rate_limited`,
signed-request errors).

## POST /v1/crash-reports

Signed. An installation reports a crash. Body:

```json
{
  "product": "pos",
  "version": "1.4.2",
  "occurredAt": "2026-12-07T02:10:00Z",
  "message": "Unhandled rejection in print queue",
  "stack": "Error: ...",
  "context": { "module": "printer" },
  "reportId": "5f0c7f0e-3b1c-4c8e-9d58-6f1d2a7b9c11"
}
```

| Field        | Rule                                                                            |
| ------------ | ------------------------------------------------------------------------------- |
| `product`    | Text, 1 to 64 characters, and it must equal the key of the installation's product. |
| `version`    | Text, 1 to 64 characters.                                                       |
| `occurredAt` | ISO 8601 time with an offset, at most 5 minutes in the future.                  |
| `message`    | Text, 1 to 2000 characters.                                                     |
| `stack`      | Optional text, up to 32000 characters.                                          |
| `context`    | Optional JSON object (default `{}`), nested at most 64 levels deep. Before it is stored, the value of every key whose name contains `token`, `secret`, `password`, `authorization`, `api_key`, `apikey`, `cookie`, `session`, `private_key` or `privatekey` (any case, at any depth) is replaced by `[redacted]`; the keys stay. |
| `reportId`   | Optional UUID chosen by the client, once per crash and kept for every resend. Unique per installation: a report with a `reportId` already stored for that installation answers the same `202` and the same `id`, and stores nothing. Without `reportId` every report is stored. A malformed value is `422 validation_error`. |

Response `202`: `{ "id": "<uuid>" }`. The report is stored and shown to operators; it is
kept 90 days.

| Status | `code`                                  | Meaning                                                         |
| ------ | --------------------------------------- | --------------------------------------------------------------- |
| 413    | `payload_too_large`                     | The raw body is over 65536 bytes (checked before anything else). |
| 422    | `unknown_field`                         | A field outside the table.                                      |
| 422    | `validation_error`                      | A missing or over-long field, a `context` that is not an object or is nested deeper than 64 levels, a `reportId` that is not a UUID, or a NUL character in the text. |
| 422    | `invalid_timestamp`                     | `occurredAt` is not ISO 8601 with an offset, or lies in the future. |
| 422    | `product_mismatch`                      | `product` is not the installation's product.                    |
| 429    | `rate_limited`                          | More than 30 reports per minute from one installation, or the 600 per minute address backstop it shares with the heartbeat. |

A crash loop therefore cannot starve the heartbeat: reports have their own per-installation bucket.

## POST /v1/installations/activate

The first call of a new installation. It carries no signature: the one-time activation code
the operator (or the product, for its own client) obtained is the credential.

Body: `{ "code": "<activation code>", "publicKey": "<Ed25519 public key>" }`. `publicKey` is
the canonical base64url (no padding) text of exactly 32 bytes; the installation keeps the private key.
Unknown fields are `422 unknown_field`.

Response `200`:

```json
{ "installationId": "<uuid>", "license": { "format": "...", "key_id": "...", "payload": {}, "signature": "..." }, "keySet": { "format": "...", "key_id": "...", "payload": {}, "signature": "..." } }
```

`license` is the first licence envelope (see `GET /v1/license`) and `keySet` the latest signed key set
(see `GET /v1/keys`), so the installation can verify the licence at once. Everything runs in one
transaction: when issuing fails, the code is not used up.

A lost response can be retried: the same code with the same `publicKey` that is already bound to
the installation returns `200` with the stored latest licence and the current key set, as long as
the code has not expired (72 h from creation), the installation is still `active` and the
subscription is trial or active. Nothing is
written, no revision is issued, and the retry is logged (installation id and IP). A suspended or
cancelled subscription, a revoked installation, any other key or an expired code answers
`409 activation_code_used`.

| Status | `code`                  | Meaning                                                                 |
| ------ | ----------------------- | ----------------------------------------------------------------------- |
| 404    | `activation_code_unknown` | No such code.                                                         |
| 409    | `activation_code_used`  | The code was used (with another key than the bound one) or has expired (one answer for both). |
| 409    | `subscription_not_live` | The subscription is no longer trial or active, or its current period has ended (even while the status still reads `active`); the code is not spent and works once the subscription is live again. |
| 409    | `installation_not_pending` | The installation was revoked or already activated.                  |
| 409    | `installation_busy`     | A rare lock conflict with a parallel change; retry.                     |
| 422    | `invalid_public_key` / `validation_error` / `unknown_field` | The body is invalid.      |
| 429    | `rate_limited`          | More than 10 attempts per minute from one address.                      |

### Lapsed periods and grace

Activation, creating an installation and issuing an owner invite are refused with
`409 subscription_not_live` as soon as the subscription's period has ended
(`current_period_end` in the past) or its `cancel_at` has arrived, for trial and active
subscriptions alike, even before the expiry sweep has moved the status off `active`.
This is on purpose: the grace period keeps installations that are already running
licensed, it does not let a new one start. Installations that are already active are not
affected and keep working through grace. To get a new installation or activation going
again, the client has to pay (the renewed period lifts the refusal) or support has to
extend the period. A refused activation does not spend the code, and a refused owner-invite
claim does not count a failed attempt.

The order of the checks is not the same in both flows. Activation claims the code first
and reads the subscription after it, so a used or expired code answers
`activation_code_used` even on a lapsed subscription. The owner invite reads the
subscription period first and the code after it, so a lapsed subscription answers
`subscription_not_live` whatever the code. Both refusals spend nothing.

### Lapsed installations

Decision, 21.12.2026: `POST /v1/heartbeat` and `GET /v1/license` answer 200 for an
installation whose subscription is suspended, cancelled or expired. Only a revoked
installation gets 403 `installation_revoked`. A heartbeat is telemetry and liveness, so
refusing it would blind the fleet view exactly when an operator needs it. The status
travels in the licence (`subscription_status`, empty `modules` and `limits` for
`hard_lock` products), and the verifier on the installation locks access from there.
