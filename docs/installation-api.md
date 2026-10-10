# Installation API

Public and installation-facing endpoints of the Admin Panel. Task 11 extends this
document with the licence endpoints.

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
