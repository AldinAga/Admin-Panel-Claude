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
- **Issuance**: `issueLicense`, called by activation, by `GET /v1/license` when a lease is due, and by the outbox worker on `subscription.changed`.

"Verifier" columns are what `evaluateLicense` says at the time of the request; "locked" means access is refused: a lapsed `hard_lock` licence lists no modules, so the resolver answers `module_not_licensed` (F3, fixed in PR #61; before that it answered `expired_hard_lock`).

## The matrix

| State (subscription) | Check (HTTP / result / modules+limits / signed) | GET licence (HTTP / document / verifier) | Heartbeat | Activation (create + activate) | Issuance (issuer, outbox) |
|---|---|---|---|---|---|
| **active**, period running | 200 / `active`, `subscription_status: active` / modules `kds,pos`, limits `installations:1, sms:100` / signed, verifies. T1 | 200 / revision 1, modules present / VALID, not locked. T2 | 200, `latestRevision` 1. T2 | create 201, activate 200, licence VALID. T3 | issued; outbox renews it. T4, T5 |
| **trial**, period running | 200 / `active`, `subscription_status: trial` / modules and limits / signed. T1 | 200 / as active / VALID. T2 | 200. T2 | create 201 and activate 200. T6 | issued, status copied. T7 |
| **active, period ended, inside grace** | 200 / `active` (dates `current_period_end`, `grace_until` reported) / modules and limits / signed. T1, T8 | 200 / not re-issued (licence already ends at period end), modules present / GRACE, still allowed (`grace`). T2 | 200. T2 | create **409** `subscription_not_live`; activate **409** `subscription_not_live`, code not spent; no grace for new installations (F2, closed). T9 | issued **already lapsed**, warning logged, not refused (an installation that already exists). T2 |
| **past_due, inside grace** | 200 / `active`, `subscription_status: past_due` / modules and limits / signed. T1, T10 | 200 / modules present / GRACE, allowed. T2 | 200. T2 | create 409 `subscription_not_live`; activate 409 `subscription_not_live`, code not spent. T12, T13 | issued, status copied. T7 |
| **past_due or active, past grace** | 200 / `expired`, `subscription_status: null` / modules `[]`, limits `{}` / signed, dates reported. T1, T14 | 200 / last licence; one issued past grace lists `modules: []`, `limits: {}` (F3 fixed) / EXPIRED, **locked** (`module_not_licensed`). T2 | 200. T2 | past_due: as above, 409. status `active` past grace: create **409**, activate **409**, code not spent (F2, closed). T9, T12, T13 | issued already expired, with empty modules and limits for `hard_lock` (worker: past_due; issuer: warning). T15, T34 |
| **lapsed, then paid again** | not covered (the hosted answer follows the row, see the `active` row) | next GET issues revision 2 / VALID. T16 | not covered | not applicable | refresh issues the new revision. T16 |
| **suspended** | 200 / `suspended` (also when the period is lapsed) / modules `[]`, limits `{}` / signed, no dates. T1, T17, T18 | **Before the worker re-issues: 200 / the old licence (`subscription_status: active`, modules present) / VALID, allowed (F1).** T33. After the worker re-issues: 200 / revision 2, `subscription_status: suspended`, `modules: []`, `limits: {}` (F3 fixed) / EXPIRED, **locked** (`module_not_licensed`), even with a running period. T33, T2, T19 (GET never refreshes a suspended subscription) | 200. T2 | create 409 `subscription_not_live`; activate 409 `subscription_not_live`. T12, T13 | issued, status copied, empty modules and limits for `hard_lock` (verifier EXPIRED), also when the catalogue has drifted. T20, T15, T34 |
| **cancelled** | 200 / `none` (the same answer as a client that never subscribed) / modules `[]`, limits `{}` / signed. T1, T21 | **Before the worker re-issues: 200 / the old licence (`subscription_status: active`) / VALID, allowed (F1).** T33. After: 200 / revision 2, `subscription_status: cancelled`, `modules: []`, `limits: {}` / EXPIRED, **locked** (`module_not_licensed`). T33, T2, T19 | 200. T2 | create 409; activate 409. T12, T13 | issued, status copied, empty modules and limits for `hard_lock`. T20, T15, T34 |
| **revoked installation** | 200 / `none` for a revoked installation id, whatever the subscription state / `[]` / signed. T17, T22 | **403 `installation_revoked`**, no licence. 401 for a bad signature. T23 | **403**, nothing stored. T24 | pending installation revoked: activate 409 `installation_not_pending`. T25 | `issueLicense` refuses: 409 `installation_not_active`. Outbox skips it. T26, T27 |
| **no subscription** (unknown client, or only another product) | 200 / `none` / `[]` / signed. T28 | not applicable: an installation always belongs to a subscription | not applicable | hosted request: 404 `client_not_found`. T29 | not applicable |
| **activation code**: used, expired, unknown | n/a | n/a | n/a | used or expired: 409 `activation_code_used` (same body, whatever the subscription state); unknown: 404 `activation_code_unknown`. T30, T31, T32 | none issued |

## Findings

**F1. A suspended or cancelled subscription keeps a fully working licence on the installation until the outbox worker issues the next one.** `GET /v1/license` only refreshes `trial`, `active` and `past_due`, and returns the last stored licence otherwise. A licence issued while the subscription was live says `subscription_status: active`, so for a suspension or cancellation the installation stays VALID and the product stays unlocked until the worker has processed `subscription.changed` (worker latency and backoff) or, if that never arrives, until the old licence's `valid_until` plus grace (up to the product's lease, 30 days by default, plus 7). The hosted check answers `suspended` or `none` immediately, so a hosted product is cut off sooner than an on-prem one. Pinned by T33 (GET returns revision 1 / VALID, then revision 2 / EXPIRED after the worker's issue step). Not a code defect by itself (a lease is meant to work offline), but it is the real revocation latency of an on-prem installation, and a failing or stuck outbox event (it retries hourly, forever) extends it.

**F2. (Closed.) A lapsed subscription whose status is still `active` used to get installations and activations.** Creation and activation checked only the status allow-list (`trial`, `active`). Until the expiry sweep (`apps/admin-worker/src/jobs/subscription-expiry.ts`) moved the row to `past_due`, a request got a 201 and an activation code, and the activation returned 200 with a licence that was already GRACE or EXPIRED, spending the code and binding an installation slot. Now creation, activation and the owner invite (issue and claim) also refuse when `current_period_end < now()` (database clock, strict, the sweep's own predicate for moving a `trial` or `active` row to `past_due`): 409 `subscription_not_live`, no grace for new installations. Activation runs the claim and the check in one transaction, so a refusal leaves the code unspent and the installation pending; the same code works once the period is extended. Pinned by T9. An installation that already exists keeps its licence behaviour (rows (a) and (b)).

**F3. The licence document of a suspended, cancelled or expired subscription still listed its modules and limits. Fixed in PR #61.** `issueLicense` now decides `lapsed` first: subscription status `suspended` or `cancelled`, or the issue time strictly after `grace_until` (the verifier says GRACE up to and including it). When lapsed and the product's expiry mode (the column `product.default_expiry_mode`, per product, no product names in the code) is anything but `safe_mode`, so an unknown value fails closed, the licence is signed with `modules: []` and `limits: {}`, and the stored rights are not computed (so a drifted catalogue no longer fails the issue with 422 for a suspended subscription). `safe_mode` products keep their modules and limits, because the safe-mode resolver reads them. For a suspended or cancelled `safe_mode` subscription the rights are still computed, since there is no stored grant to reuse without the catalogue; if the catalogue has drifted (422) the licence is issued anyway, with empty rights and a warning in the log, instead of failing. Past grace by the clock, `safe_mode` computes as before (a drifted catalogue still fails there). Limit: a licence that lapses only by the clock after it was issued is already signed and still lists its modules; the verifier (`evaluateLicense`) stays the authority there. Consumers that read `modules` and `limits` with `[]` / `{}` fallbacks are unaffected; a consumer that matches on the resolver reason `expired_hard_lock` now sees `module_not_licensed` for such a licence. T2, T33 and T34 assert it.

**F4. `GET /v1/license` and the heartbeat never refuse a suspended, cancelled or lapsed installation.** Both answer 200; only a revoked installation gets 403. This is designed (the installation keeps the last licence and the verifier locks it) and is pinned by T2.

**F5. `past_due` is treated differently by the consumers.** Inside grace the hosted check says `active` and the licence is GRACE (allowed), but creating an installation or activating a code is refused with 409. Looks intentional (nothing new for a customer who owes money), noted so it stays a decision.

**F6. On the hosted check, `cancelled` and "never subscribed" are the same answer (`none`), and an `expired` answer has `subscription_status: null`** even though the row says `past_due` or `active`. Informational.

## Not covered

- Exact boundary instants on the verifier, the hosted check and the API (now equal to `valid_until`, `grace_until` or the check's `Date.now() > graceUntil`): those read the system clock, so the specs use periods safely on one side. The one boundary that is pinned is the issuer's, which takes `now` as an argument: a licence issued at exactly `grace_until` keeps its modules (GRACE), one millisecond later lists none (T34).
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
| T9 | M, `(c) installation request and activation` > `a status=active subscription whose period ended (%s) gets no installation and no activation: 409 subscription_not_live, the code is not spent` (inside grace, past grace; includes the same code activating after the period is extended) and `a running period still gets an installation and activates`; A, `an active subscription whose period has ended gets no installation ...`, `an active subscription whose period ended after the code was issued refuses activation ...`; `owner-invite.e2e-spec.ts`, `an active subscription whose period has ended ...` (issue and claim) |
| T10 | H, `trial and past_due are active, suspended is suspended, cancelled is none` |
| T11 | I, `a %s subscription is refreshed` (trial, active, past_due: a due lease is renewed) |
| T12 | A, `a %s subscription gets no installation: 409 subscription_not_live` (past_due, suspended, cancelled); HC, `a suspended or past_due subscription -> 409 subscription_not_live; a cancelled-only client has no live subscription -> 409 too` |
| T13 | A, `a subscription that became %s after the code was issued refuses activation: 409 subscription_not_live, nothing spent or written` |
| T14 | H, `a %s subscription past period end + grace is expired with no modules or limits, and the dates` (trial, active, past_due); H, `an expired answer is signed and verifies, with no modules and the dates` |
| T15 | process-outbox.spec.ts (as T5), rows past_due past grace, suspended, cancelled |
| T16 | M, `(b) installation API ...` > `a lapsed subscription that is paid again gets a fresh licence on the next fetch, and is VALID` |
| T17 | M, `(a) ...` > `a suspended subscription answers suspended for its live installation, and none for a revoked one` |
| T18 | H, `an expired period does not hide behind suspended: suspended still answers suspended` |
| T19 | I, `a %s subscription is NOT refreshed: the last licence comes back, nothing issued` (suspended, cancelled) |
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
| T31 | A, `an expired code is the same 409 with the same message as a used one, and its installation stays pending`; M, `an expired code on a suspended subscription is activation_code_used, not subscription_not_live`; M, `an expired code on a lapsed active subscription is activation_code_used, not subscription_not_live` |
| T32 | A, `an unknown code is 404 activation_code_unknown` |
| T33 | M, `(b) installation API ...` > `a subscription %s AFTER the licence was issued: GET still returns the old VALID licence until the outbox worker issues the next one` (suspended, cancelled) |
| T34 | license-issuer.spec.ts, the F3 tests: `copies a %s subscription status ...; a hard_lock licence lists no modules or limits`, `a %s safe_mode licence keeps its modules and limits`, `an active hard_lock licence issued past its grace lists no modules; inside grace it still does`, `a safe_mode licence issued past its grace keeps its modules`, `a drifted catalogue does not block issuing the licence of a suspended hard_lock subscription`, `a drifted catalogue does not block a %s safe_mode licence either; it is issued without rights`, `keeps modules at exactly grace_until (GRACE) and lists none one millisecond later`; `license-issuance-contract.e2e-spec.ts`, `accepts a licence with empty modules and limits ... never bad_format` |

Notes on the key: in T2 the fixture sets the subscription status before issuing the licence, so the suspended and cancelled rows of T2 show the state after the worker has re-issued; T33 is the real-order case. The outbox (issuance column) is proven in the worker spec (`process-outbox.spec.ts`, T5 and T15), not in an admin-api e2e spec, because the worker lives in `apps/admin-worker`. T11 is cited only to show that a due lease is renewed for live statuses.
