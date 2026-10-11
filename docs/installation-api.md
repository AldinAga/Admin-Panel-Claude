# Installation API

Public and installation-facing endpoints of the Admin Panel: the public key sets
(`GET /v1/keys`), activation, and the signed-request endpoints a running
installation uses (`GET /v1/license`, `POST /v1/heartbeat`).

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

## Signed requests

After activation (`POST /v1/installations/activate`, which binds the installation's
Ed25519 public key) every call to `/v1/license` and `/v1/heartbeat` is
authenticated by a signature made with the installation's private key. There is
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
| 422    | `validation_error` / `unknown_field` | `POST /v1/heartbeat` body is invalid.                 |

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
  the licence has less than half of its own span left (`valid_until - now < (valid_until - issued_at) / 2`,
  or it has already run out) and a new licence would actually run longer (the paid
  period does not end at or before the current `valid_until`), the server first
  issues a new revision and returns that one. Parallel requests produce one new
  revision, not one each. `suspended` and `cancelled` subscriptions are never
  renewed; they get their last licence back unchanged.
- **Honest failure.** If a renewal was due but could not be issued (for example no
  usable signing key, or the subscription's stored rights no longer compute), the
  response is still `200` with the last licence and a header
  `X-License-Refresh-Error: <code>`. The installation keeps working on that
  licence and may log or surface the code; it must not read the 200 as a renewal.
  Compare `payload.revision` to know whether you got a new one.
- **Caching.** `ETag: "<revision>"` and `Cache-Control: private, no-cache`. Send
  `If-None-Match: "<revision>"` to avoid the download: if it equals the current
  revision (after any renewal above) the answer is `304` with no body. A client
  holding revision 3 whose lease is running out therefore receives revision 4
  rather than `304`. Weak (`W/"3"`) and listed validators are accepted.
- `404 license_not_found` if no licence exists yet.

## POST /v1/heartbeat

Body: `{ "version": "<string, 1-64 characters>" }`, `Content-Type: application/json`.
Unknown fields are rejected with `422 unknown_field`. The server stores the version
and the time of the call.

Response `200`:

```json
{ "serverTime": "2026-10-10T10:00:00.123Z", "latestRevision": 4 }
```

`latestRevision` is the highest licence revision issued for the installation, or
`null` if there is none. A client can compare it with the revision it holds and
call `GET /v1/license` when it is higher. `serverTime` lets a client detect its own
clock drift before the five-minute window rejects it. `403 installation_revoked`
if the installation was revoked.
