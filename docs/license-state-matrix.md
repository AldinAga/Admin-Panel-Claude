# Licence state matrix

What every consumer of a licence gets for one subscription in each state. Each
cell names the test that proves it (key below); a cell marked **not covered** has
no test yet. Time is moved by writing `current_period_end` directly, never by
waiting. Product defaults used throughout: grace 7 days, expiry mode `hard_lock`.

Consumers:

- **Check**: `POST /v1/licenses/check` (hosted services, service token). Answer = legacy unsigned fields plus `signed`, an envelope signed by the active key.
- **GET licence**: `GET /v1/license` (an installation, signed request). Returns the licence document; the verifier (`evaluateLicense`) and the access resolver decide what the product may do.
- **Heartbeat**: `POST /v1/heartbeat`.
- **Activation**: `POST /v1/products/:key/installations` (hosted request) or `POST /admin/v1/subscriptions/:id/installations` (operator), then `POST /v1/installations/activate`.
- **Issuance**: `issueLicense`, called by activation, by `GET /v1/license` when a lease is due or the subscription status differs from the stored licence (and by the heartbeat on the status difference), and by the outbox worker on `subscription.changed`.

"Verifier" columns are what `evaluateLicense` says at the time of the request; "locked" means access is refused: a lapsed `hard_lock` licence lists no modules, so the resolver answers `module_not_licensed` (F3, fixed in PR #61; before that it answered `expired_hard_lock`).

## The matrix

| State (subscription) | Check (HTTP / result / modules+limits / signed) | GET licence (HTTP / document / verifier) | Heartbeat | Activation (create + activate) | Issuance (issuer, outbox) |
|---|---|---|---|---|---|
| **active**, period running | 200 / `active`, `subscription_status: active` / modules `kds,pos`, limits `installations:1, sms:100` / signed, verifies. T1 | 200 / revision 1, modules present / VALID, not locked. T2 | 200, `latestRevision` 1. T2 | create 201, activate 200, licence VALID. T3 | issued; outbox renews it. T4, T5 |
| **trial**, period running | 200 / `active`, `subscription_status: trial` / modules and limits / signed. T1 | 200 / as active / VALID. T2 | 200. T2 | create 201 and activate 200. T6 | issued, status copied. T7 |
| **active, period ended, inside grace** | 200 / `active` (dates `current_period_end`, `grace_until` reported) / modules and limits / signed. T1, T8 | 200 / not re-issued (licence already ends at period end), modules present / GRACE, still allowed (`grace`). T2 | 200. T2 | create **201**, activate **200**, licence GRACE (F2). T9 | issued **already lapsed**, warning logged, not refused. T9, T2 |
| **past_due, inside grace** | 200 / `active`, `subscription_status: past_due` / modules and limits / signed. T1, T10 | 200 / modules present / GRACE, allowed. T2 | 200. T2 | create 409 `subscription_not_live`; activate 409 `subscription_not_live`, code not spent. T12, T13 | issued, status copied. T7 |
| **past_due or active, past grace** | 200 / `expired`, `subscription_status: null` / modules `[]`, limits `{}` / signed, dates reported. T1, T14 | 200 / last licence; one issued past grace lists `modules: []`, `limits: {}` (F3 fixed) / EXPIRED, **locked** (`module_not_licensed`). T2 | 200. T2 | past_due: as above, 409. status `active` past grace: create **201**, activate **200**, licence EXPIRED (F2). T9, T12, T13 | issued already expired, with empty modules and limits for `hard_lock` (worker: past_due; issuer: warning). T9, T15, T34 |
| **lapsed, then paid again** | not covered (the hosted answer follows the row, see the `active` row) | next GET issues revision 2 / VALID (past_due past grace, T16); suspended then paid again: next GET issues the next revision / VALID (T33) | heartbeat issues it too on the status change (T33) | not applicable | refresh issues the new revision. T16 |
| **suspended** | 200 / `suspended` (also when the period is lapsed) / modules `[]`, limits `{}` / signed, no dates. T1, T17, T18 | The first GET after the change: 200 / revision 2 issued on the spot (the stored licence says `active`, the subscription says `suspended`), `subscription_status: suspended`, `modules: []`, `limits: {}` / EXPIRED, **locked** (`module_not_licensed`), even with a running period; a repeat GET issues nothing (F1 fixed). T33, T2. A licence that already says suspended is never re-issued by the lease clock. T19 | 200; after a status change it issues that licence first and returns the higher `latestRevision`. T2, T33 | create 409 `subscription_not_live`; activate 409 `subscription_not_live`. T12, T13 | issued, status copied, empty modules and limits for `hard_lock` (verifier EXPIRED), also when the catalogue has drifted. T20, T15, T34 |
| **cancelled** | 200 / `none` (the same answer as a client that never subscribed) / modules `[]`, limits `{}` / signed. T1, T21 | The first GET after the change: 200 / revision 2 issued on the spot, `subscription_status: cancelled`, `modules: []`, `limits: {}` / EXPIRED, **locked** (`module_not_licensed`) (F1 fixed). T33, T2, T19 | 200; as for suspended. T2, T33 | create 409; activate 409. T12, T13 | issued, status copied, empty modules and limits for `hard_lock`. T20, T15, T34 |
| **revoked installation** | 200 / `none` for a revoked installation id, whatever the subscription state / `[]` / signed. T17, T22 | **403 `installation_revoked`**, no licence. 401 for a bad signature. T23 | **403**, nothing stored. T24 | pending installation revoked: activate 409 `installation_not_pending`. T25 | `issueLicense` refuses: 409 `installation_not_active`. Outbox skips it. T26, T27 |
| **no subscription** (unknown client, or only another product) | 200 / `none` / `[]` / signed. T28 | not applicable: an installation always belongs to a subscription | not applicable | hosted request: 404 `client_not_found`. T29 | not applicable |
| **activation code**: used, expired, unknown | n/a | n/a | n/a | used or expired: 409 `activation_code_used` (same body, whatever the subscription state); unknown: 404 `activation_code_unknown`. T30, T31, T32 | none issued |

## Findings

**F1. A suspended or cancelled subscription kept a fully working licence on the installation until the outbox worker issued the next one. Fixed.** `GET /v1/license` used to refresh only `trial`, `active` and `past_due` and to return the stored licence otherwise, so a licence issued while the subscription was live (`subscription_status: active`) kept the product unlocked until the worker processed `subscription.changed`, or until the old `valid_until` plus grace. Now `refreshDue` first compares the subscription's status with the one in the stored licence; when they differ it issues the next signed revision at once (the same `issueLicense`, never an unsigned answer), under the installation row lock, so parallel requests produce one revision. Loop-safe because the issued payload copies the status. This also ends the opposite delay (suspended, then paid again). The heartbeat runs the same check (status only, never the lease check) before it reads the highest revision, so the client sees a higher `latestRevision` and fetches. A stored `suspended` or `cancelled` licence of a non-`safe_mode` product that still lists modules (signed before F3) is stale too and is re-issued with none, which backfills every installation lazily on its first GET after deploy. If the issue fails, the old licence comes back with `X-License-Refresh-Error` (200). Pinned by T33; T19 pins that a licence that already says suspended is left alone. The outbox worker still issues on `subscription.changed`; it is now the faster path only when the installation has not called.

**F2. A lapsed subscription whose status is still `active` gets installations and activations.** Installation creation and activation check the status allow-list (`trial`, `active`) and never `current_period_end`. Until the expiry sweep (`apps/admin-worker/src/jobs/subscription-expiry.ts`) moves the row to `past_due`, a hosted request gives a 201 and an activation code, and the activation returns 200 with a licence that is already GRACE or EXPIRED. The product is not unlocked (the verifier locks it, the issuer logs a warning), but the code is spent and an installation slot is bound. Pinned by T9. Production code is unchanged in this change; whether creation and activation should also look at the period end is an owner decision.

**F3. The licence document of a suspended, cancelled or expired subscription still listed its modules and limits. Fixed in PR #61.** `issueLicense` now decides `lapsed` first: subscription status `suspended` or `cancelled`, or the issue time at or after `grace_until`. When lapsed and the product's expiry mode (`product.default_expiry_mode`, the manifest field, per product, no product names in the code) is `hard_lock`, the licence is signed with `modules: []` and `limits: {}`, and the stored rights are not computed (so a drifted catalogue no longer fails the issue with 422 for a suspended subscription). `safe_mode` products keep their modules and limits, because the safe-mode resolver reads them. Limit: a licence that lapses only by the clock after it was issued is already signed and still lists its modules; the verifier (`evaluateLicense`) stays the authority there. Consumers that read `modules` and `limits` with `[]` / `{}` fallbacks are unaffected; a consumer that matches on the resolver reason `expired_hard_lock` now sees `module_not_licensed` for such a licence. T2, T33 and T34 assert it.

**F4. `GET /v1/license` and the heartbeat never refuse a suspended, cancelled or lapsed installation.** Both answer 200; only a revoked installation gets 403. This is designed (the installation keeps the last licence and the verifier locks it) and is pinned by T2.

**F5. `past_due` is treated differently by the consumers.** Inside grace the hosted check says `active` and the licence is GRACE (allowed), but creating an installation or activating a code is refused with 409. Looks intentional (nothing new for a customer who owes money), noted so it stays a decision.

**F6. On the hosted check, `cancelled` and "never subscribed" are the same answer (`none`), and an `expired` answer has `subscription_status: null`** even though the row says `past_due` or `active`. Informational.

## Not covered

- Exact boundary instants (now equal to `valid_until`, `grace_until` or the check's `Date.now() > graceUntil`): the code reads the system clock and there is no injected clock, so the specs use periods safely on one side.
- The expiry sweep moving a row to `past_due` / `suspended` and the next API answer, end to end (the sweep has its own spec in `apps/admin-worker/src/jobs/subscription-expiry.spec.ts`; the API specs set the status directly).
- `safe_mode` products per state in the e2e matrix (the expiry-mode behaviour is proven in `license-issuance-contract.e2e-spec.ts`, `after expiry a %s licence resolves to ...`; that a lapsed `safe_mode` licence keeps its modules is T34).
- `If-None-Match` / 304 for a lapsed, suspended or cancelled installation; `clock_rollback` on the installation side.
- Several installations on one subscription across states; signing-key rotation per state.
- The hosted check for a drifted catalogue (`error`) combined with a lapsed period.

## Test key

Files are in `apps/admin-api/test/` unless noted. `M` = `license-state-matrix.e2e-spec.ts`, added with this matrix. `A` = `activation.e2e-spec.ts`, `H` = `hosted-api.e2e-spec.ts`, `HC` = `hosted-children.e2e-spec.ts`, `I` = `installation-api.e2e-spec.ts`, `HB` = `heartbeat.e2e-spec.ts`.

| Id | File and test name |
|---|---|
| T1 | M, `(a) POST /v1/licenses/check, hosted service` > `hosted check: <state>` (active, trial, active period ended inside grace, past_due inside grace, past_due past grace, active past grace, suspended running, suspended past grace, cancelled) |
| T2 | M, `(b) installation API: GET /v1/license and POST /v1/heartbeat` > `installation API: <state>` (same nine states; checks 200, revision 1, `subscription_status`, modules and limits (empty for the lapsed rows), verifier state, resolver outcome, no new licence row, heartbeat 200 with `latestRevision` 1) |
| T3 | A, `activates with the code, binds the key, and returns a licence a verifier rates VALID with the returned key set`; HC, `creates an on_prem installation on the client's live subscription and shows the code once` |
| T4 | `license-issuance-contract.e2e-spec.ts`, `is VALID inside valid_until and carries exactly the paid modules and limits` |
| T5 | `apps/admin-worker/src/process-outbox.spec.ts`, `a subscription.changed event for a ... subscription (period end ... days) still issues a licence; a verifier rates it ...` (running period, active row) |
| T6 | A, `a trial subscription is live`, `a trial subscription activates` |
| T7 | `apps/admin-api/src/licenses/license-issuer.spec.ts`, `copies a %s status as-is and still follows the dates` (trial, past_due) |
| T8 | H, `period ended but still inside grace (7 d, product default): still active, dates reported` |
| T9 | M, `(c) installation request and activation` > `a status=active subscription whose period ended (%s) still gets an installation and activates; the licence is rated %s` (inside grace, past grace) |
| T10 | H, `trial and past_due are active, suspended is suspended, cancelled is none` |
| T11 | I, `a %s subscription is refreshed` (trial, active, past_due: a due lease is renewed) |
| T12 | A, `a %s subscription gets no installation: 409 subscription_not_live` (past_due, suspended, cancelled); HC, `a suspended or past_due subscription -> 409 subscription_not_live; a cancelled-only client has no live subscription -> 409 too` |
| T13 | A, `a subscription that became %s after the code was issued refuses activation: 409 subscription_not_live, nothing spent or written` |
| T14 | H, `a %s subscription past period end + grace is expired with no modules or limits, and the dates` (trial, active, past_due); H, `an expired answer is signed and verifies, with no modules and the dates` |
| T15 | process-outbox.spec.ts (as T5), rows past_due past grace, suspended, cancelled |
| T16 | M, `(b) installation API ...` > `a lapsed subscription that is paid again gets a fresh licence on the next fetch, and is VALID` |
| T17 | M, `(a) ...` > `a suspended subscription answers suspended for its live installation, and none for a revoked one` |
| T18 | H, `an expired period does not hide behind suspended: suspended still answers suspended` |
| T19 | I, `a %s subscription whose licence already says so is not re-issued, however little lease is left` (suspended, cancelled) |
| T20 | license-issuer.spec.ts, `copies a %s subscription status, which the verifier reads as EXPIRED` (suspended, cancelled) |
| T21 | H, `trial and past_due are active, suspended is suspended, cancelled is none` |
| T22 | H, `binds an installation of this client, and answers none for anyone else's` (revoked part) |
| T23 | I, `a revoked installation with a valid signature is 403 installation_revoked`; `a revoked installation with a bad signature is 401, not 403 (status is not disclosed to a forger)` |
| T24 | I, `a revoked installation cannot send a heartbeat`; HB, `a revoked installation gets 403 and writes no row; another installation's row stays` |
| T25 | A, `an installation revoked while pending cannot be activated: 409 installation_not_pending, code and row unchanged` |
| T26 | license-issuer.spec.ts, `refuses a %s installation with 409 and writes nothing` (pending, revoked) |
| T27 | process-outbox.spec.ts, `reissues a licence for every ACTIVE installation of the subscription, and only those` |
| T28 | H, `a client with only another product's subscription -> none, never that product's data` |
| T29 | HC, `a client with only another product's subscription -> 404 client_not_found and nothing is created` |
| T30 | A, `a second attempt with the same code is 409 activation_code_used and changes nothing` |
| T31 | A, `an expired code is the same 409 with the same message as a used one, and its installation stays pending`; M, `an expired code on a suspended subscription is activation_code_used, not subscription_not_live` |
| T32 | A, `an unknown code is 404 activation_code_unknown` |
| T34 | license-issuer.spec.ts, the F3 tests: `copies a %s subscription status ...; a hard_lock licence lists no modules or limits`, `a %s safe_mode licence keeps its modules and limits`, `an active hard_lock licence issued past its grace lists no modules; inside grace it still does`, `a safe_mode licence issued past its grace keeps its modules`, `a drifted catalogue does not block issuing the licence of a suspended hard_lock subscription`; `license-issuance-contract.e2e-spec.ts`, `accepts a licence with empty modules and limits ... never bad_format` |
| T33 | M, `(b) installation API ...`: `a subscription %s AFTER the licence was issued: the FIRST GET returns revision 2, EXPIRED, without the outbox worker; a repeat GET issues nothing more` (suspended, cancelled); `two or three parallel GETs after a suspension create exactly one new revision`; `a heartbeat after a status change reports the higher latestRevision ...`; `a heartbeat never runs the lease check ...`; `a subscription suspended and then paid again ...`; `if the re-issue fails, GET and heartbeat still answer 200 ...`; `backfill: a stored suspended licence that still lists modules ...`; `a revoked installation still gets 403 ...` |

Notes on the key: in T2 the fixture sets the subscription status before issuing the licence, so the suspended and cancelled rows of T2 show a licence issued after the change; T33 is the real-order case (status changes after the issue). The outbox (issuance column) is proven in the worker spec (`process-outbox.spec.ts`, T5 and T15), not in an admin-api e2e spec, because the worker lives in `apps/admin-worker`. T11 is cited only to show that a due lease is renewed for live statuses.
