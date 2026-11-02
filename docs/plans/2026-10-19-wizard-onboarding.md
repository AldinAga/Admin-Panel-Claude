# Wizard-only onboarding Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A restaurant created by Centralni admin becomes a working restaurant through two wizards. "Prvo pokretanje" in Upravljanje lokalom sets it up, and every device shows only "Unesite kod". The only thing anyone types on a device is a code, and staff log in on the till with a PIN alone.

**Architecture:** Upravljanje lokalom issues every code from the cloud. A code is an opaque, single-use grant in the extended `device_pairing_codes` table. The site gateway serves pos-web (`/kasa/`) and kds-web (`/kuhinja/`) from its own LAN origin and proxies their cloud calls, authenticated as itself plus the terminal. Devices reach the gateway from a constant `https` start page through a cloud lookup keyed by the code. Terminals redeem through the gateway, and the cloud's conditional UPDATE is the single claim point. A gateway heartbeat in both directions carries LAN addresses, terminal status and revocations. Once POS is green, the code, credential and step contracts are extracted into `@platform/onboarding`.

**Tech Stack:**
- POS cloud-api: NestJS, Drizzle, Postgres 16; Jest; PGlite and real-Postgres tiers.
- POS site-gateway: Fastify 5, better-sqlite3; Vitest.
- pos-web and kds-web: Vite, React; Vitest, plus Playwright for pos-web.
- admin-web ("Upravljanje lokalom"): Next.js; Vitest.
- Platform Kit: tsup and Vitest, published to Verdaccio.

**Spec:** `D:\Claude\Admin Panel\docs\specs\2026-10-19-wizard-onboarding-design.md`. Section numbers below (§n) refer to it.

## Global Constraints

- Only the strings below are user-facing. Serbian, ekavian, quoted exactly. No user-facing string except "Centralni admin" contains "admin". The POS back office is "Upravljanje lokalom".
- No raw UUID in normal UI. IDs appear only inside a collapsed "Tehnički detalji".
- English code comments. Comment the why, at the density of the surrounding file.
- Codes are 8 characters from `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, displayed as `XXXX XXXX`, valid 10 minutes (`PAIRING_CODE_TTL_MS = 10 * 60 * 1000`), single-use, and stored only as SHA-256.
- Device credential: 32 random bytes in hex, SHA-256 at rest, timing-safe comparison, one uniform 401 for every failure.
- Concurrent writes use a claim: a conditional UPDATE or an INSERT … ON CONFLICT … RETURNING, with the returned row checked, inside a transaction. Never read-then-write.
- Every query is filtered on the authenticated tenant. Client-supplied tenant, location, gateway or station IDs are never authorisation. They are checked against the principal.
- Never fake success. A step or device shows done or green only on evidence: a claim row, a heartbeat after the claim, a terminal seen after the claim. Unconfigured or failing paths return an honest Serbian reason.
- Migrations from `0039` on are hand-written. They open with a `--` comment explaining why, use `IF NOT EXISTS`/`DO … EXCEPTION` guards and `--> statement-breakpoint` separators, and get an entry appended to `meta/_journal.json` (`{idx, version:'7', when, tag, breakpoints:true}`, `when` > 1788600000000 and strictly increasing). Never run `drizzle-kit generate`.
- Money stays in integer minor units.
- Heartbeat cadence is 5 s while the tenant has an unclaimed, unexpired grant bound to that gateway, and 45 s otherwise. The heartbeat route allows 30 per minute per device id, so 5 s leaves headroom, and a gateway treats 429 as "wait at least 45 s" (Finding 12, Task 15).
- `PIN_LOOKUP_KEY` is required (at least 32 characters, no default). cloud-api must refuse to start without it.
- PINs are 4–6 digits and unique per tenant (spec decision 10).
- Default stations: `Kitchen` named "Kuhinja", `Beverages` named "Šank", `Pastry` named "Poslastičarnica".
- Merge into `master` and push of `master` to `origin` are pre-authorized by the owner (2026-10-26), never a force push, once the controller is certain everything works: every task complete, the final whole-branch review clean with no open Critical/Important finding, all test tiers green (cloud-api jest/e2e/real Postgres, site-gateway, pos-web incl. Playwright, kds-web, admin-web), and Task 31's staging acceptance passed on the real devices. If any of these is missing or doubtful, do not merge; ask.
- POS base: a new worktree `wizard-onboarding`, branched from `master` once `menu-images` is merged, otherwise from `menu-images` (b67e971).

**Test commands.** Use these; never a bare local `pnpm install`, because it hangs on this machine.
- POS (`$RUN`): copy `D:\Claude\Admin Panel\.superpowers\sdd\2026-10-12-phase-2-pos-as-child\pos-nas-test.sh` to `D:\Claude\Admin Panel\.superpowers\sdd\2026-10-19-wizard-onboarding\pos-nas-test.sh`. Change **both** `DEST=/volume1/ci/pos/phase2-src` → `/volume1/ci/pos/wizard-src` and `docker exec -w /ci/pos/phase2-src` → `/ci/pos/wizard-src`, so the private directory does not collide with another session's tree. Then `RUN='bash "D:/Claude/Admin Panel/.superpowers/sdd/2026-10-19-wizard-onboarding/pos-nas-test.sh" "D:/Claude/Ugostiteljski POS/repo/.claude/worktrees/wizard-onboarding"'`.
- cloud-api unit/e2e: `$RUN 'cd apps/cloud-api && npx tsc --noEmit && npx jest <path>'`. e2e: `npx jest --config ./test/jest-e2e.json <path>`.
- cloud-api Postgres tier: `$RUN 'cd apps/cloud-api && npm run test:postgres -- <file>'`. Without `DATABASE_URL` this uses PGlite. Concurrency specs need the real server:
  - one-time: `docker network connect claude-ci_default pos-builder-claude`;
  - then `DATABASE_URL=postgres://postgres:postgres@postgres-test-claude:5432/wizard_onboarding`, a database migrated with `test/postgres/db.ts`'s own statement-splitting logic. CLAUDE.md records that `drizzle-kit migrate` fails here.
  - If `requireRealConcurrency()` refuses, that is a skip, not a pass. Say so.
- site-gateway, kds-web, admin-web: `$RUN 'cd apps/<app> && npx vitest run <path>'`.
- pos-web browser tier: `$RUN 'cd apps/pos-web && rm -rf node_modules/.vite && PLAYWRIGHT_BROWSERS_PATH=/ci/pos/.ms-playwright CI=1 E2E_PORT=4321 npx playwright test <spec>'`. If Chromium fails with `libnspr4.so`, re-run `npx playwright install-deps chromium` as root in `pos-builder-claude`.
- New npm dependencies: regenerate `pnpm-lock.yaml` on the NAS (`$RUN 'pnpm install --no-frozen-lockfile'`, then pull the file back with `ssh … cat`). The runner's next `--frozen-lockfile` install proves it.
- Platform Kit: `cd "D:/Claude/Platform Kit" && pnpm --filter @platform/onboarding test`.
- Centralni admin: only this spec and plan change here. Nothing in `apps/` changes.
- Format before every commit: `$RUN 'pnpm exec prettier --write <changed files>'`, then pull the formatted files back. Alternatively run prettier locally if `node_modules/.bin/prettier` exists in the worktree.

**Mutation evidence.** Every task whose test claims a guard (claim predicate, tenant filter, authority binding, NULL-credential reject) ends with a mutation step. Run mutate, test and restore as **separate commands**, and quote the failing line. Do the mutation **after** the commit, as the last step. If an auto-mode classifier refuses a security mutation, record "not mutation-verified (refused)". Instead, cite the RED run from Step 2 and the distinguishing fixture: the client value differs from the principal's value, and the assertion names the principal's.

## Review Focus

1. **A gateway whose LAN address changes after pairing** (DHCP). A reasonable person expects the till to keep working tomorrow morning. Pinned in Task 23 (`where` refresh before redirect) and Task 14 (`where returns the latest heartbeat URL`).
2. **The owner presses a step's button twice, or refreshes in the middle of "Učitaj primer menija".** They expect one menu, not two, and the wizard to resume where it was. Pinned in Task 6 (`a second sample load copies nothing`) and Task 8 (`resumes at first pending step after reload`).
3. **The owner types a code with spaces, hyphens or lowercase letters.** They expect it to work. Pinned in Task 11 (`normalizeCode strips spaces and hyphens and uppercases`) and Task 24+25 (`submits the normalized code`). The alphabet has no `0`, `1`, `O` or `I`, so no code ever shows them, and a typed zero is refused rather than guessed (Finding 25).
4. **A terminal code is typed on a till in a different restaurant**, for example on a reused tablet. They expect a clear refusal, not a till silently joining the wrong restaurant. Pinned in Task 13 (`claim by another gateway is refused and leaves the grant unclaimed`, `a gateway of another tenant cannot claim, and gets CODE_OTHER_LOCATION`) and Task 24+25 (`a code for another restaurant shows the other-location copy`) (Finding 24).
5. **Two employees try the same PIN.** The second one expects a clear message, not a crash or a silent overwrite. Pinned in Task 4 (`setPin maps the unique violation to PIN_TAKEN`) and in Task 8's UI test (`shows PIN_TAKEN message`).

---

## Phase 0 — Spikes (decide before building)

### Task 0A: Kiosk navigation and start-page spike

**Decides:** whether §4.1 is buildable as written on the tills the owner will buy.

**Needs the owner and the owner's hardware** (ledger ruling, 2026-10-19): an Android tablet with Chrome ≥ 142, a Windows till that runs Chrome in kiosk mode, and an `https` origin. NAS staging has no `https` origin, so the controller hosts a temporary `https` test page outside staging, and the owner runs the Serbian checklist below on their own devices. Tasks 11–22 do not wait for this spike. Task 23 and everything after it do.

**Files:** a throwaway directory on the NAS, `/volume1/ci/pos/spike-kiosk/`, with one `http` page on a free NAS port. It must not be `:13100`, which the staging gateway holds. The `https` page with a service worker lives on the controller's temporary `https` host. Write the results to `D:\Claude\Admin Panel\.superpowers\sdd\2026-10-19-wizard-onboarding\spike-a.md`.

**What the controller prepares for the owner test:**
- The `https` page shows "Spremno", the browser version (`navigator.userAgent`) and a button "Idi na gateway", prefilled with the NAS address. The button runs `location.assign('http://<nas-lan-ip>:<port>/#kod=TEST1234')`. When a `{gatewayUrl}` is stored and the network fails, the page redirects there by itself.
- The `http` page shows "Kod stigao: <fragment>", a "Zapamti" button that writes localStorage, and "Zapamćeno: da/ne" read back on load.
- A Windows shortcut "Kasa kiosk" that runs `chrome --kiosk <https link>`.

#### Owner hardware test (Serbian checklist, for the owner)

**Provera tableta i kase (oko 15 minuta)**

1. Na tabletu otvorite Chrome i link koji smo vam poslali. Sačekajte da piše „Spremno". Fotografišite ekran, jer se na njemu vidi verzija pregledača.
2. Pritisnite „Idi na gateway". Zapišite DA ili NE: da li se pojavio bilo kakav prozor ili upozorenje (na primer „dozvoli pristup lokalnoj mreži")? Da li se otvorila stranica na kojoj piše „Kod stigao: TEST1234"?
3. Na toj stranici pritisnite „Zapamti". Zatvorite Chrome do kraja, pa ponovo otvorite istu stranicu. Zapišite DA ili NE: da li piše „Zapamćeno: da"?
4. Vratite se na prvu stranicu (link iz koraka 1). Isključite internet na ruteru (izvucite kabl provajdera), a Wi-Fi ostavite uključen.
5. Zatvorite Chrome do kraja i ponovo otvorite link iz koraka 1. Zapišite DA ili NE: da li se stranica otvorila i da li vas je sama prebacila na stranicu gateway-a?
6. Ponovo uključite internet na ruteru.
7. Na Windows kasi pokrenite prečicu „Kasa kiosk" i ponovite korake 1–6. Iz kiosk režima izlazite sa Alt+F4.
8. Pošaljite nam fotografije i odgovore DA/NE za svaki korak, posebno za tablet i posebno za kasu.

- [ ] **Step 1:** On Chrome ≥ 142 on an Android tablet and on Windows in kiosk mode (`--kiosk`), open the `https` page and navigate it with `location.assign('http://<nas-lan-ip>:<spike-port>/#kod=TEST1234')` (owner checklist steps 1–2). Record whether any Local Network Access or mixed-content prompt appears, and whether the fragment arrives.
- [ ] **Step 2:** Turn Wi-Fi internet off with the LAN still up, reboot the browser, and open the `https` start page. Record whether the service worker serves it, and whether its stored `{gatewayUrl}` redirect works.
- [ ] **Step 3:** On the `http` page, write and read localStorage across a browser restart in kiosk mode. Record the result.

**What changes the plan:**
- **Step 1 prompts or blocks:** primary discovery becomes the QR code and sticker. Task 23 shrinks to "show code + QR". Task 14's `locate` is kept only for wizard status. Task 27+28 shows the QR first.
- **Step 2 fails:** the kiosk home is set once to the gateway URL by scanning the wizard's QR on the device. Task 23 drops its service worker. Record that one scanned URL is the exception to "only a code".
- **Step 3 fails:** the terminal credential moves to a gateway-set `HttpOnly` cookie. That changes Tasks 19 and 24+25 and needs a re-plan of those two.

### Task 0B: Gateway reverse-proxy spike

**Decides:** whether `@fastify/http-proxy` plus a `Set-Cookie` rewrite can carry cloud sessions and the KDS WebSocket, or whether the gateway must be a full BFF.

**Files:** a spike branch `spike/gateway-proxy` in the POS worktree (never merged). Write the results to `…/2026-10-19-wizard-onboarding/spike-b.md`.

- [ ] **Step 1:** Run `npm view @fastify/http-proxy peerDependencies` and `npm view @fastify/static peerDependencies`. Pick the newest majors that accept `fastify@^5` and record both versions.
- [ ] **Step 2:** In the spike, proxy `/api/backend/*` → `${CLOUD_API_URL}/api/v1/*` and `/ws/kds` → the cloud WebSocket, with `rewriteHeaders` dropping `Secure` and `Domain` from `Set-Cookie`. Against NAS staging, log in through the proxy at `http://<nas>:13100`, call `/auth/me`, and open the KDS socket with a ticket. Today cloud-api sets the session cookie only for a request it recognises as cookie-capable (`proxy-identity.service.ts`), and otherwise returns `accessToken` in the body. So in the spike, have the proxy send pos-web's staging proxy identity, standing in for Task 16's terminal principal. Without it the cookie test proves nothing. (Finding 16)
- [ ] **Step 3:** Confirm the cookie names have no `__Host-`/`__Secure-` prefix (today: `pos_access_token`, `kds_access_token`) and that the browser stores them over `http`.

**What changes the plan:**
- **WebSocket upgrade fails through the library:** Task 18 adds a hand-written upgrade proxy using `ws`, declared as a direct dependency.
- **The cookie is refused:** Task 18 becomes a BFF that keeps the cloud token server-side, keyed by terminal ID, and issues its own `HttpOnly` cookie. Re-plan Task 18 before starting Phase 2.

---

## Phase 1 — POS first run ("Prvo pokretanje")

### Task 1: Onboarding progress model

**Files:**
- Create: `apps/cloud-api/src/database/migrations/0039_onboarding_steps.sql`
- Modify: `apps/cloud-api/src/database/migrations/meta/_journal.json`
- Modify: `apps/cloud-api/src/database/schema/index.ts` (add `onboardingSteps`)
- Create: `apps/cloud-api/src/modules/onboarding/{onboarding.module.ts,onboarding.service.ts,onboarding.controller.ts,onboarding.dto.ts}`
- Modify: `apps/cloud-api/src/app.module.ts` (import `OnboardingModule`)
- Test: `apps/cloud-api/src/modules/onboarding/onboarding.service.spec.ts`, `apps/cloud-api/test/postgres/onboarding-steps.postgres.spec.ts`

**Interfaces:**
- Produces:
  - Table `onboarding_steps(tenant_id uuid FK tenants ON DELETE CASCADE, step_key varchar(40), status varchar(10) CHECK IN ('done','skipped'), result_ref varchar(100) NULL, completed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (tenant_id, step_key))`.
  - `export const ONBOARDING_STEP_KEYS = ['location','stations','owner_pin','menu','tables','connect'] as const; export type OnboardingStepKey = typeof ONBOARDING_STEP_KEYS[number];`
  - `OnboardingService.claimStep(tx, tenantId: string, key: OnboardingStepKey, status: 'done'|'skipped', resultRef: string|null): Promise<boolean>`. INSERT ON CONFLICT DO NOTHING RETURNING. Returns `true` only for the claimant.
  - `OnboardingService.getProgress(tenantId): Promise<OnboardingProgress>`, where `OnboardingProgress = { steps: {key, status:'pending'|'done'|'skipped', completedAt: string|null}[]; locationId: string|null; complete: boolean }`. `locationId` = the `result_ref` of `location`. `complete` = every key is done or skipped.
  - Routes, all `@RequirePermission('settings.manage')`, tenant from `request.tenantId`:
    - `GET /onboarding/progress`
    - `POST /onboarding/steps/:key/skip` (400 for `location`: "Lokal se ne može preskočiti.")

- [ ] **Step 1: Write the failing tests**
  - `onboarding.service.spec.ts`:
    - `getProgress lists all six keys pending for a new tenant`: expect `steps.map(s=>s.key)` toEqual `ONBOARDING_STEP_KEYS`, every status `'pending'`, `complete` false.
    - `skip refuses the location step`: expect `skip(t,'location')` to reject with BadRequestException.
  - `onboarding-steps.postgres.spec.ts`:
    - `claimStep returns true once and false on the second call`: same key twice, expect `[true,false]` and one row in the table.
    - `progress of tenant A never shows tenant B's steps`: B claims `menu`; expect A's `menu` status `'pending'`.
- [ ] **Step 2: Run, expect FAIL**: `$RUN 'cd apps/cloud-api && npx jest src/modules/onboarding && npm run test:postgres -- test/postgres/onboarding-steps'`. Expect failures from the missing module and missing table.
- [ ] **Step 3: Implement** the migration (`CREATE TABLE IF NOT EXISTS`, plus a comment: "first-run wizard progress; the PK is the claim that makes every step idempotent"), the journal entry `{idx:39, tag:'0039_onboarding_steps', when:1788700000000}`, the schema, the service and the controller.
- [ ] **Step 4: Run, expect PASS** with the Step 2 command, plus `npx jest src/database/migration-integrity.spec.ts`.
- [ ] **Step 5: Commit** "Add first-run progress with a claim per step".
- [ ] **Step 6: Mutation:** drop `.onConflictDoNothing()` from `claimStep`. The postgres spec must fail on a duplicate key. Restore.

### Task 2: Step "Lokal"

**Files:**
- Create: `apps/cloud-api/src/modules/onboarding/first-run-steps.service.ts`
- Modify: `onboarding.controller.ts`, `onboarding.dto.ts`
- Test: `first-run-steps.service.spec.ts`, `test/postgres/onboarding-location.postgres.spec.ts`

**Interfaces:**
- Consumes: Task 1 `claimStep`; `LocationService.create(…)` and `findByTenant(tenantId, true)` (`modules/tenant/location.service.ts`).
- Produces:
  - `FirstRunStepsService.createLocation(tenantId, input: {name: string; address?: string} | {useExistingLocationId: string}): Promise<{locationId: string; created: boolean}>`
  - `GET /onboarding/prefill` → `{name: string|null; address: string|null}`, read from the tenant's default legal entity.
  - `POST /onboarding/steps/location`.

- [ ] **Step 1: Write the failing tests** (postgres tier):
  - `creates one location and claims the step`: expect `created:true`, one active location, `getProgress().locationId === locationId`.
  - `a second call returns the same location without creating another`: expect the same `locationId`, `created:false`, location count 1.
  - `useExistingLocationId of another tenant is refused`: tenant B's location id passed by A → NotFoundException. Distinguishing fixture: B's id ≠ any id of A's.
  - `prefill returns the legal entity name and street`.
- [ ] **Step 2: Run, expect FAIL**: `npm run test:postgres -- test/postgres/onboarding-location`.
- [ ] **Step 3: Implement.** Inside one transaction: claim `location` first. If the claim loses, return the stored `result_ref` location. If it wins, create the location (or adopt the existing one, checked against `tenantId`) and update `result_ref`. Location code: `'L1'`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Create the restaurant's location from the first-run wizard".
- [ ] **Step 6: Mutation:** remove the tenant predicate from the existing-location lookup. The "another tenant" test must fail. Restore.

### Task 3: Step "Stanice"

**Files:** Modify `first-run-steps.service.ts`, `onboarding.controller.ts`, `onboarding.dto.ts`. Test `test/postgres/onboarding-stations.postgres.spec.ts`.

**Interfaces:**
- Consumes: `getProgress().locationId`. The unique index `kitchen_stations_code_location_idx (location_id, code)` already exists.
- Produces:
  - `createStations(tenantId, input: {stations: {code:'Kitchen'|'Beverages'|'Pastry'; name: string}[]}): Promise<{stationIdsByCode: Record<string,string>}>`
  - `POST /onboarding/steps/stations`. 409 "Prvo napravite lokal." when `locationId` is null.

- [ ] **Step 1: Write the failing tests:**
  - `creates the three default stations with Serbian names`: expect names `['Kuhinja','Šank','Poslastičarnica']` for codes `['Kitchen','Beverages','Pastry']` and display order 1, 2, 3.
  - `repeating the call creates no duplicates and returns the same ids`.
  - `a renamed station keeps its code`: `{code:'Beverages', name:'Bar'}` → the row with code `Beverages` is named "Bar".
  - `refuses before the location step`: expect 409.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with `INSERT … ON CONFLICT (location_id, code) DO NOTHING`, then select by `(location_id, code)` filtered on `tenantId`, and `claimStep('stations','done', null)`. DTO: `stations` array of 1–3 items, `code` must be in the enum, `name` 1–50 characters.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Create default stations from the first-run wizard".

### Task 4: PIN lookup foundation (PIN-only login, part 1)

**Files:**
- Create: `apps/cloud-api/src/database/migrations/0040_employee_pin_lookup.sql`, journal `{idx:40, when:1788800000000}`
- Modify: `schema/index.ts` (`employees.pinLookup varchar(64)`, unique index `employees_pin_lookup_tenant_idx (tenant_id, pin_lookup)`)
- Create: `apps/cloud-api/src/common/auth/pin-lookup.ts`
- Modify: the config schema (`PIN_LOOKUP_KEY`), `modules/auth/employee.service.ts`, `database/seed.ts`, `modules/demo-tenant/demo-scenario.writer.ts`, `infrastructure/nas/gen-secrets.js`, `.env.example`
- Test: `common/auth/pin-lookup.spec.ts`, `modules/auth/employee.service.spec.ts`, `test/postgres/employee-pin.postgres.spec.ts`

**Interfaces:**
- Produces:
  - `pinLookup(key: string, tenantId: string, pin: string): string`: HMAC-SHA256 hex of `${tenantId}:${pin}`.
  - `EmployeeService.setPin(tenantId: string, employeeId: string, pin: string): Promise<void>`. It writes `pin_hash` (argon2) and `pin_lookup` in **one UPDATE** filtered on `(id, tenant_id)`. Errors:
    - a PIN not matching `/^[0-9]{4,6}$/` → `BadRequestException({code:'PIN_FORMAT', message:'PIN mora imati 4 do 6 cifara.'})`;
    - Postgres `23505` on `employees_pin_lookup_tenant_idx` → `ConflictException({code:'PIN_TAKEN', message:'Ovaj PIN već koristi drugi zaposleni. Izaberite drugi.'})`.
  - `EmployeeService.findByPin(tenantId: string, pin: string): Promise<schema.Employee|null>`: look up by `pin_lookup` and active status, then `passwordHasher.verify(pin, pin_hash)`.
  - Every existing write of `pinHash` (`employee.service.ts` create, `seed.ts`, `demo-scenario.writer.ts`) writes `pinLookup` in the same statement.

- [ ] **Step 1: Write the failing tests:**
  - `pinLookup is deterministic and tenant-bound`: the same inputs give an equal digest; another tenant gives a different digest; another key gives a different digest.
  - `setPin maps the unique violation to PIN_TAKEN` (postgres tier): two employees of one tenant; the second `setPin('4821')` rejects with `code:'PIN_TAKEN'`, and the second employee's `pin_hash` is unchanged (still null).
  - `the same PIN in two tenants is allowed`.
  - `findByPin returns the employee and null for a wrong PIN`.
  - `startup refuses without PIN_LOOKUP_KEY`: the config validation throws a message naming `PIN_LOOKUP_KEY`.
  - Run `demo-scenario-writer.postgres.spec.ts` and the seed spec unchanged. They must stay green under the new unique index.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
  - Migration: `ADD COLUMN IF NOT EXISTS pin_lookup varchar(64)`, then `CREATE UNIQUE INDEX IF NOT EXISTS …`. Comment: argon2 hashes are salted and unsearchable, so PIN-only login needs a keyed deterministic digest. Existing PINs cannot be back-filled and must be set again.
  - `seed.ts` gives every seeded employee a **distinct** PIN (1234, 2345, 3456, 4567, … by employee order) because the old shared `'1234'` now violates the index. Grep `docs/` and tests for `1234` and update the references.
- [ ] **Step 4: Run, expect PASS**: `npx jest src/common/auth src/modules/auth && npm run test:postgres -- test/postgres/employee-pin test/postgres/demo-scenario-writer`.
- [ ] **Step 5: Commit** "Make PINs unique per restaurant through a keyed lookup digest".
- [ ] **Step 6: Mutation:** in `setPin`, write `pin_hash` without `pin_lookup`. The `PIN_TAKEN` test must fail. Restore.

### Task 5: Step "Vaš PIN za kasu"

**Files:** Modify `first-run-steps.service.ts`, the controller and the DTO. Test `first-run-steps.service.spec.ts`.

**Interfaces:**
- Consumes: Task 4 `setPin`.
- Produces: `setOwnerPin(tenantId, employeeId: string /* request.user.id */, pin: string): Promise<void>` and `POST /onboarding/steps/owner-pin {pin}`. The employee is always `request.user.id`, never taken from the body.

- [ ] **Step 1: Write the failing tests:**
  - `sets the caller's PIN and claims owner_pin`;
  - `PIN_TAKEN propagates as 409 with the Serbian message`;
  - `a body employeeId is ignored`: the DTO whitelists only `pin`, so a request with `employeeId` gets 400 from `forbidNonWhitelisted`. Assert the error detail names `employeeId`, so the test is not passing only because of the validation status code.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Set the owner's till PIN in the first-run wizard".

### Task 6: Step "Meni"

**Files:**
- Modify: `apps/cloud-api/src/modules/demo-tenant/demo-scenario.writer.ts`. Extract the `// --- catalog ---` block (lines 60–226 today) into an exported `writeDemoCatalog`. `writeDemoScenario` calls it, with no behaviour change.
- Modify: `first-run-steps.service.ts`, the controller and the DTO.
- Test: `test/postgres/onboarding-menu.postgres.spec.ts`. `demo-scenario-writer.postgres.spec.ts` must stay green.

**Interfaces:**
- Produces:
  - `writeDemoCatalog(tx: DemoTx, input: {tenantId: string; locationId: string; scenario: DemoScenario}): Promise<{products: number}>`. Stations are upserted on `(location_id, code)` and tax profiles on `(tenant_id, code)`, then looked up by code.
  - `loadMenu(tenantId, mode: 'empty'|'sample'): Promise<{copied: boolean; products: number}>`.
  - `POST /onboarding/steps/menu {mode}`. 409 "Meni već postoji, primer nije učitan." when the tenant already has products and `mode === 'sample'`.

- [ ] **Step 1: Write the failing tests:**
  - `sample copies 33 products into the tenant with photos`: expect the product count `DEMO_CATALOG_PRODUCTS.length` (33) and every product `imageUrl` non-null.
  - `a second sample load copies nothing`: call twice, expect the second `{copied:false}` and the count still 33.
  - `copied products are the tenant's own rows`: update one product's price, then load a sample into a second tenant; the second tenant's price is unchanged.
  - `sample routes items to the onboarding stations`: after Task 3, each product's station code ∈ {Kitchen, Beverages, Pastry}, and the station ids equal Task 3's ids (no duplicate stations).
  - `empty claims the step without products`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** In one transaction, `claimStep('menu', 'done', mode)` first. If the claim loses, return `{copied:false}`. If it wins and the mode is `sample`, call `writeDemoCatalog`. The product-exists 409 is a UX guard. The claim row is what makes the copy happen at most once.
- [ ] **Step 4: Run, expect PASS**, including `demo-scenario-writer`.
- [ ] **Step 5: Commit** "Offer the sample menu as an editable copy in the first-run wizard".
- [ ] **Step 6: Mutation:** skip the claim (always copy). "A second sample load copies nothing" must fail on the unique SKU or on the count. Restore.

### Task 7: Step "Stolovi"

**Files:** Modify `first-run-steps.service.ts`, the controller and the DTO. Test `test/postgres/onboarding-tables.postgres.spec.ts`.

**Interfaces:**
- Consumes: `areas_code_location_idx`, `tables_number_area_idx`.
- Produces: `createTables(tenantId, count: number /* 1..200, default 10 */): Promise<{areaId: string; created: number}>` and `POST /onboarding/steps/tables {count}`.

- [ ] **Step 1: Write the failing tests:**
  - `creates area Sala with tables 1..N`: expect area name "Sala", table numbers `[1..10]`.
  - `raising the count adds only the missing tables`: 10, then 12 → 12 tables, `created:2`.
  - `count 0 and 201 are rejected`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with ON CONFLICT DO NOTHING on both indexes. Area code `SALA`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Create tables from the first-run wizard".

### Task 8: "Prvo pokretanje" wizard in Upravljanje lokalom

**Files:**
- Create: `apps/admin-web/app/(dashboard)/prvo-pokretanje/page.tsx`, `…/prvo-pokretanje/__tests__/page.test.tsx`
- Modify: `apps/admin-web/hooks/useApi.ts` (hooks below), `hooks/index.ts`, `app/(dashboard)/page.tsx` (dashboard card), `app/(dashboard)/layout.tsx` (first-login redirect)

**Interfaces:**
- Consumes: the Tasks 1–7 routes.
- Produces: the hooks `useOnboardingProgress()`, `useOnboardingPrefill()`, `useOnboardingStep(key)` (a mutation per step) and `useSkipOnboardingStep()`.

Exact copy:
- Step titles: "Lokal", "Stanice", "Vaš PIN za kasu", "Meni", "Stolovi", "Povezivanje".
- Buttons: "Dalje", "Preskoči", "Počni sa praznim menijem", "Učitaj primer menija".
- PIN hint: "Na kasi se prijavljujete samo ovim PIN-om."
- Tables question: "Koliko stolova imate?"
- Card: "Završite prvo pokretanje".
- The "Povezivanje" step links to `/locations/connect`.

- [ ] **Step 1: Write the failing tests:**
  - `resumes at first pending step after reload`: mock progress with location and stations done → the "Vaš PIN za kasu" heading is visible.
  - `Učitaj primer menija is disabled while the request is in flight`: click twice, expect one mutation call.
  - `shows PIN_TAKEN message`: mock a 409 → the text "Ovaj PIN već koristi drugi zaposleni. Izaberite drugi." is visible.
  - `dashboard shows Završite prvo pokretanje until complete`.
  - `no UUID is rendered`: `container.textContent` does not match `/[0-9a-f]{8}-[0-9a-f]{4}-/`.
- [ ] **Step 2: Run, expect FAIL**: `$RUN 'cd apps/admin-web && npx vitest run app/\(dashboard\)/prvo-pokretanje'`.
- [ ] **Step 3: Implement** following the connect page's structure and classes. After owner activation, `layout.tsx` redirects to `/prvo-pokretanje` when `complete === false` and the path is `/`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add the Prvo pokretanje wizard to Upravljanje lokalom".

### Task 9: Copy fix: connect page to ekavian

**Files:** Modify `apps/admin-web/app/(dashboard)/locations/connect/page.tsx` and its `__tests__/page.test.tsx`.

- [ ] **Step 1: Write the failing test** `connect page copy is ekavian`. Render every step and assert none of `/Provjer|ovdje/` occurs. Assert the presence of "Provera veze" and "pa se vratite ovde".
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Replace** "Provjera veze" → "Provera veze" (the step label and the h2), "ovdje" → "ovde", "Provjerite" → "Proverite". Grep the file for `je` reflexes (`vrijeme`, `mjesto`, `bilo gdje`) and fix any hit.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Use ekavian copy on the connect page".

### Task 10: Copy fix: pos-web "Pozovite administratora"

**Files:** Modify `apps/pos-web/src/stores/pairing.ts` (`PAIRING_MESSAGES['unconfigured-gateway']`) and its test (`pairing.test.ts` or the existing store spec).

- [ ] **Step 1: Write the failing test** `no pairing message names an admin`: for every value of `PAIRING_MESSAGES`, expect `not.toMatch(/admin/i)` and `not.toMatch(/TENANT_ID/)`. Also expect `PAIRING_MESSAGES['unconfigured-gateway']` toBe the string below.
- [ ] **Step 2: Run, expect FAIL**: `$RUN 'cd apps/pos-web && npx vitest run src/stores'`.
- [ ] **Step 3: Set** it to "Gateway još nije povezan sa oblakom, pa se ovaj uređaj ne može povezati. Kod je iskorišćen — u Upravljanju lokalom napravite novi." Grep `apps/pos-web/src apps/kds-web/src apps/site-gateway/src` for `administrator` in user-facing strings and fix every hit the same way.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Remove admin wording from terminal pairing messages".

---

## Phase 2 — POS pairing rework

**Revised on 2026-10-24** against Phase 1 as built (POS `wizard-onboarding` at 99a0c16) and against pre-flight Findings 10–16 and 23–35 in `.superpowers/sdd/2026-10-19-wizard-onboarding/progress.md`. A "(Finding N)" marker shows where a finding changed the text. A "(review)" marker shows a change found while checking this revision against the code. If this text and an older ledger line disagree, this text wins. If this text and the code disagree, stop and report.

**Phase 1 as built: the names Phase 2 consumes** (read from the code at 99a0c16):
- `OnboardingService.claimStep(tx, tenantId, key: OnboardingStepKey, status: 'done'|'skipped', resultRef: string|null): Promise<boolean>`. It is an INSERT … ON CONFLICT DO UPDATE that upgrades only `skipped → done`, and it must run inside the caller's transaction. Also `setResultRef(tx, tenantId, key, ref)` and `getProgress(tenantId, exec?)`. `OnboardingModule` already exports `OnboardingService` and imports only `AuthModule` and `AuditModule`.
- Step keys: `location`, `stations`, `owner_pin`, `menu`, `tables`, `connect`. Routes: `GET /onboarding/progress`, `GET /onboarding/prefill`, `POST /onboarding/steps/{location|stations|owner_pin|menu|tables}`, `POST /onboarding/steps/:key/skip`. The controller is `@RequireModule('tenancy')` and every route is `@RequirePermission('settings.manage')`. `connect` has no route of its own; only Task 15 claims it.
- `EmployeeService.setPin(…)`, `EmployeeService.findByPin(tenantId, pin): Promise<schema.Employee|null>`, the legacy `EmployeeService.verifyPin(…)`, and `pinLookup(key, tenantId, pin)` in `common/auth/pin-lookup.ts`. `PUT /employees/:id/pin` requires `tenancy.users.manage` and is throttled to 5/min. The staff page has "Postavi PIN".
- The request principal is `request.employeeId` plus `request.tenantId`. **There is no `request.user` in cloud-api** (Findings 7, 16).
- admin-web hooks: `useOnboardingProgress`, `useOnboardingPrefill`, `useOnboardingStep(key)`, `useSkipOnboardingStep`, and the older `useGeneratePairingCode` and `usePairingCodeStatus`.
- Migrations 0039 and 0040 exist. The journal's last `when` is 1788800000000. Phase 2 has one migration, `0041`, with `when` 1788900000000.
- `PIN_LOOKUP_KEY` is already wired into `test/setup-e2e.ts`, `.github/workflows/ci.yml`, `apps/cloud-api/.env.example`, `gen-secrets.js` and the NAS compose (Task 4).
- "Šank" exists only in first-run tenants. The seed and the demo still say "Piće". Spec decision 9 accepts this, so it is not a defect (Finding 35).

**Batching (token economy).** Three pairs are merged, each into one task with one review:
- **Task 21+22, "Gateway link lifecycle".** Both tasks edit `device-auth.ts`, `cloud-link.ts` and the heartbeat 401 handling, and Finding 26 makes `isLinked()` depend on the revoked state. Split, the second task would re-edit the first one's guard.
- **Task 24+25, "pos-web on the gateway".** Same app and same build mode. One Playwright run proves both pairing and PIN login, instead of two.
- **Task 27+28, "Connect wizard with live status and device actions".** Same page and same test file. Task 28's row actions would otherwise rewrite the test Task 27 just wrote.

These are **not** merged: 12 and 13, 16 and 17, 18 and 19. Each of them carries its own tenant, authority or tracker guard with its own mutation, and a combined review would hide one. A merged task keeps every TDD step, mutation and browser-tier run of its source tasks.

**Order and prerequisites.** 11 → 12 → 13 → 14 → 15 → 16 → 17 → 18 → 19 → 20 → 21+22 → 23 → 24+25 → 26 → 27+28 → 29 → 30 → 31. Tasks 11–22 need only Task 0B's `spike-b.md`. Task 23 and everything after it wait for Task 0A's results (the owner hardware test), because the start page, the gateway-origin apps and the QR fallback depend on them.

### Task 11: Grant and device schema, 8-character codes, NULL-credential hardening

**Files:**
- First commit of the task: cherry-pick `9b6e88a` ("Emit @pos/contracts as ES modules too so bundlers can import it at runtime": `packages/contracts/package.json` and `packages/contracts/tsconfig.esm.json`) from branch `table-name-size`. It is **not** on `menu-images` or `master`. At 99a0c16 the package builds CommonJS only (`"build": "tsc"`, a single `default` export), which Vite cannot named-import at runtime. Cherry-picking the identical patch keeps a later merge of `table-name-size` clean. (Finding 10)
- Create: `apps/cloud-api/src/database/migrations/0041_device_grants.sql`, plus the journal entry `{idx:41, version:'7', when:1788900000000, tag:'0041_device_grants', breakpoints:true}`
- Modify: `schema/index.ts`; `modules/devices/device.service.ts` (`generatePairingCode`, `claimPairingCode`, `heartbeat`, `getUpdateChannel`)
- Create: `packages/contracts/src/pairing-code.ts`, exported from the package index
- Test: `packages/contracts/src/pairing-code.test.ts`, `modules/devices/device.service.spec.ts`, `test/postgres/device-grants-schema.postgres.spec.ts`

**Who consumes `@pos/contracts`** (Finding 10). Today cloud-api, admin-web, pos-web, cloud-worker and owner-mobile depend on it. kds-web does not, so Task 26 adds the dependency and regenerates the lockfile. site-gateway does not depend on it and does not need to: it forwards the code, and the cloud normalizes and hashes it in one place (Task 19). pos-web's runtime import is proven by the browser tier in Task 24+25.

**Interfaces:**
- Produces:
  - `device_pairing_codes` gains `authority_device_id uuid NULL REFERENCES devices(id)`, `kitchen_station_id uuid NULL REFERENCES kitchen_stations(id) ON DELETE SET NULL` and `display_name varchar(150) NULL`. This is a new column, not `station_id` reused: on `devices`, `station_id` already means the physical terminal identifier from `RedeemPairingCodeDto.stationId`. (Finding 11)
  - `devices` gains:
    - `parent_device_id uuid NULL REFERENCES devices(id)`
    - `locator_hash varchar(128) NULL`
    - `lan_urls jsonb NULL`
    - `paired_offline boolean NOT NULL DEFAULT false`
    - `kitchen_station_id uuid NULL REFERENCES kitchen_stations(id) ON DELETE SET NULL` (Finding 11)
    - `gateway_seen_at timestamptz NULL`: the gateway-clock time a terminal was last reported. It is used only to detect that a report advanced, and it is never shown or compared with cloud time. (Finding 14)
    - `legacy_terminal_count integer NOT NULL DEFAULT 0`, on the gateway row (Finding 13; Task 15 fills it)
    - `credential_hash DROP NOT NULL`, plus `CHECK (credential_hash IS NOT NULL OR parent_device_id IS NOT NULL)`, added through `DO $$ … EXCEPTION WHEN duplicate_object`.
  - Table `gateway_announcements(announce_id varchar(64) PRIMARY KEY, public_ip varchar(64) NOT NULL, lan_urls jsonb NOT NULL, hostname varchar(100) NOT NULL, last_seen_at timestamptz NOT NULL)`, with an index on `(public_ip, last_seen_at)`.
  - `pairing-code.ts`:
    - `PAIRING_CODE_ALPHABET`, `PAIRING_CODE_LENGTH = 8`;
    - `generatePairingCode(): string` (`globalThis.crypto.getRandomValues`, byte % 32; unbiased only because 32 divides 256);
    - `normalizeCode(input: string): string`: strip whitespace and `-`, then uppercase. **No `0→O`/`1→I` mapping.** The alphabet holds none of `0`, `1`, `O`, `I`, so a mapped character could never validate (Finding 25);
    - `isWellFormedCode(input: string): boolean`: `normalizeCode(input)` matches `/^[A-HJ-NP-Z2-9]{8}$/`;
    - `formatCode(code): string` (`'K7QM3XPA'` → `'K7QM 3XPA'`).
  - `schema.Device.credentialHash` becomes `string | null`. `toPublicDevice` already destructures it away and needs no other change.
  - `heartbeat` and `getUpdateChannel` return the uniform 401 for `credential_hash IS NULL` **before** `Buffer.from(device.credentialHash, 'hex')` (device.service.ts, at the two compare sites). `SyncDeviceAuthGuard` already rejects `!device.credentialHash` (guard line 83). It stays as it is and gets no new test, because that test could never be RED. (Finding 11)

- [ ] **Step 1: Write the failing tests:**
  - `generatePairingCode yields 8 characters from the alphabet`: 1,000 codes, each matching `/^[A-HJ-NP-Z2-9]{8}$/`.
  - `alphabet length divides 256`: expect `256 % PAIRING_CODE_ALPHABET.length` toBe 0. This guards the unbiased modulo.
  - `normalizeCode strips spaces and hyphens and uppercases`: `' k7qm-3xpa '` → `'K7QM3XPA'`.
  - `a typed zero is refused, not guessed`: `isWellFormedCode('K7QM0XPA')` is false. (Finding 25)
  - `heartbeat rejects a terminal row with a null credential hash`: a row with a parent and a NULL hash; `heartbeat(id,{credential:'x'})` → UnauthorizedException, and no TypeError from `Buffer.from(null)`.
  - `getUpdateChannel rejects a terminal row with a null credential hash`. (Finding 11)
  - `the check constraint refuses a parentless row without credential` (postgres tier): insert → rejects with a check violation.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
  - Cherry-pick `9b6e88a`, then rebuild with `npm run build --prefix packages/contracts`. Confirm that both `dist/index.js` and `dist/esm/pairing-code.js` exist. Run this build before every cloud-api, pos-web, kds-web or admin-web run in Phase 2, as CLAUDE.md requires.
  - Replace the module-level generator in `device.service.ts` with the `@pos/contracts` one.
  - `claimPairingCode` hashes `normalizeCode(data.code)`.
- [ ] **Step 4: Run, expect PASS**:
  - `$RUN 'npm run build --prefix packages/contracts && cd packages/contracts && npx vitest run src/pairing-code.test.ts'`;
  - `$RUN 'cd apps/cloud-api && npx tsc --noEmit && npx jest src/modules/devices src/database/migration-integrity.spec.ts && npm run test:postgres -- test/postgres/device-grants-schema test/postgres/migrations'`.
- [ ] **Step 5: Commit** "Extend pairing codes into grants and harden credential lookups against terminal rows".
- [ ] **Step 6: Mutation:** remove the NULL-hash early return in `heartbeat`. The test must fail with a TypeError or a non-401 result. Restore.

### Task 12: Issue terminal codes bound to a gateway

**Files:** Modify `modules/devices/device.dto.ts` (`GeneratePairingCodeDto`), `device.service.ts` (`generatePairingCode`) and `device.controller.ts`. Test `device.service.spec.ts`, `test/postgres/terminal-grants.postgres.spec.ts`.

**Interfaces:**
- Produces: `POST /devices/pairing-codes`, body `{locationId, deviceType, gatewayDeviceId?, kitchenStationId?, displayName?}`.
  - The tenant is `request.tenantId`. A body `tenantId` keeps today's behaviour: the controller overwrites it with `request.tenantId`, so it is never the scope. (review: the earlier "must equal or 400" would have changed a working contract for no gain.)
  - All six existing `DEVICE_TYPES` stay issuable. Only `pos` and `kds` change. (Finding 30)
  - `pos`/`kds` **require** `gatewayDeviceId`: an active `site_gateway` of the same tenant **and** location. Otherwise 400 "Gateway nije pronađen za ovaj lokal.".
  - The other types (`site_gateway`, `backoffice_terminal`, `print_agent`, `owner_mobile`) behave as today. A `gatewayDeviceId` on them is a 400.
  - `kitchenStationId` is allowed only for `kds`, and must be a kitchen station of that location and tenant. Otherwise 400 "Stanica ne pripada ovom lokalu.". (Finding 11)
  - The response is `{pairingCodeId, code, displayCode, deviceType, expiresAt}`, where `displayCode = formatCode(code)`.

- [ ] **Step 1: Write the failing tests:**
  - `pos code without gatewayDeviceId is refused`.
  - `gateway of another tenant is refused`: tenant B's gateway id passed by A. Assert 400 and no row inserted.
  - `gateway of another location of the same tenant is refused`.
  - `kds code with a station of another location is refused`.
  - `stores authority, kitchen station and name on the grant`.
  - `a backoffice_terminal code is still issued without a gateway`. (Finding 30)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Both checks are single SELECTs filtered on `tenantId`. This is read-only validation; the claim in Task 13 is the write guard.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Bind till and kitchen codes to their gateway".
- [ ] **Step 6: Mutation:** drop the tenant predicate on the gateway lookup. The "another tenant" test must fail. Restore.

### Task 13: Gateway claims a terminal grant; re-link guard on gateway codes

**Files:**
- Create: `apps/cloud-api/src/modules/devices/gateway-device-auth.guard.ts`
- Modify: `device.service.ts` (`claimTerminalGrant`; `redeemPairingCode` gains `expectedTenantId?`), `device.controller.ts`, `device.dto.ts`
- Test: `device.service.spec.ts`, `test/postgres/terminal-claim-concurrency.postgres.spec.ts`, `device.e2e-spec.ts`

**Interfaces:**
- Produces:
  - `GatewayDeviceAuthGuard`: reads `X-Device-ID`/`X-Device-Credential`; requires an active `site_gateway` with a non-null hash; sets `request.gateway: AuthenticatedGateway = {id, tenantId, locationId}`; uniform 401.
  - `DeviceService.claimTerminalGrant(gateway: AuthenticatedGateway, input: {code: string; name?: string; platform?: string; appVersion?: string}): Promise<TerminalClaimResult>`, where `TerminalClaimResult = {deviceId: string; deviceType:'pos'|'kds'; name: string; kitchenStationId: string|null; tenantId: string; locationId: string|null; locatorToken: string}`. (Finding 11)
  - The claim is a conditional UPDATE: `code_hash = $h AND redeemed_at IS NULL AND expires_at > now() AND authority_device_id = $gateway AND tenant_id = $gatewayTenant`.
  - When no row comes back, the grant stays unclaimed, and a **read-only** lookup by `code_hash` in the same transaction picks the reason. This is not check-then-write, because the conditional UPDATE has already decided. (Finding 24)
    - An unknown, expired or used code → `400 {code:'INVALID_CODE', message:'Kod nije ispravan ili je istekao.'}`.
    - A live grant bound to another gateway, of any tenant → `400 {code:'CODE_OTHER_LOCATION', message:'Ovaj kod je napravljen za drugi lokal.'}`.
  - In the same transaction, insert the terminal row: `credential_hash NULL`, `parent_device_id = gateway.id`, `kitchen_station_id = grant.kitchen_station_id`, `locator_hash = sha256(locatorToken)`, `name = grant.display_name ?? input.name ?? '<Kasa|Kuhinjski ekran> <n>'`.
  - `POST /devices/pairing-codes/claim-terminal` (`@SkipAuth @SkipTenancy`, `GatewayDeviceAuthGuard`, throttle 10/min).
  - `redeemPairingCode({…, expectedTenantId?})`: when it is set and differs from the grant's tenant, fail with `BadRequestException({code:'TENANT_MISMATCH', message:'Ovaj kod je za drugi lokal; gateway ima neposlate račune svog lokala.'})`. The condition sits **inside** the conditional UPDATE's WHERE, so the code stays unclaimed. Today's `claimPairingCode` reads, inserts the device and only then runs the conditional UPDATE, so the device insert must stay inside the transaction that the failed UPDATE rolls back. (Finding 34)

- [ ] **Step 1: Write the failing tests:**
  - `claim by another gateway is refused and leaves the grant unclaimed`: gateway G2 (same tenant, other location) claims G1's code → 400 `CODE_OTHER_LOCATION`; then `redeemed_at` is null and G1's claim succeeds.
  - `a gateway of another tenant cannot claim, and gets CODE_OTHER_LOCATION`: gateway G_B of tenant B claims tenant A's code → 400 with that code, `redeemed_at` null, and G_A's claim then succeeds. (Finding 24)
  - `a rejected claim leaves no device row`, for both `claimTerminalGrant` and `redeemPairingCode` with an `expectedTenantId` mismatch: the `devices` count is equal before and after. (Finding 34)
  - `two concurrent claims produce exactly one terminal` (real Postgres; uses `requireRealConcurrency()`): `Promise.allSettled` of two claims → one fulfilled, one rejected, one device row with this parent.
  - `the terminal row has the gateway as parent, the grant's kitchen station and no credential`.
  - `expectedTenantId mismatch keeps the gateway code unclaimed`.
  - e2e `claim-terminal with a revoked gateway credential returns 401`.
- [ ] **Step 2: Run, expect FAIL**, including the real-PG run (see Test commands).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** Report whether the concurrency spec ran on real Postgres or was refused.
- [ ] **Step 5: Commit** "Let a gateway claim a terminal grant as the single claim point".
- [ ] **Step 6: Mutation:** remove `authority_device_id = $gateway` from the WHERE. "claim by another gateway" must fail. Restore.

### Task 14: Locate, announce and where

**Files:**
- Create: `apps/cloud-api/src/modules/onboarding/locate.{service,controller}.ts`
- Modify: `onboarding.module.ts`; `src/main.ts` and `src/config/config.schema.ts` (`TRUST_PROXY_HOPS`, Finding 23)
- Test: `locate.service.spec.ts`, `test/postgres/locate.postgres.spec.ts`, `test/trust-proxy.e2e-spec.ts`

**Interfaces:**
- Produces, all `@SkipAuth @SkipTenancy`. Give `LocateController` a module marker or an exemption in the form `module-marker-coverage.spec.ts` accepts, with its reason. Task 1's controller tripped that spec once already. (review)
  - `POST /onboarding/locate {code}`, throttle 10/min/IP. A code that fails `isWellFormedCode` is `not_found` without a database read. Returns `LocateResult`:
    - `{kind:'terminal'; url: string; stale: boolean}`. `url` = the gateway's first `lan_urls` entry + `/kasa/` or `/kuhinja/` + `#kod=<normalized>`. `stale` = gateway `last_seen_at` older than 2 min.
    - `{kind:'gateway'; candidates: {url: string; hostname: string}[]}`: announcements from the caller IP within 10 min, `url` + `/#kod=`.
    - `{kind:'none'; reason:'not_found'|'no_gateway_seen'}`.
    - It **never** updates the grant.
  - `POST /onboarding/gateways/announce {announceId (16–64 chars), lanUrls: string[1..4], hostname}`, throttle 6/min/IP. Upsert on `announce_id` with `public_ip = request.ip`.
  - `POST /onboarding/devices/where {locatorToken}`, throttle 30/min/IP. Returns `{url}` from the parent gateway's latest `lan_urls`, or 404.
  - Caller IP is `request.ip`. Express `trust proxy` is set nowhere today. A new config value `TRUST_PROXY_HOPS` (an integer ≥ 0, default `0`, which keeps today's behaviour) makes `main.ts` call `app.set('trust proxy', hops)` only when it is above 0, with a comment. Setting it moves **every** IP-keyed throttle to a new bucket, so Task 31 sets it only after measuring the NAS topology. (Finding 23)

- [ ] **Step 1: Write the failing tests:**
  - `locate does not consume the code`: locate, then `claimTerminalGrant` succeeds.
  - `locate of an expired code is not_found`.
  - `unlinked gateways are visible only from the same public IP`: announce from IP A, locate a gateway code from IP B → `no_gateway_seen`; from A → one candidate.
  - `where returns the latest heartbeat URL`: update the gateway `lan_urls`, and `where` returns the new URL.
  - `announcements older than 10 minutes are ignored`. Use an injected clock, not wall time, so the result does not depend on the runner's timezone.
  - e2e `X-Forwarded-For is ignored at 0 hops and used at 1`. (Finding 23)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** The service takes `now: () => Date` injected, defaulting to `() => new Date()`.
- [ ] **Step 4: Run, expect PASS**, plus `module-marker-coverage.spec.ts`, `skip-auth-tenancy-matrix.spec.ts` and `throttle-enforcement.e2e-spec.ts` unchanged.
- [ ] **Step 5: Commit** "Find a device's gateway from its code".

### Task 15: Heartbeat in both directions (cloud)

**Files:**
- Modify: `device.dto.ts` (`DeviceHeartbeatDto`), `device.service.ts` (`heartbeat`, `getUpdateChannel`), `device.controller.ts` (heartbeat throttle), `devices.module.ts` (imports `OnboardingModule`; Finding 21)
- Create: `modules/devices/device-id-throttle.guard.ts`, following `CrashThrottleGuard`'s in-memory pattern (Finding 12)
- Test: `device.service.spec.ts`, `device-id-throttle.guard.spec.ts`, `test/postgres/heartbeat-terminals.postgres.spec.ts`, `device.e2e-spec.ts`

**Interfaces:**
- Produces:
  - Body: `{credential, lanUrls?: string[] (≤4, http(s) URLs), appVersion?: string, terminals?: {id: string; lastSeenAt: string|null; appVersion?: string|null; offlinePaired?: {deviceType:'pos'|'kds'; name: string}}[] (≤100), legacyTerminalCount?: number (0..500)}`. (Finding 13)
  - Response: `{deviceId, lastSeenAt, nextHeartbeatSec: 5|45, revokedTerminalIds: string[]}`.
  - **Throttle** (Finding 12). `@Throttle` on `POST /devices/:id/heartbeat` becomes 120 per 60 s per IP, a ceiling for several gateways behind one NAT. A new route guard `DeviceIdThrottleGuard` allows 30 per 60 s keyed by `:id` and answers 429 with `Retry-After`. At the 5 s cadence a gateway sends 12 a minute, which leaves 2.5× headroom for jitter and retries. Today's 12 per 60 s per IP equals the 5 s cadence exactly, so any jitter returns 429.
  - **Revoked** (Finding 27). Check the credential first, then the status. A revoked device that presents a valid credential gets `401 {code:'DEVICE_REVOKED', message:'Device is revoked'}`. Every other failure stays the uniform 401 with no code. Today the revoked check runs before the credential comparison, so anyone who knows a device id learns that it is revoked. Use the same order in `getUpdateChannel`.
  - **Terminal last-seen on cloud time** (Finding 14). `lastSeenAt` is the gateway's clock. One `UPDATE … FROM (VALUES …)` sets `gateway_seen_at = reported` and `last_seen_at = now()`, `WHERE id = ANY($ids) AND parent_device_id = $gateway AND tenant_id = $tenant AND reported IS NOT NULL AND (gateway_seen_at IS NULL OR gateway_seen_at < reported)`. A report that did not advance changes nothing. Gateway time is never compared with cloud time.
  - An `offlinePaired` entry with an unknown id is inserted with `paired_offline = true` and `parent_device_id = $gateway` through INSERT ON CONFLICT (id) DO NOTHING.
  - `legacyTerminalCount` is stored on the gateway's own row (Task 11 column). Those are pre-v18 local rows with no type; Task 27+28 shows them as a count, never as named devices. (Finding 13)
  - `revokedTerminalIds` = revoked children of this gateway.
  - `nextHeartbeatSec` is 5 while the tenant has an unclaimed, unexpired grant with `authority_device_id` = this gateway, and 45 otherwise.
  - **Connect evidence.** When a terminal's cloud `last_seen_at` is later than its grant's `redeemed_at` (both cloud time), the service calls `OnboardingService.claimStep(tx, tenantId, 'connect', 'done', gatewayId)` in the heartbeat's transaction. That claim also upgrades a skipped `connect`. It is the evidence that ends "Prvo pokretanje".

- [ ] **Step 1: Write the failing tests:**
  - `reports 5 seconds while a grant bound to this gateway is open, 45 otherwise`;
  - `a terminal id of another gateway is not updated`: the id of G2's child in G1's report → G2's child `last_seen_at` unchanged;
  - `a repeated lastSeenAt does not refresh last_seen_at`. (Finding 14)
  - `connect is claimed on cloud time, whatever the gateway clock says`: the gateway clock is one hour behind; its first advancing report after the claim claims `connect`, and a non-advancing report before that leaves it pending. (Finding 14)
  - `offline-paired terminal appears as a child marked paired_offline`;
  - `legacyTerminalCount is stored on the gateway row`; (Finding 13)
  - `revoked children are returned`;
  - `a revoked device with a valid credential gets DEVICE_REVOKED, a wrong credential gets the uniform 401 without a code`; (Finding 27)
  - e2e `heartbeat allows 30 per minute per device id and answers 429 with Retry-After on the 31st`; (Finding 12)
  - `old gateways that send only a credential still get 200`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** Check that `DevicesModule → OnboardingModule` adds no import cycle.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Carry LAN addresses, terminals and revocations on the gateway heartbeat".
- [ ] **Step 6: Mutation:** drop `parent_device_id = $gateway` from the terminal update. The cross-gateway test must fail. Restore.

### Task 16: Gateway-terminal principal in cloud-api

**Files** (the complete list; Finding 16):
- Create:
  - `apps/cloud-api/src/common/auth/gateway-auth.ts`: `authenticateGateway(db, id, credential)`, extracted from Task 13's `GatewayDeviceAuthGuard`, which then calls it;
  - `common/auth/gateway-terminal.guard.ts`;
  - `common/guards/terminal-aware-throttler.guard.ts` (Finding 15).
- Modify:
  - `app.module.ts`. Nest runs APP_GUARDs in registration order. The new order is `GatewayTerminalGuard` → `TerminalAwareThrottlerGuard` (it replaces `ThrottlerGuard`) → `ProxyIdentityGuard` → `JwtAuthGuard` → the rest unchanged. (Finding 15)
  - `common/auth/proxy-identity.service.ts`. `identifyRequest`, `isCookieCapable` and `expectedOrigin` recognise an authenticated terminal as `posWeb` or `kdsWeb` by its type: cookie-capable, with the Origin check delegated to the gateway. Without this, verify-pin answers a gateway call with `accessToken` in the body, and Task 18's Set-Cookie rewrite would carry nothing.
  - `common/guards/jwt-auth.guard.ts`. The kds principal passes without a JWT. For pos, compare `request.tenantId` with `gatewayTerminal.tenantId` **right after** this guard sets `request.tenantId` from the token, and answer the uniform 401 on a mismatch. A comparison inside the new guard would be overwritten.
  - `common/guards/permission.guard.ts`. With no `employeeId` and `request.gatewayTerminal?.terminalType === 'kds'`, allow only `KDS_TERMINAL_PERMISSIONS = ['kds.orders.view','kds.bump_ticket','kds.recall_ticket']`. **Not** `kds.manage_station`. Everything else denies as today.
  - `modules/kds/kds.controller.ts` and `kds.service.ts`: the principal's `locationId` overrides `query.locationId`.
  - `modules/kds/kds.gateway.ts`: `ClientState` carries `principal: {kind:'employee'; employeeId} | {kind:'kdsTerminal'; terminalId; locationId}`, and `handleConnection` and `checkPermission` branch on it.
  - `modules/auth/auth.controller.ts` (`POST /auth/ws-ticket`) and `modules/auth/ws-ticket.store.ts`: a ticket can carry the kds terminal principal.
  - The CSRF interceptor stays unchanged. pos-web and kds-web already send `x-csrf-token` in cookie mode, so a terminal request without it is still refused. (review: the earlier text exempted CSRF, and nothing needs that.)
- Test: `common/auth/gateway-terminal.guard.spec.ts`, `common/guards/terminal-aware-throttler.guard.spec.ts`, `test/gateway-terminal.e2e-spec.ts`

**Interfaces:**
- Consumes: Task 13's gateway credential check.
- Produces:
  - Request headers from the gateway: `x-device-id`, `x-device-credential` (the gateway's) and `x-terminal-id`.
  - `request.gatewayTerminal: GatewayTerminalPrincipal = {gatewayId, terminalId, terminalType:'pos'|'kds', tenantId, locationId, kitchenStationId: string|null}`, set only for an active child (`parent_device_id` = the gateway) of an active gateway. For kds the guard also sets `request.tenantId`. No synthetic `request.user`.
  - When `x-terminal-id` is present and the check fails, the answer is the uniform 401. Failed checks are counted per IP in memory, and 20 a minute answers 429 before any database work. That bounds the path that running ahead of the throttler would otherwise leave open.
  - `TerminalAwareThrottlerGuard.getTracker` returns `terminal:<terminalId>` when `gatewayTerminal` is set, and `req.ip` otherwise. Every till of a restaurant reaches the cloud from the gateway's one address, so without this every existing route limit would be shared by the whole restaurant. (Finding 15)
  - Requests without `x-terminal-id` are untouched.

- [ ] **Step 1: Write the failing tests:**
  - `kds terminal reads only its gateway's location board`: two locations; the board via terminal T1 returns only location 1 tickets, even with `?locationId=<location 2>` in the query (a distinguishing fixture).
  - `kds terminal cannot manage stations`: `POST /kds/stations` → 403.
  - `a ws-ticket issued to a kds terminal carries its location, and the socket refuses another location's board`.
  - `pos terminal with an employee of another tenant is 401`.
  - `terminal of a revoked gateway is 401`.
  - `a terminal id that is not a child of the presenting gateway is 401`.
  - `two terminals of one gateway have separate rate-limit buckets`: exhaust a 5/min route through T1; T2 is not answered 429. (Finding 15)
  - `twenty failed terminal authentications from one IP answer 429 without a database lookup`.
- [ ] **Step 2: Run, expect FAIL**: `npx jest src/common && npx jest --config ./test/jest-e2e.json test/gateway-terminal`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, plus these unchanged: `auth-guard-order.e2e-spec.ts`, `throttle-enforcement.e2e-spec.ts`, `rbac-enforcement.e2e-spec.ts`, `kds.gateway.permissions.spec.ts`, `auth-login.e2e-spec.ts`.
- [ ] **Step 5: Commit** "Authenticate gateway terminals in cloud-api through their gateway".
- [ ] **Step 6: Mutations**, each as separate commands:
  - skip the parent check. "not a child of the presenting gateway" must fail. Restore.
  - make `getTracker` always return `req.ip`. "separate rate-limit buckets" must fail. Restore.

### Task 17: PIN-only login on a paired till (part 2), with attempt limits

**Files:**
- Modify: `modules/auth/employee.controller.ts` (`verifyPin`, plus a new `verifyManagerPin`), `auth.dto.ts` (`VerifyPinDto`, `VerifyManagerPinDto`), `config/config.schema.ts` (`LEGACY_PIN_LOGIN_ENABLED`, default `false`)
- Modify, so that nothing loses login (Finding 33): `test/setup-e2e.ts` and `.github/workflows/ci.yml` (`LEGACY_PIN_LOGIN_ENABLED=true` for the existing legacy-path suites), and `apps/cloud-api/.env.example` (`true` for local development). Read pos-web's Playwright `login.spec.ts`. If it mocks verify-pin, it is unaffected; if it reaches a real cloud, set the flag there too. Report which.
- Create: `modules/auth/pin-attempt-limiter.ts` (Finding 15)
- Test: `employee.controller.spec.ts`, `pin-attempt-limiter.spec.ts`, `test/verify-pin-gateway.e2e-spec.ts`

**Interfaces:**
- Consumes: Task 4 `findByPin`; Task 16 `request.gatewayTerminal` and its per-terminal tracker.
- Produces:
  - `POST /employees/verify-pin`:
    - With `request.gatewayTerminal?.terminalType === 'pos'`: the body is `{pin}` only. Tenant = `gatewayTerminal.tenantId`. An employee whose `location_id` is non-null and ≠ `gatewayTerminal.locationId` → `{verified:false}`.
    - With a `kds` terminal: 403. A kitchen screen has no staff session. (review)
    - Without a terminal and with `LEGACY_PIN_LOGIN_ENABLED`: the old `{tenantId, employeeCode, pin}` path, unchanged.
    - Otherwise: 401.
    - The route keeps `@Throttle` 5/min. After Task 16 that limit is per terminal on the terminal path and per IP on the legacy path. (Finding 15)
  - `PinAttemptLimiter` (Finding 15). A failure is `findByPin` returning null, or the location rule refusing.
    - Per terminal: after 5 consecutive failures, the terminal is locked for 60 s. Each further lock doubles, up to 15 min. A success resets it.
    - Per tenant: 30 failures in a rolling 15 min, across all its terminals, lock PIN login for the whole tenant for 5 min. This bounds PIN-only guessing, which is now one guess over the tenant's whole PIN space instead of one employee code plus PIN.
    - While locked, the answer is `429 {code:'PIN_LOCKED', message:'Previše pogrešnih PIN-ova. Pokušajte ponovo za <n> min.'}`, and `findByPin` is **not** called, so a locked terminal is no oracle.
    - Storage is in memory, in one process: the same documented limitation as the global throttler and `CrashThrottleGuard`. N replicas mean N × the limits, and a restart resets the counters. Say so in the file's comment. The clock is injected.
  - `POST /employees/verify-manager-pin {pin}`, on the **kds terminal path only**, with the same limiter and throttle. It returns `{allowed: boolean}`: true when the PIN's employee passes the tenant and location rules and `rbacService.canAccess(tenantId, employeeId, 'settings.manage')`. It issues no session and sets no cookie. (review: Task 26's "PIN menadžera" dialog cannot use verify-pin, which creates a till session and is refused on a kds terminal.)

- [ ] **Step 1: Write the failing tests:**
  - `pin alone logs in through a paired till`;
  - `a body tenantId is ignored on the terminal path`: the body names tenant B, and the employee of the gateway tenant A logs in; B's employee with the same PIN does not;
  - `employee bound to another location is refused`;
  - `legacy body is refused when LEGACY_PIN_LOGIN_ENABLED is false`;
  - `employee without pin_lookup cannot log in by PIN`: expect `{verified:false}`;
  - `a kds terminal on verify-pin is 403`;
  - `a second terminal is not locked by the first terminal's failures`; (Finding 15)
  - `thirty failures across terminals lock the tenant, and another tenant is unaffected`; (Finding 15)
  - `a locked terminal gets PIN_LOCKED without a PIN lookup`: a spy on `findByPin` is not called;
  - `a success resets the terminal's failure count`;
  - `verify-manager-pin allows a settings.manage employee, refuses others, and sets no cookie`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** `VerifyPinDto` becomes `{pin}` plus optional legacy fields, validated per path.
- [ ] **Step 4: Run, expect PASS**, plus the existing legacy verify-pin specs unchanged.
- [ ] **Step 5: Commit** "Log staff in on a paired till with the PIN alone, with attempt limits".
- [ ] **Step 6: Mutation:** key the per-terminal counter by tenant. "a second terminal is not locked" must fail. Restore.

### Task 18: Gateway serves the apps and proxies the cloud

**Files:**
- Modify: `apps/site-gateway/package.json` (`@fastify/static`, `@fastify/http-proxy` at the versions Task 0B recorded, plus `ws` if 0B required a hand-written upgrade proxy), `pnpm-lock.yaml` (regenerated on the NAS)
- Create: `apps/site-gateway/src/api/app-hosting.ts`, `apps/site-gateway/src/api/cloud-proxy.ts`
- Modify: `src/core/device-auth.ts` (GET static prefixes `/kasa/` and `/kuhinja/` exempt; a new `TERMINAL_PROXY_PREFIXES` authenticated by terminal credential), `src/main.ts` (helmet options per prefix; Finding 14), `src/config/index.ts` (`POS_WEB_DIST`, `KDS_WEB_DIST`), and `infrastructure/nas/Dockerfile.node` or a gateway Dockerfile that builds pos-web and kds-web with `VITE_SERVED_BY_GATEWAY=1` and copies their `dist`
- Test: `src/api/app-hosting.test.ts`, `src/api/cloud-proxy.test.ts`, `src/api/inbound-auth.test.ts`

**Interfaces:**
- Consumes: the pos-web and kds-web builds (Tasks 24+25 and 26 set `base: '/kasa/'` and `'/kuhinja/'` when `VITE_SERVED_BY_GATEWAY=1`).
- Produces:
  - `registerAppHosting(gateway, {posDist, kdsDist})`: SPA fallback to `index.html` inside each prefix.
  - **Headers** (Finding 14). `@fastify/helmet` is registered globally with its defaults (`main.ts:174`). Their CSP includes `upgrade-insecure-requests`, which on a plain-http LAN origin rewrites every asset request to https, so the app never loads. For `/kasa/*` and `/kuhinja/*`, start from helmet's default CSP **without** `upgrade-insecure-requests`, and add to `img-src` the menu-image origin the apps already load (read it from pos-web's image URL code). Change anything else only with a failing test.
  - `registerCloudProxy(gateway, {cloudApiUrl, deviceId, deviceCredential})`:
    - `/api/backend/*` → `${cloudApiUrl}/api/v1/*`, and `/ws/kds` → the cloud WebSocket;
    - adds `x-device-id`/`x-device-credential` (the gateway's) and `x-terminal-id` = `request.device.id`;
    - strips any incoming `x-device-*`, `x-terminal-id`, `x-proxy-identity` and `x-client-cookie-capable` from the client before forwarding (Finding 16: cloud-api now trusts the gateway-terminal principal for cookie capability);
    - removes `Secure` and `Domain` from `Set-Cookie`;
    - rejects with 403 when `Origin` is present and ≠ `http://<Host>`.
  - Proxied routes require an authenticated terminal (the default-deny hook). `/employees/verify-pin` therefore works only from a paired till.

- [ ] **Step 1: Write the failing tests:**
  - `serves /kasa/ index for deep links`: GET `/kasa/orders` → 200 with the html marker.
  - `/kasa/ carries a CSP without upgrade-insecure-requests`. (Finding 14)
  - `proxy forwards the gateway credential and terminal id, never the client's`: a fake upstream records headers; the client sends a forged `x-terminal-id: evil`; the upstream sees the authenticated device id.
  - `client-supplied x-proxy-identity and x-client-cookie-capable never reach the cloud`.
  - `proxy refuses a foreign Origin`.
  - `proxy rewrites Set-Cookie without Secure`.
  - `/ws/kds upgrade reaches the upstream with the gateway headers` (on the path Task 0B chose).
  - `unauthenticated proxied request is 401`.
  - `static assets need no credential`.
- [ ] **Step 2: Run, expect FAIL**: `$RUN 'cd apps/site-gateway && npx vitest run src/api'`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** The `--frozen-lockfile` install in the runner proves the lockfile.
- [ ] **Step 5: Commit** "Serve the till and kitchen apps from the gateway and proxy their cloud calls".
- [ ] **Step 6: Mutation:** forward the client's `x-terminal-id` instead of `request.device.id`. The forged-header test must fail. Restore.

### Task 19: Gateway redeem-through

**Files:**
- Modify: `src/api/routes.ts` (new route), `src/components/device-pairing.ts` (`insertCloudPairedDevice`), `src/core/device-auth.ts` (exempt `POST /api/pairing/redeem`)
- Modify: `src/database/schema.sql` and `src/database/migrate.ts`. `SCHEMA_VERSION` goes from 17 to 18, and `device` gains `device_type TEXT NULL` (`'pos'|'kds'`), `origin TEXT NOT NULL DEFAULT 'local'` (`'local'|'cloud'`), `last_seen_at TEXT NULL` and `app_version TEXT NULL`. The gateway has no column today for what Tasks 20, 27+28 and 30 report. (Finding 13)
- Test: `src/components/device-pairing.test.ts`, `src/api/pairing-redeem.test.ts`, `src/database/migrate.test.ts`

**Interfaces:**
- Consumes: Task 13 `POST /devices/pairing-codes/claim-terminal`.
- Produces: `POST /api/pairing/redeem {code: string, name?: string}`, sharing `pairingLimiter` with `/verify`.
  - The gateway strips whitespace and `-` and uppercases only to check for 8 characters. It does not import `@pos/contracts`; the cloud normalizes and hashes. (Finding 10)
  - Success: insert the local `device` row with **the cloud's deviceId**, `tenant_id`/`location_id` from the claim, `device_type` from the claim, `origin = 'cloud'`, and a locally minted credential. Return `{device, credential, locatorToken, deviceType, kitchenStationId}`. (Finding 11)
  - Cloud unreachable: `503 {error:{code:'CLOUD_UNREACHABLE', message:'Nema veze sa oblakom. Proverite internet gateway-a ili zamolite menadžera da doda uređaj sa već povezane kase.'}}`.
  - Cloud 400 `INVALID_CODE`: `400 {error:{code:'INVALID_CODE', message:'Kod nije ispravan ili je istekao. U Upravljanju lokalom napravite novi.'}}`.
  - Cloud 400 `CODE_OTHER_LOCATION`: `400 {error:{code:'CODE_OTHER_LOCATION', message:'Ovaj kod je napravljen za drugi lokal. U Upravljanju lokalom ovog lokala napravite novi kod.'}}`. (Finding 24)
  - A failed local insert after a successful claim: `500` with an honest message. Log the cloud device id, so support can revoke it. Never return a credential that is not stored.

- [ ] **Step 1: Write the failing tests:**
  - `stores the cloud device id with a local credential hash`: the credential is returned once, `sha256(credential)` = the stored hash, the id equals the fake cloud's id, and `origin` is `'cloud'`;
  - `503 with the Serbian message when the cloud is down`, and no local row;
  - `a code for another restaurant shows the other-location copy`; (Finding 24)
  - `invalid code counts toward the rate limiter`;
  - `the paired terminal then authenticates on a protected route`;
  - `migrate v17 to v18 adds the columns and keeps existing rows as origin local`. (Finding 13)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Redeem terminal codes through the gateway against the cloud".

### Task 20: Gateway heartbeat worker, extended

**Files:**
- Modify: `src/components/heartbeat-worker.ts`, `src/main.ts`, `src/core/device-auth.ts` (record a terminal's use; Finding 13)
- Create: `src/components/lan-urls.ts`, `src/components/terminal-report.ts`
- Test: `heartbeat-worker.test.ts`, `lan-urls.test.ts`, `terminal-report.test.ts`, `inbound-auth.test.ts`

**Interfaces:**
- Consumes: the Task 15 body and response; the v18 `device` columns (Task 19).
- Produces:
  - `lanUrls(interfaces = os.networkInterfaces(), port: number): string[]`: private IPv4 addresses only (10/8, 172.16/12, 192.168/16), sorted, `http://<ip>:<port>`, at most 4. A `GATEWAY_PUBLIC_URL` env value, when set, goes first.
  - The device-auth hook sets `device.last_seen_at` (and `app_version` from an `x-app-version` header, if sent) on a successful authentication, at most once per 60 s per device. (Finding 13)
  - `buildTerminalReport(db): {terminals, legacyTerminalCount}`. Rows with `origin = 'cloud'` become `{id, lastSeenAt, appVersion}`. Rows with `origin = 'local'` and a `device_type` add `offlinePaired: {deviceType, name}`. Rows with `origin = 'local'` and no type are only counted, because inventing a type would be fake. (Finding 13)
  - `HeartbeatWorker` gets a `terminalReport: () => TerminalReport` provider injected. Today its config is only `{endpointUrl, credential, intervalMs}` and it has no database. (Finding 13)
  - The worker sends `{credential, lanUrls, appVersion, terminals, legacyTerminalCount}`. It schedules the next beat after `nextHeartbeatSec`, clamped to 5–300 and defaulting to 45. On 429 it waits the longer of `Retry-After` and 45 s (Finding 12). It applies `revokedTerminalIds` through `DevicePairingService.removeDevice`.

- [ ] **Step 1: Write the failing tests:**
  - `lanUrls keeps private IPv4 only`: input with `127.0.0.1`, `169.254.x`, `fe80::`, `192.168.1.20` → `['http://192.168.1.20:3100']`;
  - `honours nextHeartbeatSec of 5`: fake timers, the second fetch after 5 s;
  - `a 429 waits Retry-After or 45 s, whichever is longer`; (Finding 12)
  - `revokes terminals the cloud lists`;
  - `a garbage nextHeartbeatSec falls back to 45`;
  - `an authenticated request updates last_seen_at at most once a minute`; (Finding 13)
  - `terminal report splits cloud, offline-paired and untyped legacy rows`. (Finding 13)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Report LAN addresses and terminals on the gateway heartbeat".

### Task 21+22: Gateway link lifecycle: link without the token, setup page, announce, revoked state and re-link guard

Merged from Tasks 21 and 22 (see Batching).

**Files:**
- Modify:
  - `src/core/device-auth.ts`: move `POST /api/cloud-link` out of `ADMIN_ONLY_ROUTES` into a new `UNLINKED_ONLY_ROUTES`, which the hook allows only while `isLinked()` is false; add `GET /api/setup-status` and `GET /` to the exempt routes;
  - `src/api/cloud-link-routes.ts`;
  - `src/api/admin-page.ts`: `/` serves the setup page, which replaces today's `reply.redirect('/admin')`; and the 8 "administratorski token" strings of the remaining diagnostic page (Finding 17);
  - `src/components/heartbeat-worker.ts`: a 401 with `code:'DEVICE_REVOKED'` → `local_config.link_state='revoked'` (Finding 27);
  - `src/bootstrap/cloud-link.ts` (`linkToCloud` in the revoked state; `isLinked()`);
  - `src/components/outbox-status.ts` (`hasUnsyncedEvents()`);
  - cloud-api `modules/devices/device.service.ts` (`restaurantName` in the `redeemPairingCode` response; Finding 31) and its spec.
- Create: `src/components/announce-worker.ts`
- `src/config/index.ts` is **not** changed. `GATEWAY_ADMIN_TOKEN` is already `Type.Optional` (`config/index.ts:74`), and its absence only warns (`device-auth.ts:333`). (Finding 26)
- Test: `inbound-auth.test.ts`, `admin-page.test.ts`, `announce-worker.test.ts`, `cloud-link.test.ts`, `heartbeat-worker.test.ts`

**Interfaces:**
- Produces:
  - `isLinked()` = `cloud-link.json` exists **and** `local_config.link_state` is not `'revoked'`. A revoked gateway keeps its link file, and the old definition would block the same-tenant re-link. (Finding 26)
  - `GET /api/setup-status` → `{linked: boolean; restaurantName: string|null; locationName: string|null; licenceActivated: boolean|null; state: 'unlinked'|'linked'|'revoked'}`. No IDs.
  - At start-up the gateway logs its `lanUrls()` at info level (`Gateway adrese: …`), so whoever installed it can read the address off the console. Printing it in the Windows installer is not in this plan.
  - The setup page shows only:
    - unlinked: "Unesite kod" plus an 8-character input;
    - linked: "Povezan sa: <restaurantName> — <locationName>";
    - revoked: "Odvezan", plus the code input.
    - It reads `#kod=` and submits automatically.
  - The diagnostic page's token wording becomes "servisni token": "Servisni token gateway-a", "Unesite servisni token.", "Pogrešan servisni token.". (Finding 17)
  - `AnnounceWorker`: while unlinked, `POST ${CLOUD_API_URL}/api/v1/onboarding/gateways/announce` every 30 s, with a random `announceId` persisted in `local_config` and `lanUrls()`. It stops once linked. A failure is logged at warn level and retried, never thrown.
  - `restaurantName` is added to the cloud's `redeemPairingCode` response and to `cloud-link.json`. It is **not** added to `toPublicDevice`, which is a synchronous mapper shared by `findAll`, `findByIdPublic` and `revoke`. (Finding 31)
  - Revoked state: the heartbeat worker matches the 401's `code:'DEVICE_REVOKED'`, never its text. (Finding 27)
  - In the revoked state, `linkToCloud` renames `cloud-link.json` → `cloud-link.revoked-<ISO>.json` **only after** a successful redeem. It sends `expectedTenantId = old.tenantId` when `hasUnsyncedEvents()`.
  - On `TENANT_MISMATCH` it keeps the old file and shows "Na ovom gateway-u ima neposlatih računa — povežite ga ponovo sa istim lokalom.".
  - The outbox is never cleared by linking.

- [ ] **Step 1: Write the failing tests:**
  - `POST /api/cloud-link needs no token while unlinked`;
  - `POST /api/cloud-link is 401 without a token once linked, and 409 with one`;
  - `a revoked gateway accepts a code without a token`; (Finding 26)
  - `setup-status exposes no ids`: the response does not match the UUID regex;
  - `announce stops after linking`;
  - `without GATEWAY_ADMIN_TOKEN the outbox admin routes answer 401`. This replaces "gateway starts without GATEWAY_ADMIN_TOKEN", which is already true and could not be RED. (Finding 26)
  - `the gateway pages name no administrator`: the HTML of `/` and of the diagnostic page does not match `/administrator/i`; (Finding 17)
  - cloud `redeem response carries the restaurant name`; (Finding 31)
  - `a DEVICE_REVOKED heartbeat switches the setup state to revoked, a plain 401 does not`; (Finding 27)
  - `re-link to the same tenant keeps the outbox`;
  - `re-link to another tenant with unsynced events is refused and the old link stays`: the fake cloud returns TENANT_MISMATCH; `cloud-link.json` is unchanged and the outbox count is unchanged;
  - `re-link to another tenant with an empty outbox succeeds`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS** (gateway vitest, plus `npx jest src/modules/devices` on cloud-api).
- [ ] **Step 5: Commit**, in two commits for a readable history: "Link an unlinked gateway with its code alone" and "Never move unsynced payments to another restaurant on re-link".
- [ ] **Step 6: Mutation:** make `isLinked()` always return false. The "once linked" test must fail. Restore.

### Task 23: Cloud start page "/uredjaj"

**Needs Task 0A's results.** If 0A's Step 1 or Step 2 failed, apply 0A's "What changes the plan" first.

**Files:**
- Create: `apps/admin-web/app/uredjaj/page.tsx` (outside `(dashboard)`, no auth), `apps/admin-web/public/uredjaj-sw.js`, `apps/admin-web/app/uredjaj/__tests__/page.test.tsx`
- Modify: `apps/admin-web/app/providers.tsx`. `AuthBootstrap` skips `/uredjaj`, so a device's boot makes no `/auth/me` request and works offline. `middleware.ts` is **not** changed: its matcher covers only `/api/backend/:path*`, so pages never pass through it. (Finding 28)

**Interfaces:**
- Consumes: Task 14 `locate` and `where`; `normalizeCode` and `isWellFormedCode` from `@pos/contracts`.
- Produces: the page.
  - Stored `{gatewayUrl, locatorToken}` in localStorage key `uredjaj.v1`: online → `where` → `location.assign(url + path)`; offline → `location.assign(stored)`.
  - Otherwise it shows "Unesite kod" plus the input:
    - submit → `locate` → `terminal` or a single `gateway` candidate → `location.assign`;
    - several candidates → a list of hostnames with "Izaberite gateway";
    - `none/not_found` → "Kod nije ispravan ili je istekao.";
    - `no_gateway_seen` → "Gateway nije pronađen. Na kasi otvorite adresu prikazanu u Upravljanju lokalom ili na nalepnici gateway-a.".
  - The gateway app hands back `{gatewayUrl, locatorToken}` through a redirect to `/uredjaj#sacuvaj=<base64url json>`, which the page stores and then redirects back.

- [ ] **Step 1: Write the failing tests:**
  - `a stored device asks where before redirecting`;
  - `offline uses the stored gateway`;
  - `normalizes a typed code before locate`: `'k7qm 3xpa'` → body `{code:'K7QM3XPA'}`;
  - `shows the not-found copy`;
  - `sacuvaj fragment is stored and removed from the URL`;
  - `renders with no session and no network, and requests no /auth/me`. (Finding 28)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.** The service worker caches only `/uredjaj` and its assets.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add the device start page that finds the gateway from a code".

### Task 24+25: pos-web on the gateway origin: "Unesite kod" and PIN-only login

Merged from Tasks 24 and 25 (see Batching). **Needs Task 0A's results** (Step 3 decides where the credential lives).

**Files:**
- Modify:
  - `apps/pos-web/vite.config.ts`: `base` from `VITE_SERVED_BY_GATEWAY`, and **no `VitePWA` plugin in that mode**. Its manifest has `scope:'/'` and `start_url:'/'`, both wrong under `/kasa/`, and a service worker cannot register on a plain-http LAN origin anyway (Finding 14);
  - `src/utils/config.ts` (gateway `baseUrl` `''` in that mode);
  - `src/routes/PairingPage.tsx`, `src/stores/pairing.ts` (keep `PAIRING_MESSAGES`; Task 10 edited it);
  - `src/api/client.ts` (send `X-Device-ID`/`X-Device-Credential` on `/api/backend` calls too);
  - `src/utils/deviceCredential.ts` (store `locatorToken`);
  - `src/routes/LoginPage.tsx`, `src/stores/auth.ts` (`loginWithPin(pin)` in gateway mode).
- Test: `src/stores/pairing.test.ts`, `src/routes/PairingPage.test.tsx`, `LoginPage.test.tsx`, the `auth` store test, `e2e/tests/pairing-code.spec.ts`, `e2e/tests/pin-login.spec.ts`

**Interfaces:**
- Consumes: Task 19 `/api/pairing/redeem`; Task 23 `#sacuvaj=`; Task 17; `normalizeCode` and `isWellFormedCode` from `@pos/contracts`. This is pos-web's runtime import across a package boundary, so the browser tier is required evidence. (Finding 10)
- Produces:
  - `pair(code)`. In gateway mode, 8 well-formed characters post `{code: normalizeCode(code)}` to `/api/pairing/redeem`, and 6 digits post to the legacy `/api/pairing/verify`. This was moved here from Task 29, so the screen is written once. (Finding 29)
  - The pairing screen reads `#kod=` on load and auto-submits. `history.replaceState` removes the fragment, and after success it navigates once to `<cloud>/uredjaj#sacuvaj=…`. The heading is "Unesite kod".
  - Error copy: 503 shows the `CLOUD_UNREACHABLE` message; `CODE_OTHER_LOCATION` shows its message (Finding 24).
  - In gateway mode the login screen shows a keypad, "Unesite PIN", and no employee-code field. `loginWithPin(pin: string)` posts `{pin}`.
    - Failure: "Pogrešan PIN."
    - `{verified:false}` for an employee without `pin_lookup` gets the same message.
    - `429 PIN_LOCKED` shows the server's message. (Finding 15)

- [ ] **Step 1: Write the failing tests:**
  - `auto-submits the code from the fragment and clears it`;
  - `submits the normalized code`: typing `k7qm 3xpa` posts `{code:'K7QM3XPA'}`;
  - `pairing screen routes 6 digits to verify and 8 characters to redeem`; (Finding 29)
  - `sends device headers on cloud API calls in gateway mode`;
  - `a 503 shows the CLOUD_UNREACHABLE copy`;
  - `a code for another restaurant shows the other-location copy`; (Finding 24)
  - `gateway mode has no employee code field`;
  - `posts pin only`;
  - `wrong PIN shows Pogrešan PIN.`;
  - `a locked till shows the PIN_LOCKED message`; (Finding 15)
  - `the gateway build has no service worker and no manifest`: build with `VITE_SERVED_BY_GATEWAY=1`; `dist` has no `sw.js` and no `manifest.webmanifest`; (Finding 14)
  - browser tier `pairing-code.spec.ts`: a fake gateway route returns a credential → the app shows the PIN screen;
  - browser tier `pin-login.spec.ts` against a mocked `/api/backend/employees/verify-pin`.
- [ ] **Step 2: Run, expect FAIL**: vitest, plus the browser tier command.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS**, including the whole Playwright tier in one run (the existing `login.spec.ts` must stay green in the default build). This is required evidence, because the build-mode change touches bundling.
- [ ] **Step 5: Commit**, in two commits: "Pair the till by code on the gateway origin" and "Log in on the till with the PIN alone".

### Task 26: kds-web code pairing and station picker

**Files:**
- Modify: `apps/kds-web/package.json` (add `"@pos/contracts": "workspace:*"`; Finding 10), `pnpm-lock.yaml` (regenerated on the NAS)
- Modify: `apps/kds-web/vite.config.ts` (`base: '/kuhinja/'` and no `VitePWA` in gateway mode; Finding 14), `src/routes/Login.tsx` (gateway mode renders pairing), `src/stores/authStore.ts`, `src/stores/settingsStore.ts` (`kitchenStationId` from the claim), `src/routes/Dashboard.tsx`, `src/api/client.ts` (device headers)
- Create: `src/routes/Pairing.tsx`, `src/components/ManagerPinDialog.tsx`
- Test: the matching `*.test.tsx`

**Interfaces:**
- Consumes: Task 19 (`kitchenStationId` in the response), Task 16 (the kds principal), Task 17 (`verify-manager-pin`), and `normalizeCode`/`isWellFormedCode` from `@pos/contracts` (Finding 10).
- Produces:
  - Gateway mode: no email login. "Unesite kod" → 8 characters redeem, 6 digits verify. (Finding 29)
  - If `kitchenStationId` is set → that station's board. Otherwise "Izaberite stanicu" (a list from `/kds/stations`, scoped by the principal). The choice is stored **locally** on the screen; the cloud row keeps only the grant's station. The spec was edited to match. (Finding 32)
  - "Promeni stanicu" and "Odveži ekran" open a "PIN menadžera" dialog. It posts to `POST /employees/verify-manager-pin`, and `{allowed:false}` shows "Ovaj PIN nema dozvolu za ovu radnju." No session is created on the kitchen screen. (review)
  - `VITE_KDS_LOCATION_ID` is not read in gateway mode.

- [ ] **Step 1: Write the failing tests:**
  - `gateway mode shows Unesite kod, not email`;
  - `pairing screen routes 6 digits to verify and 8 characters to redeem`; (Finding 29)
  - `station from the claim opens its board`;
  - `without station shows Izaberite stanicu`;
  - `manager PIN posts to verify-manager-pin, and a refusal shows the Serbian copy`;
  - `the gateway build has no service worker and no manifest`. (Finding 14)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.** The runner's `--frozen-lockfile` install proves the lockfile.
- [ ] **Step 5: Commit** "Pair the kitchen screen by code and pick its station".

### Task 27+28: Connect wizard with live status, "Ukloni uređaj" and "Zameni gateway"

Merged from Tasks 27 and 28 (see Batching).

**Files:**
- Modify: `apps/admin-web/app/(dashboard)/locations/connect/page.tsx`, its test, and `hooks/useApi.ts` (`useLocationDevices(locationId)`, polling every 3 s while the page is open; `useIssueTerminalCode()`; `useRevokeDevice()`)
- Modify: `apps/admin-web/package.json` (`qrcode`), `pnpm-lock.yaml` (regenerated on the NAS)
- Modify: cloud-api `device.controller.ts` and `device.service.ts` (`GET /devices/location-status`; the `revoke` cascade), and their specs

**Interfaces:**
- Consumes: Tasks 12, 14 and 15.
- Produces:
  - Cloud: `GET /devices/location-status?locationId=` → `{gateway: DeviceSummary|null; terminals: DeviceSummary[]; legacyTerminalCount: number}`, where `DeviceSummary = {id, name, deviceType, status:'waiting'|'linked'|'online'|'offline', lastSeenAt, stationName, pairedOffline}`. It is tenant-scoped: a `locationId` of another tenant returns the empty shape. The bare `GET /devices` stays the plain array it is today. A separate route avoids switching the response shape on a query parameter. (Finding 30)
  - The status rule uses cloud time only: `online` if `last_seen_at` > the grant's `redeemed_at` and < 2 min ago. (Finding 14)
  - Cloud `revoke(id, tenantId)` (as today) plus a cascade in the same transaction: `UPDATE devices SET status='revoked' … WHERE parent_device_id = $id AND tenant_id = $tenant`, when the target is a `site_gateway`.
  - The steps "Lokacija" → "Kod za gateway" → "Uređaji". No gateway-address input and no token text. The rewrite deletes today's line 396 ("upišite administratorski token"). (Finding 17)
  - Gateway code: shown with "Unesite ovaj kod na prvom uređaju u lokalu, na adresi <cloud>/uredjaj."
  - "Uređaji": "Dodaj kasu" / "Dodaj kuhinjski ekran" (station select "Za koju stanicu?"), each with a code, a countdown and "Novi kod". Per-device rows go "Čeka kod" → "Povezan" → "Na mreži", or show "Van mreže (poslednji put pre N min)".
  - When `legacyTerminalCount > 0`: "Ranije upisani uređaji: N. Povežite ih ponovo novim kodom." (Finding 13)
  - The fallback panel "Ako se uređaj ne poveže sam" shows the gateway URL from the heartbeat as a link and a QR, drawn with the `qrcode` package.
  - Row actions:
    - "Ukloni uređaj", confirming with "Uređaj će morati ponovo da se poveže novim kodom.";
    - "Zameni gateway", confirming with "Stari gateway prestaje da radi. Neposlati računi na njemu ostaju sačuvani i šalju se kad se ponovo poveže sa ovim lokalom."

- [ ] **Step 1: Write the failing tests:**
  - `no gateway address input and no token or administrator text`: neither `/token|administrator/i` nor the `gateway-url` input exists; (Finding 17)
  - `a terminal goes to Na mreži only after being seen after the claim`;
  - `Van mreže shows minutes since last seen`;
  - `legacy devices are shown as a count`; (Finding 13)
  - `Zameni gateway asks for confirmation`;
  - cloud `location-status is tenant scoped`: a `locationId` of another tenant → the empty shape;
  - cloud `bare GET /devices still returns an array`; (Finding 30)
  - cloud `revoking a gateway revokes its terminals in the same transaction`;
  - cloud `revoke of another tenant's gateway is 404 and cascades nothing`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit**, in two commits: "Issue every device code from Upravljanje lokalom and show devices live" and "Remove devices and replace a gateway from Upravljanje lokalom".
- [ ] **Step 6: Mutation:** drop `tenant_id = $tenant` from the cascade UPDATE. "revoke of another tenant's gateway … cascades nothing" must fail. Restore.

### Task 29: Offline "Dodaj uređaj" on a paired till

**Files:**
- Create: `apps/pos-web/src/components/AddDeviceDialog.tsx` and its test. Modify the settings menu entry point.
- Modify the gateway: `src/api/routes.ts` and `src/components/device-pairing.ts`. `POST /api/pairing/generate` accepts `deviceType: 'pos'|'kds'` and stores it on the local code. `/api/pairing/verify` copies it to the new row, with `origin = 'local'`. Test it in `device-pairing.test.ts`. (Finding 13)

**Interfaces:**
- Consumes: the gateway `POST /api/pairing/generate` (a paired device is allowed); Task 20 (`offlinePaired` reporting); the 6-digit path on both pairing screens (Tasks 24+25 and 26; Finding 29).
- Produces: the dialog is visible only when the cached session has `settings.manage`. It shows a 6-digit code, "Kod važi 5 minuta.", and the device type choice "Kasa" / "Kuhinjski ekran". Both choices work, because both screens accept 6 digits. (Finding 29)

- [ ] **Step 1: Write the failing tests:**
  - `hidden without settings.manage`;
  - `shows the gateway's 6-digit code`;
  - gateway `an offline-paired device keeps the chosen type and is reported as offlinePaired`. (Finding 13)
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add a device from a paired till when the internet is down".

### Task 30: Migrating already-paired staging devices

**Files:**
- Modify: pos-web and kds-web (cloud-served mode: a banner component `MigrationBanner.tsx`)
- Modify: cloud-api `modules/onboarding/onboarding.controller.ts`, adding `GET /onboarding/gateway-address`. It is session-authenticated and tenant-scoped, and returns the location's gateway URL or null. Cashiers see the banner and lack `settings.manage`, so declare the route as authenticated-only in the form `require-permission-coverage.spec.ts` accepts, with the reason, and run that spec. It does not go in `LocateController`, which is `@SkipAuth`. (review)
- Test: banner tests; cloud spec `gateway-address is tenant scoped`

**Interfaces:**
- Produces: in the legacy (non-gateway) build, when the tenant has a gateway with a URL, a banner: "Ovaj ekran se seli na gateway. Otvorite <url> i unesite novi kod iz Upravljanja lokalom." On pos-web it adds "Zaposleni se ubuduće prijavljuju samo PIN-om; PIN postavite u Upravljanju lokalom.". That sentence is true now: the staff page has "Postavi PIN" (`PUT /employees/:id/pin`, Phase 1 Task 4).
  - Credentials of paired terminals stay valid on the gateway, because the model is unchanged.
  - Legacy local rows (pre-v18, no type) reach the wizard as `legacyTerminalCount` (Tasks 19, 20, 27+28), not as named devices. Their type is unknown, and inventing one would be fake. (Finding 13)
  - A pairing without a tenant is still dropped with `REPAIR_MESSAGE`.
  - Legacy email login on kds-web stays in the legacy build only.

- [ ] **Step 1: Write the failing tests** named above, plus `banner absent when no gateway is linked`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Tell staging devices where they move".

### Task 31: NAS staging and acceptance

**Files:**
- Modify: `infrastructure/nas/docker-compose.yml`: the gateway image with the apps; `LEGACY_PIN_LOGIN_ENABLED=true` and `TRUST_PROXY_HOPS` for cloud-api (Finding 23); `GATEWAY_ADMIN_TOKEN` optional. `PIN_LOOKUP_KEY` is already there (Task 4).
- Modify: `infrastructure/nas/README.md`
- Create: `scripts/smoke-onboarding.mjs`

**Interfaces:**
- Produces: `node scripts/smoke-onboarding.mjs --cloud http://192.168.1.199:13000 --gateway http://192.168.1.199:13100 --owner-email … --owner-password …`. The script:
  1. logs in;
  2. runs the first-run steps;
  3. issues a terminal code;
  4. checks that `locate` returns the gateway URL;
  5. redeems through the gateway;
  6. polls `/devices/location-status?locationId=` until the terminal is `online` (timeout 120 s).

  It exits non-zero with the failing step named. Credentials come from args or env, never from the repo.

- [ ] **Step 1: Measure before configuring** (Finding 23, review):
  - Is there a reverse proxy in front of cloud-api? Set `TRUST_PROXY_HOPS` to the hop count you find, and write down the evidence.
  - Which address does the cloud see for the staging gateway? It reaches the cloud at `http://cloud-api:3000` inside Docker, not through the LAN. Which address does it see for a tablet? Gateway-candidate discovery (`kind:'gateway'`) works only if those two match. Record the result. If they differ, say plainly that gateway discovery by public IP is not exercisable on staging, and use the QR and the address in Upravljanje lokalom for the gateway code.
- [ ] **Step 2:** Deploy to NAS staging with the existing `deploy.sh` flow. All containers keep their `-claude` names, and none may exit.
- [ ] **Step 3:** Run the smoke script and paste its output. Run Task 13's concurrency spec on `postgres-test-claude` (real PG16), and report it as run or refused.
- [ ] **Step 4:** The owner's manual acceptance on real hardware, as a checklist in the README:
  - a fresh tenant → "Prvo pokretanje" → the gateway code typed on a tablet at `/uredjaj` → the gateway shows "Povezan sa: …";
  - a till code → the till logs in with the PIN;
  - a kitchen code → the "Kuhinja" board shows the order;
  - "Ukloni uređaj" → the till shows the re-pair message within one heartbeat.
- [ ] **Step 5:** Record results. Anything not run is written as "not run".
- [ ] **Step 6: Commit** "Stage wizard-only onboarding on the NAS".

### Phase 2 self-review (2026-10-24)

- **Spec coverage.** Every item of spec §12 Phase 2 has a task: the grant schema (11), terminal codes (12), the gateway claim (13), locate/announce/where (14), the heartbeat (15, 20), the gateway principal (16), PIN-only login (17), app hosting and the proxy (18), redeem-through (19), the link lifecycle and revoked state (21+22), the start page (23), pos-web and kds-web on the gateway (24+25, 26), the connect wizard and revocation (27+28), offline "Dodaj uređaj" (29), staging migration (30), and NAS acceptance (31). The spec's PIN-guessing exposure, newly opened by PIN-only login, is covered by Task 17's limiter. The spec was edited for Findings 25 and 32 and for the limiter.
- **Type consistency against 99a0c16.** `claimStep(tx, tenantId, 'connect', 'done', gatewayId)` matches the built signature, and `'connect'` is a member of `OnboardingStepKey`. `OnboardingModule` already exports the service. `request.employeeId`, `request.tenantId` and the new `request.gatewayTerminal` and `request.gateway` replace every `request.user`. `kitchenStationId` is the one name for the kitchen station from Task 11 to Task 26. The `/onboarding/locate` and `/devices/pairing-codes/claim-terminal` routes match the spec after its edit. The heartbeat's `code:'DEVICE_REVOKED'` is produced in Task 15 and consumed in Task 21+22. The gateway's v18 columns are produced in Task 19 and consumed in Tasks 20, 29 and 30. `isWellFormedCode`/`normalizeCode` are produced in Task 11 and consumed in Tasks 14, 23, 24+25 and 26.
- **Review Focus tests are owned.** RF1: Task 14 `where returns the latest heartbeat URL` and Task 23 `a stored device asks where before redirecting`. RF3: Task 11 `normalizeCode strips spaces and hyphens and uppercases` and Task 24+25 `submits the normalized code`. RF4: Task 13 `claim by another gateway …` and `a gateway of another tenant cannot claim …`, and Task 24+25 `a code for another restaurant shows the other-location copy`.

---

## Phase 3 — Extract `@platform/onboarding`

Repo: `D:\Claude\Platform Kit`. Mirror `packages/licensing` (tsup, ESM plus CJS, Vitest, `files`, `engines.node >= 20`).

### Task 32: Package scaffold and codes

**Files:** Create `packages/onboarding/{package.json,tsconfig.json,tsup.config.ts,SPEC.md,src/index.ts,src/pairing/codes.ts,src/pairing/hash.ts,src/pairing/codes.test.ts,vectors/codes.json}`.

**Interfaces:**
- Produces, exported from `@platform/onboarding/pairing`:
  - `CODE_ALPHABET`, `CODE_LENGTH = 8`, `DEFAULT_TTL_MS = 600000`;
  - `generateCode(random?: (n: number) => Uint8Array): string`;
  - `normalizeCode(s: string): string`;
  - `formatCode(s: string): string`.
  - All of the above are browser-safe, using `globalThis.crypto` and no `node:` imports. `hashCode(code: string): string` (SHA-256 hex of the normalized code) lives in `src/pairing/hash.ts`, which is Node-only, exported through a separate `./pairing/node` entry.
- Subpath exports: `./pairing` (browser-safe), `./pairing/node` (hash, credentials), `./steps`.

- [ ] **Step 1: Write the failing tests:**
  - `generateCode is uniform over the alphabet`: `256 % CODE_ALPHABET.length === 0`, and over 4,000 codes (32,000 symbols) each symbol count is within ±20% of 1,000;
  - `codes module imports no node builtins`: import `./codes` in a test file with `// @vitest-environment jsdom`; it must load and generate a code;
  - `normalizeCode` vectors from `vectors/codes.json`, matching POS Task 11: spaces and hyphens stripped, uppercased, no `0→O`/`1→I` mapping (Finding 25);
  - `hashCode equals POS sha256Hex of the normalized code` (vector).
- [ ] **Step 2: Run, expect FAIL**: `pnpm --filter @platform/onboarding test`.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add @platform/onboarding codes".

### Task 33: Credentials, grant contract and conformance suite

**Files:** Create `src/pairing/credentials.ts` (exported from `./pairing/node`), `src/pairing/grant.ts`, `src/pairing/conformance.ts` and tests, including an in-memory reference store `src/pairing/memory-store.ts` used only by tests.

**Interfaces:**
- Produces:
  - `mintCredential(): string`, `hashCredential(c): string`, `verifyCredential(storedHash: string|null, presented: string|undefined): boolean` (false for null or undefined, length-checked, timing-safe).
  - `type AuthorityRef = {kind:'local'; deviceId: string} | {kind:'cloud'}`.
  - `interface Grant {id; tenantId; locationId: string|null; productKey: string; deviceType: string; authority: AuthorityRef; stationId: string|null; displayName: string|null; expiresAt: Date; claimedAt: Date|null; claimedDeviceId: string|null}`.
  - `type ClaimFailure = 'not_found'|'expired'|'used'|'wrong_authority'|'tenant_mismatch'`.
  - `interface GrantStore { claim(codeHash: string, by: AuthorityRef, now: Date, opts?: {expectedTenantId?: string}): Promise<{ok: true; grant: Grant} | {ok: false; reason: ClaimFailure}> }`. The documented contract is one conditional UPDATE; a failure must not modify the grant.
  - `runGrantStoreConformance(make: () => Promise<{store: GrantStore; seed(g: Partial<Grant> & {code: string}): Promise<void>; read(id): Promise<Grant>}>, opts: {concurrency: boolean}): void` registers Vitest/Jest-compatible `describe` blocks.

- [ ] **Step 1: Write the failing tests:** `memory store passes conformance`, which covers:
  - `exactly one of two concurrent claims wins` (when `concurrency`);
  - `expired claim fails with expired and leaves claimedAt null`;
  - `foreign authority fails with wrong_authority and leaves the grant claimable`;
  - `tenant_mismatch leaves the grant claimable`.

  Plus `verifyCredential(null, 'x') is false`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add credential helpers and the grant claim contract".

### Task 34: Step contract

**Files:** Create `src/steps/index.ts`, `src/steps/conformance.ts` and tests.

**Interfaces:**
- Produces:
  - `interface StepDefinition<Ctx> { key: string; title: string; skippable: boolean; isDone(ctx: Ctx): Promise<boolean>; run(ctx: Ctx, input: unknown): Promise<StepResult> }`;
  - `type StepResult = {status:'done'; resultRef: string|null} | {status:'refused'; message: string}`;
  - `type FirstRunPlan<Ctx> = StepDefinition<Ctx>[]`;
  - `firstPendingStep(plan, ctx): Promise<string|null>`;
  - `runStepConformance(plan, makeCtx, inputs)`, which runs each step twice and asserts the second run leaves the same observable state. The comparison function is supplied by the product.

- [ ] **Step 1: Write the failing tests:** `firstPendingStep skips done and skipped steps`; `conformance flags a non-idempotent step` (a fake step that appends a row each run must fail the suite).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** "Add the first-run step contract".

### Task 35: Publish 0.1.0 to Verdaccio

**Files:** Modify `packages/onboarding/package.json` (version `0.1.0`, `prepublishOnly` registry guard copied from licensing) and `CHANGELOG.md`.

- [ ] **Step 1:** `pnpm --filter @platform/onboarding build && pnpm --filter @platform/onboarding test`. Expect all PASS.
- [ ] **Step 2:** Dry run of the **real** publish command with the Verdaccio registry: `pnpm --filter @platform/onboarding publish --dry-run --registry http://192.168.1.199:4873`. Confirm the guard sees the registry and the tarball lists only `dist`, `SPEC.md` and `vectors`.
- [ ] **Step 3:** Publish with the same command without `--dry-run`. Run `npm view @platform/onboarding@0.1.0 --registry …` and expect the version listed.
- [ ] **Step 4: Commit** "Publish @platform/onboarding 0.1.0".

### Task 36: POS adopts the package

**Files:**
- POS: `apps/cloud-api/package.json` and `apps/site-gateway/package.json` (`"@platform/onboarding": "0.1.0"`), lockfile on the NAS
- POS: `packages/contracts/src/pairing-code.ts` re-exports `CODE_ALPHABET`, `CODE_LENGTH`, `generateCode`, `normalizeCode` and `formatCode` from `@platform/onboarding/pairing` under its existing names. pos-web's browser tier must pass, because this is a runtime import across a package boundary.
- POS: create `apps/cloud-api/src/modules/devices/drizzle-grant-store.ts` and `test/postgres/grant-store-conformance.postgres.spec.ts`
- POS: the gateway's `core/device-auth.ts` uses `verifyCredential`/`hashCredential`
- POS: create `apps/cloud-api/src/modules/onboarding/first-run.plan.ts` (the six steps as `StepDefinition`s)
- Test: the existing suites unchanged, plus the conformance spec

**Interfaces:**
- Consumes: Tasks 32–34.
- Produces: `DrizzleGrantStore implements GrantStore`, which `claimTerminalGrant` and `claimPairingCode` delegate to. `posFirstRunPlan: FirstRunPlan<PosStepCtx>`.

- [ ] **Step 1: Write the failing test:** `grant-store-conformance.postgres.spec.ts` calls `runGrantStoreConformance` with the Drizzle store (`concurrency: true` on real Postgres) and `runStepConformance(posFirstRunPlan, …)`.
- [ ] **Step 2: Run, expect FAIL** (missing module).
- [ ] **Step 3: Implement.** Delete the now-duplicated local implementations.
- [ ] **Step 4: Run, expect PASS**: the conformance spec, `npx jest src/modules/devices src/modules/onboarding`, gateway `npx vitest run`, and Tasks 11–22 specs unchanged.
- [ ] **Step 5: Commit** "Use @platform/onboarding for codes, credentials and the claim contract".

### Task 37: Wizard primitives in `@platform/glass-ui`

**Blocked until** `@platform/glass-ui` exists (liquid-glass ledger ruling of 2026-10-17). If it does not exist when Task 36 lands, skip this task. Record it as open, and keep the admin-web components local.

**Files:** `packages/glass-ui/src/wizard/{StepRail.tsx,CodeDisplay.tsx,CodeEntry.tsx}` and tests. Admin-web, pos-web and kds-web import them.

**Interfaces:**
- Produces:
  - `<StepRail steps={{key,label,state:'done'|'current'|'todo'}[]} />`;
  - `<CodeDisplay code expiresAt onRenew />`, which renders `formatCode` and "Važi još m:ss" / "Kod je istekao." + "Novi kod";
  - `<CodeEntry length={8} onSubmit />`, which applies `normalizeCode` and allows only alphabet characters.

- [ ] **Step 1: Write the failing tests:** `CodeEntry strips spaces and hyphens, uppercases, and refuses 0, 1, O and I` (Finding 25: the alphabet has none of them); `CodeDisplay shows Kod je istekao. after expiry` (fake timers).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, and move the three apps onto it.
- [ ] **Step 4: Run, expect PASS** in glass-ui and in each app's vitest.
- [ ] **Step 5: Commit** "Share the wizard primitives through glass-ui".

---

## Phase 4 — Hotel hooks (outline only; the hotel repo has no code)

- **H1. Hotel spec addendum** (`D:\Claude\Hotelski system\docs\specs\`):
  - device types `reception_terminal`, `housekeeping_tablet`, `device_agent`, `pos_link`;
  - authority `local` = `hotel-api`;
  - the hotel `FirstRunPlan`: "Objekat i pravni profil" → "Tipovi soba i sobe" → "Cenovnik" → "Korisnici recepcije" → "e-Turista" → "Povezivanje uređaja";
  - hotel-api implements `GrantStore` and passes `runGrantStoreConformance`.
- **H2. Hosted (`cloud` authority) reference for stan na dan**: `host_phone` and `cleaner_phone` pair directly with the hosted installation. `locate` returns the cloud origin itself, so there is no redirect step. The first run is "Jedinica i adresa" → "Kućni red" → "Cene i naknade" → "e-Turista" → "Telefon domaćina". It is proven when the stan na dan skeleton exists.
- **H3. Cross-product `pos_link` grant**: hotel-web issues a code whose authority is hotel-api. The POS gateway redeems it (a new gateway route, mirroring Task 19). Licence checks happen on both sides (`hotel.pos_link`, `pos.hotel_link`).

Each becomes its own plan when the hotel repo has code (hotel spec phase 1).
