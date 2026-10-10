# Admin Panel — faza 1a (jezgro API-ja) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `admin-api` (NestJS) i `admin-worker` u repou Admin Panela: klijenti, proizvodi i manifesti, planovi, pretplate, instalacije sa aktivacijom, izdavanje potpisanih licenci sa zakupom, rotacija ključeva, API za instalacije sa potpisanim zahtevima, API za hosted servise i CI, operateri sa TOTP-om, uloge i audit.

**Architecture:** Modularni NestJS monolit (`apps/admin-api`) nad sopstvenom PostgreSQL bazom, sa ručno pisanim SQL migracijama i malim migratorom. Licence i skupovi ključeva se potpisuju isključivo kroz `@platform/licensing` 0.2.1 (sa NAS registra). Promene prava idu kroz `outbox_event` tabelu; `apps/admin-worker` je čita sa `FOR UPDATE SKIP LOCKED` i ponovo izdaje licence. Faza 1b (`admin-web`) i faze 3–4 (nadzor, ažuriranja, naplata) nisu deo ovog plana; status pretplate u 1a menja operater ručno — automatski prelazi (`active` → `past_due` → `suspended`) dolaze sa naplatom u fazi 4.

**Tech Stack:** Node ≥ 20, pnpm 9.6.0, TypeScript 5.5, NestJS 10.4 (+ `@nestjs/throttler` 6 za rate limit aktivacije), Drizzle ORM 0.45 + `pg` 8, PostgreSQL 16 (lokalni servis `postgresql-x64-16`, port 5432), Jest 29 + ts-jest, `otpauth` 9 (TOTP), `node:crypto` (scrypt, Ed25519, SHA-256), `@platform/licensing` 0.2.1.

**Spec:** `docs/specs/2026-10-10-licensing-platform-design.md` (§3, §4, §5, §6, §10, §11, §15 faza 1, §16). `@platform/licensing` ugovor: `node_modules/@platform/licensing/SPEC.md` posle instalacije.

## Global Constraints

- Repo: `D:\Claude\Admin Panel` (putanja sa razmakom — uvek pod navodnicima), rad na grani `phase-1a`, nikad direktno na `master`.
- `engines.node`: `>=20`; `packageManager`: `pnpm@9.6.0`; workspace `apps/*`.
- `@platform/*` se instalira sa `http://192.168.1.199:4873/`; root `.npmrc` (gitignored) sadrži `@platform:registry=http://192.168.1.199:4873/` i `//192.168.1.199:4873/:_authToken=${NPM_TOKEN}`; `.npmrc.example` je commitovan bez tokena.
- Licence i skupovi ključeva se potpisuju samo kroz `signLicense` / `signKeySet` / `derivePublicKey` iz `@platform/licensing`; nikakva sopstvena kriptografija za licence.
- Novac: celobrojne minor jedinice (`price_minor`), valuta `RSD` ili `EUR`.
- Vreme: sve kolone `timestamptz`; u licencama ISO 8601 UTC sa `Z`.
- Migracije: ručno pisan SQL u `apps/admin-api/src/db/migrations/NNNN_name.sql`, primenjuje ih `src/db/migrate.ts`. **Ne koristiti `drizzle-kit generate` ni `drizzle-kit migrate`.** Drizzle služi samo za upite (šema u `src/db/schema.ts` mora odgovarati SQL-u).
- Testovi koji diraju bazu idu protiv pravog lokalnog Postgres-a: `DATABASE_URL=postgres://postgres:postgres@localhost:5432/admin_panel_test` (lokalne razvojne vrednosti iz `.env.test.example`); harness pravi bazu ako ne postoji, primenjuje migracije i prazni tabele pre svakog testa.
- „Preuzmi, ne proveravaj pa piši": aktivacioni kod, revizija licence i prelazi statusa rade se uslovnim `UPDATE … RETURNING` u transakciji, uz proveru vraćenog reda (spec §11).
- „Nikad lažan uspeh": nijedan endpoint ne vraća uspeh za operaciju koja nije upisana; greške imaju jasan kod i poruku.
- Audit: svaka promena stanja koju napravi operater upisuje `audit_event` (pre/posle) u **istoj** transakciji; tabela je samo za dodavanje (trigger odbija `UPDATE`/`DELETE`).
- Nijedan endpoint za instalacije ne vraća podatke druge instalacije ili klijenta (spec §11); svaki takav endpoint ima test sa tuđim `installation_id`.
- Korisničke poruke grešaka na srpskom (`message`), mašinski kodovi na engleskom (`code`); komentari u kodu na engleskom, objašnjavaju zašto.
- Test koji tvrdi da provera radi mora pasti kad se provera ukloni; svaki task dokazuje bar jednu mutaciju (ako je klasifikator odbije: test sa razlikujućim fixture-ima i oznaka „not mutation-verified").
- Commit poruke: imperativ, telo objašnjava zašto, poslednja linija `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Dve aktivacije istim kodom istovremeno** (dupli klik u čarobnjaku): tačno jedna uspeva, druga dobija `activation_code_used`. Test u Tasku 10 (pravi paralelni zahtevi na pravom Postgres-u).
2. **Licenca u trenutku kad zakup ističe, a instalacija pita `GET /v1/license`**: dobija novu reviziju umesto isteklog zakupa. Test u Tasku 11.
3. **Isključivanje modula od kog zavisi drugi uključeni modul**: odbija se sa `module_dependency`, ništa nije upisano (ni audit). Test u Tasku 7.
4. **Ponovljen potpisan zahtev instalacije (isti nonce) ili zahtev sa satom 6 min unazad**: `401`, bez efekta. Test u Tasku 10.
5. **Operater bez dozvole (npr. `sales` pokušava `key.rotate` ili `installation.revoke`)**: `403`, bez audita i bez promene stanja. Test u Tasku 3 (tabela uloga), Tasku 8 i Tasku 12.

---

## File Structure

```text
D:\Claude\Admin Panel\
  package.json  pnpm-workspace.yaml  tsconfig.base.json  .npmrc.example  .env.test.example
  apps/admin-api/
    package.json  tsconfig.json  jest.config.js  nest-cli.json
    src/main.ts                       bootstrap (port iz ADMIN_API_PORT, podrazumevano 4100)
    src/app.module.ts
    src/config.ts                     čitanje i validacija env promenljivih
    src/db/schema.ts                  Drizzle definicije svih tabela
    src/db/migrations/0001_init.sql
    src/db/migrate.ts                 migrator (tabela schema_migrations)
    src/db/database.module.ts         DB provider (pg Pool + drizzle), withTransaction()
    src/common/errors.ts              DomainError(code, message, status)
    src/audit/                        audit.service.ts, audit.controller.ts
    src/operators/                    password.ts, totp.ts, sessions.service.ts, auth.controller.ts,
                                      operator-auth.guard.ts, permissions.ts, operators.controller.ts,
                                      bootstrap-owner.ts (CLI)
    src/clients/                      clients.service.ts, clients.controller.ts
    src/products/                     products.service.ts, products.controller.ts, manifest.ts,
                                      manifests.controller.ts
    src/service-tokens/               service-tokens.service.ts, service-token.guard.ts, service-tokens.controller.ts
    src/plans/                        plans.service.ts, plans.controller.ts, entitlements.ts
    src/subscriptions/                subscriptions.service.ts, subscriptions.controller.ts
    src/keys/                         key-store.ts, keys.service.ts, keys.controller.ts
    src/installations/                activation-code.ts, installations.service.ts, installations.controller.ts
    src/licenses/                     license-issuer.ts, outbox.ts
    src/installation-api/             request-signature.ts, installation-auth.guard.ts, installation-api.controller.ts
    src/hosted-api/                   hosted-api.controller.ts
    test/db-harness.ts                pravljenje test baze, migracije, truncate
    test/*.e2e-spec.ts                HTTP testovi preko Nest testing modula + supertest
  apps/admin-worker/
    package.json  tsconfig.json  jest.config.js
    src/main.ts                       petlja: processOutboxBatch() svakih WORKER_POLL_MS (podrazumevano 2000)
```

Svaki `*.service.ts` ima `*.spec.ts` pored sebe; HTTP ponašanje u `test/*.e2e-spec.ts`.

---

### Task 1: Workspace, `admin-api` kostur i health

**Files:**
- Create: root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.npmrc.example`, `.env.test.example`, dopuna `.gitignore` (`.env.test`, `coverage/`)
- Create: `apps/admin-api/{package.json,tsconfig.json,jest.config.js,nest-cli.json}`, `src/main.ts`, `src/app.module.ts`, `src/config.ts`, `src/common/errors.ts`, `src/health.controller.ts`
- Test: `apps/admin-api/test/health.e2e-spec.ts`, `apps/admin-api/src/config.spec.ts`

**Interfaces:**
- Produces: `loadConfig(env: NodeJS.ProcessEnv): AppConfig` gde je `AppConfig = { port: number; databaseUrl: string; signingKeysDir: string; licenseLeaseDays: number; graceDays: number }` (podrazumevano `port 4100`, `licenseLeaseDays 30`, `graceDays 7`; `databaseUrl` i `signingKeysDir` obavezni → `Error` sa imenom promenljive). `class DomainError extends Error { constructor(code: string, message: string, status: number) }` i globalni filter koji ga mapira u `{ code, message }` sa datim statusom.

- [ ] **Step 1:** `git switch -c phase-1a`. Workspace: `pnpm-workspace.yaml` → `apps/*`; `@platform/licensing@0.2.1` kao zavisnost `admin-api` (instalacija zahteva lokalni `.npmrc` po `.npmrc.example` i `NPM_TOKEN` iz korisnikovog `~/.npmrc`).
- [ ] **Step 2: Failing tests.** `config.spec.ts`: podrazumevane vrednosti; nedostaje `DATABASE_URL` → baca grešku čija poruka sadrži `DATABASE_URL`; `ADMIN_API_PORT=abc` → baca. `health.e2e-spec.ts`: `GET /health` → `200 { status: 'ok' }`; ruta koja baca `new DomainError('x_code','Poruka',409)` → `409 { code: 'x_code', message: 'Poruka' }`.
- [ ] **Step 3:** Run `pnpm --filter admin-api test` → FAIL.
- [ ] **Step 4:** Implementirati gore navedeno.
- [ ] **Step 5:** Run `pnpm --filter admin-api test` → PASS; `pnpm --filter admin-api exec tsc --noEmit` čisto.
- [ ] **Step 6: Commit** „Scaffold the admin API workspace".

---

### Task 2: Šema, migracija i test harness

**Files:**
- Create: `src/db/migrations/0001_init.sql`, `src/db/migrate.ts`, `src/db/schema.ts`, `src/db/database.module.ts`, `test/db-harness.ts`
- Test: `src/db/migrate.spec.ts`

**Interfaces:**
- Produces: `migrate(pool: Pool, dir?: string): Promise<string[]>` (vraća imena primenjenih fajlova; svaki fajl u svojoj transakciji; upisuje u `schema_migrations(name text primary key, applied_at timestamptz)`; već primenjen fajl preskače). `DB` token za Drizzle instancu; `withTransaction<T>(db, fn: (tx) => Promise<T>): Promise<T>`. `test/db-harness.ts`: `setupTestDb(): Promise<{ pool; db }>`, `resetDb(db): Promise<void>` (TRUNCATE svih tabela osim `schema_migrations`, `RESTART IDENTITY CASCADE`).

**Tabele (spec §5, uz odluke ovog plana):**

| Tabela | Kolone (osim `id uuid pk default gen_random_uuid()`, `created_at`) |
|---|---|
| `operator` | `email citext unique not null`, `display_name`, `password_hash`, `totp_secret`, `status` (`active`/`disabled`) |
| `role` | `key text unique` (`owner`,`sales`,`support`,`finance`,`readonly`) |
| `permission` | `key text unique` |
| `role_permission` | `role_id`, `permission_id` (pk oba) |
| `operator_role` | `operator_id`, `role_id` (pk oba) |
| `operator_session` | `operator_id`, `token_hash bytea unique`, `expires_at`, `revoked_at` |
| `audit_event` | `actor_type` (`operator`/`system`/`service`), `actor_id`, `action`, `entity_type`, `entity_id`, `before jsonb`, `after jsonb`, `ip text` — trigger `BEFORE UPDATE OR DELETE` → `RAISE EXCEPTION 'audit_event is append-only'` |
| `client` | `name not null`, `legal_name`, `pib`, `registration_number`, `address`, `contact_email`, `sef_id`, `status` (`active`/`archived`), `notes` |
| `product` | `key text unique not null check (key ~ '^[a-z][a-z0-9_]{1,31}$')`, `name`, `status`, `default_expiry_mode` (`hard_lock`/`safe_mode`), `delivery_kinds text[]`, `lease_days int not null default 30`, `grace_days int not null default 7` |
| `product_manifest` | `product_id`, `version text`, `content jsonb`, unique(`product_id`,`version`) |
| `product_module` | `product_id`, `key`, `name`, `depends_on text[]`, `core bool`, `remote_toggle bool`, `required_by_profile text[]`, `deprecated bool`, unique(`product_id`,`key`) |
| `product_limit_type` | `product_id`, `key`, `name`, `unit`, unique(`product_id`,`key`) |
| `plan` | `product_id`, `name`, `modules text[]`, `limits jsonb`, `price_minor bigint`, `currency` (`RSD`/`EUR`), `period` (`month`/`year`), `trial_days int`, `active bool` |
| `subscription` | `client_id`, `product_id`, `plan_id`, `extra_modules text[]`, `removed_modules text[]`, `limit_overrides jsonb`, `status` (`trial`/`active`/`past_due`/`suspended`/`cancelled`), `current_period_start`, `current_period_end`; **partial unique** (`client_id`,`product_id`) `where status <> 'cancelled'` |
| `installation` | `subscription_id`, `kind` (`on_prem`/`hosted`), `name`, `public_key text`, `status` (`pending`/`active`/`revoked`), `version text`, `last_heartbeat_at` |
| `activation_code` | `installation_id`, `code_hash bytea unique`, `expires_at`, `used_at` |
| `license` | `installation_id`, `revision int`, `payload jsonb`, `envelope jsonb`, `key_id`, `issued_at`, `valid_until`; unique(`installation_id`,`revision`) |
| `signing_key` | `key_id text unique`, `public_key`, `active_from`, `active_until`, `status` (`active`/`retiring`/`retired`) |
| `key_set` | `issued_at timestamptz unique`, `envelope jsonb` (svaki potpisan skup ključeva; samo dodavanje) |
| `service_token` | `product_id`, `role` (`product_publisher`/`hosted_service`), `name`, `token_hash bytea unique`, `revoked_at` |
| `request_nonce` | `installation_id`, `nonce text`, `seen_at`; pk(`installation_id`,`nonce`) |
| `outbox_event` | `seq bigserial unique`, `kind text`, `payload jsonb`, `processed_at`, `attempts int default 0`, `last_error text` |
| `subscription_change` | `seq bigserial unique`, `product_id`, `client_id`, `subscription_id`, `kind text` (feed za hosted servise) |

Migracija sadrži `CREATE EXTENSION IF NOT EXISTS citext; CREATE EXTENSION IF NOT EXISTS pgcrypto;`, sve gore sa `IF NOT EXISTS`, seed uloga i dozvola iz Taska 3 (tabela dozvola) i komentar na vrhu fajla zašto postoji.

- [ ] **Step 1: Failing tests** (`migrate.spec.ts`, pravi Postgres): prvi poziv vraća `['0001_init.sql']`, drugi `[]`; posle migracije postoje tabele `client`, `license`, `audit_event`; `UPDATE audit_event …` baca grešku koja sadrži `append-only`; dve aktivne pretplate istog klijenta za isti proizvod → greška jedinstvenosti, a druga posle `status='cancelled'` prve prolazi.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implementirati. **Step 4:** Run → PASS.
- [ ] **Step 5: Commit** „Add the admin database schema and migrator".

---

### Task 3: Operateri, TOTP, sesije, uloge

**Files:**
- Create: `src/operators/password.ts`, `totp.ts`, `sessions.service.ts`, `auth.controller.ts`, `operator-auth.guard.ts`, `permissions.ts`, `operators.controller.ts`, `bootstrap-owner.ts`
- Test: `src/operators/password.spec.ts`, `totp.spec.ts`, `test/auth.e2e-spec.ts`, `test/permissions.e2e-spec.ts`

**Interfaces:**
- Produces: `hashPassword(pw: string): Promise<string>` (scrypt N=2^15, r=8, p=1, 16 B soli, format `scrypt$N$r$p$saltB64$hashB64`), `verifyPassword(pw, stored): Promise<boolean>` (timing-safe). `newTotpSecret(): string`, `verifyTotp(secret: string, code: string, now?: Date): boolean` (SHA1, 6 cifara, 30 s, tolerancija ±1 korak). `@RequirePermission(key: PermissionKey)` dekorator + `OperatorAuthGuard` (Bearer token → `request.operator = { id, permissions: Set<string> }`; nevažeći/istekao/opozvan → 401 `session_invalid`; nema dozvole → 403 `forbidden`). Sesija: nasumičnih 32 B (base64url) vraćeno jednom, u bazi SHA-256; traje 12 h.
- `POST /admin/v1/auth/login { email, password, totp }` → `200 { token, expiresAt }`; svaka pogrešna kombinacija → `401 invalid_credentials` (ista poruka za pogrešan email, lozinku i TOTP). `POST /admin/v1/auth/logout` → opoziva sesiju. `GET /admin/v1/auth/me`.
- `@RequireFreshTotp()` dekorator + provera u `OperatorAuthGuard`: zaglavlje `X-TOTP` mora sadržati važeći TOTP kod operatera → inače `401 totp_required`. Obavezan na: opozivu instalacije (Task 12), rotaciji ključa (Task 8), `POST/PATCH /admin/v1/operators` (ovaj task).
- `pnpm --filter admin-api bootstrap-owner --email <e> --name <n>`: pravi prvog vlasnika ako nijedan operater ne postoji (inače odbija), traži lozinku sa stdin-a, ispisuje otpauth URI za TOTP aplikaciju.
- Operateri (`operator.manage`): `POST /admin/v1/operators` (email, ime, privremena lozinka, uloge) vraća TOTP otpauth URI jednom; `PATCH …/:id` (uloge, status). Operater ne može sebi da oduzme `owner` ako je poslednji vlasnik → `409 last_owner`.

**Dozvole po ulogama (seed u migraciji):**

| Dozvola | owner | sales | support | finance | readonly |
|---|---|---|---|---|---|
| `client.read`, `subscription.read`, `installation.read`, `product.read`, `plan.read`, `audit.read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `client.write`, `subscription.write`, `installation.create` | ✓ | ✓ | | | |
| `installation.revoke` | ✓ | | ✓ | | |
| `product.write`, `plan.write`, `service_token.manage`, `key.rotate`, `operator.manage` | ✓ | | | | |

- [ ] **Step 1: Failing tests:** lozinka round-trip i `verifyPassword('pogrešna', hash) === false`; TOTP: kod za RFC 6238 test vektor (tajna `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`, `T=59s` → `287082`) prolazi, kod iz koraka −2 ne prolazi; login sa tačnim podacima → 200 i token radi na `/me`; pogrešan TOTP → 401 `invalid_credentials`; logout pa `/me` → 401; `permissions.e2e-spec.ts` je `it.each` po celoj tabeli dozvola: za svaku (uloga, dozvola) jedan reprezentativni endpoint (za endpointe iz kasnijih taskova test dodaje taj task) — u ovom tasku `operator.manage` (`POST /admin/v1/operators`) za svih 5 uloga; poslednji vlasnik ne može sebi da skine `owner` → 409; `POST /admin/v1/operators` bez `X-TOTP` → 401 `totp_required`, sa pogrešnim kodom → 401, sa tačnim → 201.
- [ ] **Step 2–4:** RED → implementacija → GREEN.
- [ ] **Step 5: Commit** „Authenticate operators with password, TOTP and scoped roles".

---

### Task 4: Audit

**Files:**
- Create: `src/audit/audit.service.ts`, `src/audit/audit.controller.ts`
- Test: `src/audit/audit.service.spec.ts`, `test/audit.e2e-spec.ts`

**Interfaces:**
- Produces: `AuditService.record(tx, e: { actorType: 'operator'|'system'|'service'; actorId: string|null; action: string; entityType: string; entityId: string; before: unknown; after: unknown; ip?: string }): Promise<void>` — mora primiti `tx` (ne otvara svoju konekciju), pa audit i promena padaju zajedno. `GET /admin/v1/audit?entityType=&entityId=&limit=` (`audit.read`, sortirano opadajuće, `limit` ≤ 200).
- Konvencija za sve kasnije taskove: `action` je `<entity>.<verb>` (npr. `client.create`, `subscription.update`).

- [ ] **Step 1: Failing tests:** `record` u transakciji koja se zatim baci → nema reda; uspešna → jedan red sa `before`/`after`; `GET /audit` bez `audit.read` → 403; `limit=500` → najviše 200.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Record every operator change in an append-only audit".

---

### Task 5: Klijenti i proizvodi

**Files:**
- Create: `src/clients/*`, `src/products/products.service.ts`, `src/products/products.controller.ts`
- Test: `src/clients/clients.service.spec.ts`, `src/products/products.service.spec.ts`, `test/clients-products.e2e-spec.ts`

**Interfaces:**
- `POST/GET/PATCH /admin/v1/clients` (`client.write`/`client.read`): polja iz tabele; `pib` ako postoji mora biti 9 cifara → inače `422 invalid_pib`. Arhiviranje = `status: 'archived'` (nema brisanja).
- `POST/GET/PATCH /admin/v1/products` (`product.write`/`product.read`): `key` nepromenljiv posle kreiranja (PATCH koji ga šalje → `422 product_key_immutable`); `lease_days` 1–365, `grace_days` 0–60.
- Svaka promena upisuje audit (Task 4) u istoj transakciji.

- [ ] **Step 1: Failing tests:** kreiranje klijenta upisuje audit `client.create`; neispravan PIB → 422 i nema ni klijenta ni audita; proizvod `key: 'Hotel'` (veliko slovo) → 422; PATCH `key` → 422; `sales` ne može `POST /products` → 403 (dodati red u `permissions.e2e-spec.ts`).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Manage clients and products".

---

### Task 6: Servisni tokeni i objava manifesta

**Files:**
- Create: `src/service-tokens/*`, `src/products/manifest.ts`, `src/products/manifests.controller.ts`
- Test: `src/products/manifest.spec.ts`, `test/manifests.e2e-spec.ts`

**Interfaces:**
- `POST /admin/v1/products/:productId/service-tokens { role, name }` (`service_token.manage`) → vraća token jednom (`pk_` + 32 B base64url); u bazi SHA-256. `DELETE …/:tokenId` → `revoked_at`.
- `ServiceTokenGuard(role)`: `Authorization: Bearer pk_…`, token nije opozvan, uloga se poklapa i proizvod iz putanje je proizvod tokena → inače 401/403.
- `validateManifest(input: unknown, product: { defaultExpiryMode }): { ok: true; manifest: Manifest } | { ok: false; problems: string[] }` gde je `Manifest = { version: string; modules: Array<{ key; name; description?; depends_on: string[]; core: boolean; remote_toggle: boolean; required_by_profile: string[] }>; limit_types: Array<{ key; name; unit }>; metric_types: Array<{ key; name; unit }>; expiry_modes: Array<'hard_lock'|'safe_mode'> }`. Pravila: ključevi modula i limita `^[a-z][a-z0-9_.]{1,63}$` i jedinstveni; svaki `depends_on` postoji u istom manifestu; nema ciklusa zavisnosti; `core` modul ne zavisi od ne-core modula; `expiry_modes` neprazan i sadrži `default_expiry_mode` proizvoda.
- `POST /v1/products/:productKey/manifests` (token `product_publisher`): validacija → upis `product_manifest`; `product_module`/`product_limit_type` sinhronizovani: novi dodati, postojeći ažurirani, **izostavljeni dobijaju `deprecated: true`** (nikad brisanje); ista verzija ponovo → `409 manifest_version_exists`. Audit sa `actorType: 'service'`.

- [ ] **Step 1: Failing tests:** `validateManifest` — ciklus `a→b→a` → problem koji pominje oba ključa; nepostojeća zavisnost; core zavisi od ne-core; validan manifest prolazi. E2E: objava v1 sa modulima `hotel.core`, `hotel.website`; objava v2 bez `hotel.website` → modul postoji sa `deprecated=true`; isti `version` → 409; token drugog proizvoda → 403; opozvan token → 401.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Let products publish their module manifests".

---

### Task 7: Planovi, pretplate i efektivna prava

**Files:**
- Create: `src/plans/entitlements.ts`, `src/plans/plans.service.ts`, `src/plans/plans.controller.ts`, `src/subscriptions/*`, `src/licenses/outbox.ts`
- Test: `src/plans/entitlements.spec.ts`, `test/plans-subscriptions.e2e-spec.ts`

**Interfaces:**
- `computeEntitlements(input: { modules: ProductModuleRow[]; plan: { modules: string[]; limits: Record<string, number|null> }; extraModules: string[]; removedModules: string[]; limitOverrides: Record<string, number|null> }): { ok: true; modules: string[]; limits: Record<string, number|null> } | { ok: false; code: 'module_dependency'|'unknown_module'|'core_module_removed'; detail: string }` — rezultat = (plan ∪ extra ∪ svi `core`) − removed; svaki modul mora postojati i ne biti `deprecated` kad se **dodaje**; skidanje `core` modula → greška; svaki uključeni modul mora imati sve zavisnosti uključene; `modules` sortirani. Limiti = plan prepisan override-om; ključevi limita moraju postojati u `product_limit_type`. Ugrađeni limit `installations` (podrazumevano 1) uvek postoji.
- `enqueueOutbox(tx, kind: 'subscription.changed'|'installation.revoked', payload: { subscriptionId: string } | { installationId: string }): Promise<void>` i `recordSubscriptionChange(tx, row)`.
- Planovi (`plan.write`): `POST/PATCH /admin/v1/products/:productId/plans` — pri čuvanju `computeEntitlements` sa praznim override-ima mora vratiti `ok`.
- Pretplate (`subscription.write`): `POST /admin/v1/clients/:clientId/subscriptions { planId, extraModules?, removedModules?, limitOverrides?, status, currentPeriodStart, currentPeriodEnd }`, `PATCH …/:id`. Druga ne-otkazana pretplata istog klijenta za isti proizvod → `409 subscription_exists`. Svaka uspešna promena u istoj transakciji: audit + `enqueueOutbox('subscription.changed')` + `recordSubscriptionChange`.

- [ ] **Step 1: Failing tests:** `entitlements.spec.ts` — core moduli uvek uključeni; uključen `hotel.website` bez `hotel.booking_engine` → `module_dependency` sa oba ključa u `detail`; skidanje core → `core_module_removed`; dodavanje deprecated modula → `unknown_module`; override limita radi; nepoznat ključ limita → greška. E2E: PATCH koji isključuje zavisni modul → 422, a posle zahteva u bazi nema promene pretplate, ni audit reda, ni outbox reda (Review Focus 3); uspešan PATCH upisuje tačno jedan audit, jedan outbox i jedan `subscription_change` red; druga aktivna pretplata → 409.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Compute effective rights for plans and subscriptions".

---

### Task 8: Ključevi za potpisivanje i rotacija

**Files:**
- Create: `src/keys/key-store.ts`, `src/keys/keys.service.ts`, `src/keys/keys.controller.ts`
- Test: `src/keys/keys.service.spec.ts`, `test/keys.e2e-spec.ts`

**Interfaces:**
- `KeyStore` čita/piše privatne ključeve kao `${signingKeysDir}/${keyId}.pem` (fajl sa pravima samo za vlasnika gde OS to podržava; direktorijum se nikad ne commituje). `KeyStore.load(keyId): Promise<string>`; `KeyStore.save(keyId, pem): Promise<void>` odbija postojeći fajl (`EEXIST`).
- `KeysService.currentSigner(): Promise<{ keyId: string; privateKeyPem: string }>` — jedini `status='active'` ključ; ako ih nema → `DomainError('no_signing_key', …, 503)`.
- `KeysService.rotate(actor): Promise<{ newKeyId: string }>` (`key.rotate`): generiše par (`generateSigningKeyPair`), sačuva PEM, novi ključ `active` (`active_until: null`), dotadašnji aktivni dobija `active_until = now + (lease_days_max + grace_days_max)` preko svih proizvoda i `status='retiring'`; zatim potpisuje **novi skup ključeva starim (otvorenim) ključem** (`signKeySet`, payload `type: 'keyset'`, `issued_at` = sada, strogo veći od poslednjeg `key_set.issued_at`), upisuje `key_set`. Prvi ključ (nema nijednog): potpisuje skup sam sobom. Sve u jednoj transakciji sa auditom `key.rotate`.
- `GET /v1/keys` (javno): poslednji potpisan skup ključeva (`envelope`).

- [ ] **Step 1: Failing tests:** prva rotacija pravi ključ i skup koji `acceptKeySet(envelope, trusted)` iz `@platform/licensing` prihvata sa poverenim skupom koji sadrži taj ključ; druga rotacija: novi skup prihvata stari povereni skup (lanac poverenja), a stari ključ ima `active_until` ≠ null; treća rotacija se ponovo prihvata iz drugog skupa; `GET /v1/keys` vraća poslednji; `sales` → 403 na rotaciju (red u tabeli dozvola); `owner` bez `X-TOTP` → 401 `totp_required`; `currentSigner` bez ključeva → 503 `no_signing_key`.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Rotate signing keys through the chain of trust".

---

### Task 9: Izdavanje licence i outbox worker

**Files:**
- Create: `src/licenses/license-issuer.ts`; `apps/admin-worker/{package.json,tsconfig.json,jest.config.js}`, `apps/admin-worker/src/main.ts`, `apps/admin-worker/src/process-outbox.ts`
- Test: `src/licenses/license-issuer.spec.ts`, `apps/admin-worker/src/process-outbox.spec.ts`

**Interfaces:**
- `issueLicense(tx, installationId: string, now: Date = new Date()): Promise<{ revision: number; envelope: LicenseEnvelope }>`:
  - podaci: instalacija (`active`), pretplata, proizvod, efektivna prava (`computeEntitlements`); instalacija koja nije `active` → `DomainError('installation_not_active', …, 409)`;
  - `revision` = `UPDATE`-om dodeljen sledeći broj: `INSERT INTO license (installation_id, revision, …) VALUES ($1, (SELECT coalesce(max(revision),0)+1 FROM license WHERE installation_id=$1), …)` uz unique(`installation_id`,`revision`) i jedan ponovni pokušaj na konflikt;
  - `valid_until = min(subscription.current_period_end, now + product.lease_days)`; `grace_until = valid_until + product.grace_days`; status `suspended`/`cancelled` se prenosi u `subscription_status` (verifikator ga tretira kao `EXPIRED`);
  - payload: `type: 'license'`, `license_id` (uuid), `client_id`, `product` (key), `installation_id`, `modules`, `limits`, `issued_at = now`, `expiry_mode = product.default_expiry_mode`, `claims: {}`; potpis `signLicense(payload, await keys.currentSigner())`.
- `processOutboxBatch(db, issue = issueLicense, limit = 50): Promise<{ processed: number; failed: number }>` — u transakciji `SELECT … FROM outbox_event WHERE processed_at IS NULL ORDER BY seq FOR UPDATE SKIP LOCKED LIMIT $1`; `subscription.changed` → nova licenca za svaku `active` instalaciju te pretplate; `installation.revoked` → ništa za izdavanje (samo označi obrađeno). Greška jednog događaja: `attempts+1`, `last_error`, ostaje neobrađen (nikad tiho obrađen); posle 10 pokušaja `processed_at` ostaje null, a `last_error` počinje sa `gave_up:` i događaj se više ne bira (filter `attempts < 10`).
- `admin-worker` `main.ts`: petlja `processOutboxBatch` svakih `WORKER_POLL_MS` (2000), uredno gašenje na SIGTERM.

- [ ] **Step 1: Failing tests** (instalacije, pretplate i ključ se ubacuju direktno kroz harness, jer aktivacija dolazi u Tasku 10): licenca za instalaciju sa periodom koji ističe za 10 dana i `lease_days 30` → `valid_until` = kraj perioda; sa periodom za 200 dana → `now + 30 d`; `grace_until − valid_until = 7 d`; `evaluateLicense` → `VALID`; dve uzastopne → revizije 1 i 2; neaktivna instalacija → 409; worker: događaj za pretplatu sa 2 aktivne i 1 opozvanom instalacijom → izdate tačno 2 licence; `issue` koji baca → `attempts=1`, `processed_at` null, `last_error` popunjen; dva paralelna `processOutboxBatch` nad istim događajem → izdato samo jednom (SKIP LOCKED).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Issue leased licences and reissue them from the outbox".

---

### Task 10: Instalacije i aktivacija

**Files:**
- Create: `src/installations/activation-code.ts`, `installations.service.ts`, `installations.controller.ts`
- Test: `src/installations/activation-code.spec.ts`, `test/activation.e2e-spec.ts`

**Interfaces:**
- `newActivationCode(): string` — 10 znakova iz alfabeta `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (bez `0 O 1 I L`), `crypto.randomInt`; `normalizeCode(input: string): string` (velika slova, uklanja razmake i crtice); `hashCode(code): Buffer` (SHA-256 normalizovanog).
- `POST /admin/v1/subscriptions/:subscriptionId/installations { kind, name }` (`installation.create`): broj ne-opozvanih instalacija ≤ limit `installations` iz efektivnih prava → inače `409 installation_limit`; pravi `pending` instalaciju i kod (važi 72 h), vraća kod **jednom**.
- `POST /v1/installations/activate { code, publicKey }` (javno, rate limit 10/min po IP): `publicKey` mora biti kanonski base64url od 32 B → inače `422 invalid_public_key`. U transakciji: `UPDATE activation_code SET used_at=now() WHERE code_hash=$1 AND used_at IS NULL AND expires_at>now() RETURNING installation_id` — nijedan red → `409 activation_code_used` (iskorišćen ili istekao; ista poruka) ili `404 activation_code_unknown` (hash ne postoji); zatim `installation` → `active`, upis `public_key`; izdaje prvu licencu (Task 9 `issueLicense`); odgovor `{ installationId, license, keySet }`.

- [ ] **Step 1: Failing tests:** alfabet nema dvosmislenih znakova (10 000 kodova, nijedan ne sadrži `0OI1L`); `normalizeCode(' abcd-efgh 23 ')` → `'ABCDEFGH23'`; e2e: aktivacija vraća licencu koju `evaluateLicense` iz `@platform/licensing` (sa skupom ključeva iz odgovora i `installationId` iz odgovora) ocenjuje kao `VALID`; drugi pokušaj istim kodom → 409; istekao kod (namestiti `expires_at` u prošlost) → 409; **dva paralelna zahteva istim kodom** (`Promise.all` dva supertest poziva) → tačno jedan 200 i jedan 409, a instalacija ima jedan `public_key` (Review Focus 1); prekoračen limit instalacija → 409 `installation_limit`.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Activate installations with single-use codes".

---

### Task 11: API za instalacije sa potpisanim zahtevima

**Files:**
- Create: `src/installation-api/request-signature.ts`, `installation-auth.guard.ts`, `installation-api.controller.ts`; `docs/installation-api.md`
- Test: `src/installation-api/request-signature.spec.ts`, `test/installation-api.e2e-spec.ts`

**Interfaces:**
- Kanonski string zahteva (dokumentovan u `docs/installation-api.md`, jer ga proizvodi moraju ponoviti): `${METHOD}\n${pathWithQuery}\n${timestamp}\n${nonce}\n${sha256HexOfBody}` (prazno telo → SHA-256 praznog stringa). Zaglavlja: `X-Installation-Id`, `X-Timestamp` (ISO UTC sa `Z`), `X-Nonce` (16–64 znaka base64url), `X-Signature` (base64url Ed25519 nad UTF-8 kanonskog stringa, ključem instalacije).
- `canonicalRequest(parts: { method; pathWithQuery; timestamp; nonce; body: Buffer }): string`; `signRequest(parts, privateKeyPem): string` (koriste testovi; u fazi 2 seli se u `@platform/licensing`); `verifyRequest(parts, signature, publicKey): boolean`.
- `InstallationAuthGuard`: instalacija postoji i `active` (opozvana → `403 installation_revoked`; nepostojeća ili `pending` → `401 request_unauthenticated`); `|now − timestamp| ≤ 300 s` → inače 401; potpis važi; `INSERT INTO request_nonce … ON CONFLICT DO NOTHING RETURNING` — nijedan red (ponovljen nonce) → 401; postavlja `request.installation`. Nonce stariji od 10 min briše worker (dodati u `processOutboxBatch` petlju kao poseban korak `pruneNonces`).
- `GET /v1/license`: vraća poslednju licencu; **ako je preostalo manje od pola zakupa** (`valid_until − now < lease_days/2`) i pretplata to dozvoljava, prvo izdaje novu (Review Focus 2). Zaglavlje `If-None-Match: "<revision>"` jednako tekućoj → `304`. Odgovor ima `ETag: "<revision>"`.
- `POST /v1/heartbeat { version }`: upisuje `version`, `last_heartbeat_at`; odgovor `{ serverTime: ISO, latestRevision: number }` (pun nadzor je faza 3).

- [ ] **Step 1: Failing tests:** potpis round-trip; promenjen bajt tela → `verifyRequest` false; e2e (instalacija aktivirana kroz Task 10 sa poznatim privatnim ključem): ispravan `GET /v1/license` → 200 i licenca te instalacije; **isti zahtev ponovljen (isti nonce)** → 401; timestamp 6 min u prošlosti → 401 (Review Focus 4); zahtev potpisan ključem druge instalacije uz `X-Installation-Id` prve → 401; opozvana instalacija → 403 `installation_revoked`; licenca kojoj je ostalo 10 dana od 30-dnevnog zakupa → odgovor ima reviziju +1; `If-None-Match` tekuće revizije → 304; heartbeat vraća `serverTime` i upisuje verziju.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Authenticate installation requests by signature".

---

### Task 12: API za hosted servise i opoziv instalacije

**Files:**
- Create: `src/hosted-api/hosted-api.controller.ts`; dopuna `src/installations/installations.controller.ts`
- Test: `test/hosted-api.e2e-spec.ts`, `test/revoke.e2e-spec.ts`

**Interfaces:**
- `GET /v1/products/:productKey/changes?since=<seq>&limit=<≤500>` (token `hosted_service` za taj proizvod): redovi `subscription_change` sa `seq > since` rastuće, `{ changes: [{ seq, kind, clientId, subscriptionId }], nextSince }`.
- `POST /v1/licenses/check { clientId }` (token `hosted_service`): `{ status: 'active'|'none', modules: string[], limits }` iz efektivnih prava ne-otkazane pretplate tog klijenta **za proizvod tokena**; klijent bez pretplate za taj proizvod → `{ status: 'none', modules: [], limits: {} }` (nikad podaci drugog proizvoda).
- `POST /admin/v1/installations/:id/revoke { reason }` (`installation.revoke`): uslovni `UPDATE … SET status='revoked' WHERE id=$1 AND status<>'revoked' RETURNING` (ponovni opoziv → `409 already_revoked`), audit, `enqueueOutbox('installation.revoked')`.

- [ ] **Step 1: Failing tests:** feed vraća samo promene tog proizvoda i poštuje `since`; token drugog proizvoda na `/v1/products/pos/changes` → 403; `licenses/check` za klijenta koji ima samo `hotel` pretplatu, pozvan tokenom `pos` → `status: 'none'`; opoziv → instalacija `revoked`, posle toga potpisan `GET /v1/license` → 403; drugi opoziv → 409; `support` sme da opozove, `sales` ne (redovi u tabeli dozvola); opoziv bez `X-TOTP` → 401 `totp_required`.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Serve hosted services and revoke installations".

---

### Task 13: Izolacija i dokumentacija pokretanja

**Files:**
- Create: `test/isolation.e2e-spec.ts`; ažurirati `README.md` (sekcija „Pokretanje": `.npmrc`, `.env`, `migrate`, `bootstrap-owner`, prva rotacija ključa, `admin-api`, `admin-worker`)

- [ ] **Step 1: Failing test** `isolation.e2e-spec.ts`: dva klijenta, svaki sa instalacijom; za **svaki** endpoint pod `/v1/*` koji prima ili implicira instalaciju (license, heartbeat) instalacija A ne dobija ništa o B (licenca u odgovoru uvek ima `installation_id` A); za hosted endpointe token proizvoda X nikad ne vraća red proizvoda Y. Test nabraja rute iz Nest router-a (`app.getHttpAdapter().getInstance()._router.stack`) i pada ako se pojavi nova `/v1/*` ruta koja nije u listi pokrivenih — tako nova ruta ne može da prođe bez testa izolacije.
- [ ] **Step 2:** Run → FAIL ako je neka ruta nepokrivena; dopuniti listu/testove → PASS.
- [ ] **Step 3:** Ceo paket: `pnpm -r test && pnpm -r exec tsc --noEmit` → sve zeleno.
- [ ] **Step 4: Commit** „Pin installation and product isolation across the API".
