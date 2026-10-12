# Final whole-branch review — fix report

## Final fix wave

Branch `phase-1b-web`, base `24d4967`. Commits:

| Commit    | Subject                                                        | Items                     |
| --------- | -------------------------------------------------------------- | ------------------------- |
| `76c05fe` | Harden the session edges found by the final review             | F1, M1, M2, M4, M9        |
| `c43c490` | Make the forms honest and keep one-time secrets from being lost | F2, F3, F4, D1, D3, M3, M8 |
| `d3c5ce3` | Make the client archive test assert the outcome                | D2                        |
| `c14b78c` | Prune old staging images and document the BFF's proxy setup    | M5, M6, M7                |
| `c77628f` | Start the operator E2E at the bare address                     | F1 (E2E)                  |

RED was captured by running the new tests against the unchanged code (or, for
test-only items, by mutating the code under test and confirming the test fails).

### F1 — root `/` was a 404

- **Change:** new `apps/admin-web/app/page.tsx` → `redirect('/dashboard')`.
  `lib/safe-next.ts`: `/`, `/?…` and `/#…` fall back to `/dashboard`.
- **Tests:** `app/__tests__/root-page.test.tsx` (redirects to `/dashboard`);
  `lib/__tests__/safe-next.test.ts` "sends the bare root to /dashboard";
  E2E `operator-flow.spec.ts` now starts at `/`, asserts `/login?next=%2F`, logs in and
  asserts `/dashboard`.
- **RED:** `Failed to resolve import "../page"`; `expected '/' to be '/dashboard'`.
- **GREEN:** both pass; E2E passes (see below).

### F2 — operator password hint claimed a change that does not exist

- **Change:** `components/OperatorForm.tsx`: label "Privremena lozinka" → "Lozinka", hint now
  "Najmanje 12 znakova. Promena lozinke u panelu još ne postoji, pa operater ovu lozinku
  zadržava; predajte je bezbednim putem." (The API has no password change or reset endpoint, so
  "until an owner resets it" would not be true either.)
- **Test:** `keys-operators-outbox.test.tsx` "does not promise a password change the panel cannot do".
- **RED:** failed (label/text absent); **GREEN:** passes.

### F3 — empty limit meant opposite things on two forms

- **Change:** `components/PlanForm.tsx` uses SubscriptionForm's explicit model: each limit
  (including `installations`) has a "Neograničeno (<naziv>)" checkbox that sends `null` and
  disables/empties the number; an empty number with the box off → field error
  "Unesite broj ili označite Neograničeno."; a non-integer → "Limit mora biti ceo broj.".
  New plan: installations = 1, catalogue limits empty and required. Stored `null` prefills
  checked; absent installations = 1 (API default); absent catalogue limit = empty (operator must
  choose). Updated `products.test.tsx` and the E2E (fill "Sobe (rooms)") for the new rule.
- **Tests (PlanForm.test.tsx):** unlimited only through the checkbox; new-plan defaults;
  empty Uređaji / empty Instalacije refused with nothing sent (it.each); installations prefill,
  typed value, checkbox → `null` with the input disabled; prefill `null` → checkbox checked.
- **RED:** first run 5 failed; re-run against the stashed old PlanForm: **6 failed / 5 passed**.
- **GREEN:** 21/21 (PlanForm + products suites).

### F4 — one-time secrets lost if the post-create refetch 401s

- **Change:** `hooks/useProducts.ts` (service token create), `hooks/useInstallations.ts`
  (activation code create), `hooks/useOperators.ts` (operator create) now
  `void queryClient.invalidateQueries(...)` and return the secret immediately.
- **Tests:** per site, the list GET after the POST returns a promise that never settles; the
  secret dialog must still appear: products.test "shows a new service token even when the list
  refetch after creating never settles", installations.test "shows the activation code even
  when…", keys-operators-outbox.test "shows the otpauth address even when…".
- **RED:** all three failed (dialog never appeared); **GREEN:** all pass.

### D1 — short/empty TOTP reached the login API

- **Change:** `app/(auth)/login/page.tsx` checks `/^\d{6}$/` before sending; field error
  "Unesite šestocifreni kod iz aplikacije." bound to the code field, cleared on typing.
- **Test:** login page.test "sends no request for a TOTP of "12345" / "" and says why" — asserts
  the message, `aria-invalid`, and `fetch` not called.
- **RED:** both failed; **GREEN:** pass.

### D2 — clients archive test asserted nothing

- **Change (test only):** `clients.test.tsx` now uses a mock that reports the client archived
  after the PATCH and asserts the dialog closes, `GET /clients/c-1` is re-read, and "Arhiviraj"
  disappears. The old `expect(dialog).toBeTruthy()` is gone.
- **RED/GREEN:** test-only; passes on the current (correct) code. The final assertion can only
  pass through the re-read, since the initial GET returns an active client.

### D3 — no proof that can() hides actions once `me` has loaded

- **Change (tests):** it.each positive/negative for "Rotiraj ključ" (`key.rotate`),
  "Novi operater" + "Izmeni ana@firma.rs" (`operator.manage`), and "Odbaci događaj 7"
  (`outbox.manage`), each waiting for `qc.getQueryData(['me'])` before asserting. The
  overclaiming outbox "Nemate dozvolu on 403 and hides…" test is replaced by these.
- **Mutation:** `can()` forced to `return true` → the 3 negative cases fail; restored → pass.

### M1 — refresh in-flight 401 window

- **Change:** `lib/bff.ts`: `markSuperseded` returns whether it added the mark; new
  `unmarkSuperseded`. `app/api/auth/refresh/route.ts` marks the old token **before** calling the
  API and undoes it on every failure path (401 — undone before `unauthorizedResponse`, so a real
  `session_invalid` still clears the cookie; non-200; network failure via `callApi`'s 502;
  malformed body). The undo only removes a mark this call added, so a failed second refresh does
  not erase a successful earlier one.
- **Tests (bff-routes.test.ts):** in-flight refresh → a proxied 401 for the old token is
  `session_superseded` with no cookie clearing; un-mark after a 500 / network failure / malformed
  200 (it.each); refresh itself refused with `session_invalid` clears the cookie; a failed refresh
  keeps an earlier real mark.
- **RED:** in-flight test failed (`expected 'session_invalid' to be 'session_superseded'`).
- **Mutation:** undo made a no-op → 5 tests fail; restored → all pass.

### M2 — `Method` allowed PUT

- **Change:** `lib/api.ts` `Method` = GET | POST | PATCH | DELETE, with a comment tying it to the
  proxy's exports. Covered by `tsc` (no caller uses PUT).

### M3 — operator update did not refresh `me`

- **Change:** `useOperatorActions().update` also invalidates `['me']`.
- **Test:** "re-reads me after an operator edit…" (GET `/api/auth/me` count increases).
- **RED:** failed; **mutation** (remove the invalidate) → fails; **GREEN:** passes.

### M4 — SameSite=Strict trade-off

- **Change:** comment above `cookieAttributes` in `lib/bff.ts` explaining the cost (inbound links
  land on /login while signed in) and why Strict is kept (no cross-site request ever carries the
  session; CSRF check stays a second layer). Behaviour unchanged (controller ruling).

### M5 — README: production TRUST_PROXY

- **Change:** README "Napomene za produkciju": setting `TRUST_PROXY` to the BFF address is
  mandatory in production; otherwise all operators share one login-throttle bucket and audit
  records the BFF address.

### M6 — deploy.sh image pruning

- **Change:** after a successful `up`, list `admin-panel-claude` tags, drop `staging`, `<none>`
  and the just-deployed `$SHA`, keep the 2 newest of the rest (3 including the current), `rmi` the
  others by tag; trailing `true` so a prune failure cannot fail a successful deploy. Never
  `docker image prune`, never another repository. `\$tag` escaped so the NAS shell expands it.
- **Verification:** `bash -n` OK; printf dry run shows the exact remote command (below); the
  remote pipeline was also executed locally against a fake `docker` listing
  `staging, d3c5ce3, aaa1111, bbb2222, ccc3333, <none>, ddd4444` → removed exactly `ccc3333` and
  `ddd4444`, exit 0.

### M7 — staging subnet documented

- **Change:** README staging section: fixed `172.30.99.0/24`, dynamic range `.128/25`, `.10`
  reserved for admin-web; on "Pool overlaps" change `subnet`, `ip_range`, `ipv4_address` and
  `TRUST_PROXY` together. Also documents the image pruning.

### M8 — default start date used UTC

- **Change:** `components/SubscriptionForm.tsx` builds `today` from local date parts.
- **Test:** SubscriptionForm.test "default start date" with `TZ=Europe/Belgrade` and fake `Date`:
  22:30Z on 11 Oct → `2026-10-12`; 21:30Z on 12 Oct → `2026-10-12`.
- **RED:** the after-midnight case failed (UTC gave `2026-10-11`); **GREEN:** both pass.

### M9 — `/api/auth/me` non-JSON 200 → unhandled 500

- **Change:** parse in try/catch and require a JSON object; otherwise `badApiResponse()` (502
  `api_invalid_response`).
- **Test:** bff-routes "answers an honest 502 (not an unhandled 500) when the API sends a non-JSON 200".
- **RED:** `SyntaxError: Unexpected token '<'`; **GREEN:** passes.

### Verification

```
$ pnpm --filter admin-web test
 Test Files  34 passed (34)
      Tests  278 passed (278)

$ pnpm typecheck          # pnpm -r exec tsc --noEmit
exit 0

$ pnpm --filter admin-web build
Route (app)                                 Size  First Load JS
┌ ○ /                                      138 B         103 kB
… (all routes built; Middleware 34.2 kB)

$ pnpm test:e2e           # builds admin-api, admin-worker, admin-web; local Postgres, _test DB
Running 1 test using 1 worker
  ok 1 e2e\operator-flow.spec.ts:60:5 › operator flow: login to a re-issued licence without the removed module (33.8s)
  1 passed (39.2s)

$ bash -n infra/staging/deploy.sh
SYNTAX_OK

$ # dry run: nas() replaced by printf "NAS> %s\n", git archive skipped
NAS> /usr/local/bin/docker compose -f /volume1/ci/admin-panel/src/infra/staging/docker-compose.yml --env-file /volume1/ci/admin-panel/staging.env up -d --remove-orphans
==> brišem stare slike admin-panel-claude (ostaju 3 najnovije)
NAS> /usr/local/bin/docker images admin-panel-claude --format '{{.Tag}}'   | grep -v -x -e staging -e '<none>' -e d3c5ce3   | tail -n +3   | while read -r tag; do /usr/local/bin/docker rmi admin-panel-claude:$tag >/dev/null && echo "   obrisana admin-panel-claude:$tag"; done; true
NAS> /usr/local/bin/docker ps -a --filter label=com.docker.compose.project=claude-staging --format '{{.Names}} {{.Status}}'
```

(All other remote commands in the dry run are unchanged from before this wave; `$(id -u)`,
`$PATH` and the `staging.env` `$(head …)` still reach the NAS unexpanded.)

### Concerns

- deploy.sh was not run on the NAS (cannot be from here); only `bash -n`, the printf dry run and
  a local run of the prune pipeline against a fake docker. `docker images` ordering (newest
  first) is Docker's documented default and was not observed on the NAS's Docker version.
- F3 makes editing an existing plan that lacks a value for a catalogue limit require an explicit
  choice before saving. Intended (no silent unlimited), but it is a behaviour change operators
  will notice.

## Linux TZ test fix

Root cause: the test set process.env.TZ at runtime inside a vitest worker thread. On Windows that re-reads the zone; on Linux (node:20-bookworm-slim) the worker only changes its own env copy, V8/ICU stay on UTC, so local date == UTC date and the "just after local midnight" case got 2026-10-11 instead of 2026-10-12. (The "before midnight" case passed vacuously.) Production code is correct.

Change: apps/admin-web/vitest.config.ts pins process.env.TZ = 'Europe/Belgrade' in the main process before workers spawn; the test no longer mutates TZ and asserts getTimezoneOffset() === -120 so it cannot pass vacuously.

Linux (node:20-bookworm-slim, repo copy + pnpm install --frozen-lockfile): before fix 1 failed (Received 2026-10-11, Expected 2026-10-12); after fix SubscriptionForm.test.tsx 17 passed (17).
Windows: pnpm --filter admin-web test 34 files / 278 tests passed; root pnpm typecheck clean.
