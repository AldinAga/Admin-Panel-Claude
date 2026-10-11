# Admin Panel — faza 1b-api (endpointi za admin-web) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dopuniti `admin-api` svim što web interfejs (faza 1b-web) treba: čitanje instalacija i licenci, katalog proizvoda, globalna lista pretplata i pregled prava pre čuvanja, čitanje operatera, tokena i ključeva, obnova sesije, kontrolna tabla, i operativni dodaci koje je završni pregled faze 1a označio kao obavezne pre produkcije (podesiv `trust proxy`, ograničenje zahteva na `/v1`, alat za odbacivanje zaglavljenog događaja).

**Architecture:** Isti NestJS modularni monolit iz faze 1a; svaki novi endpoint je čitanje kroz postojeće servise (bez novih izvora istine), osim obnove sesije i odbacivanja događaja koji pišu uz audit. Pregled prava koristi istu funkciju `computeEntitlements` kao čuvanje, pa prikaz i stvarno stanje ne mogu da se razilaze.

**Tech Stack:** isti kao faza 1a (NestJS 10.4, Drizzle 0.45 + `pg`, PostgreSQL 16, Jest 29, `@nestjs/throttler` 6).

**Spec:** `docs/specs/2026-10-10-licensing-platform-design.md` (§5 „jedna funkcija za izdavanje i prikaz", §6.2 pregled uticaja, §8, §10 sesije uz obnovu, §11). Prethodni plan i odluke: `docs/plans/2026-10-10-admin-panel-phase-1a-core-api.md` (svi Global Constraints iz njega važe i ovde).

## Global Constraints

- Svi Global Constraints iz plana faze 1a važe neizmenjeno (repo, grana po fazi, ručne SQL migracije uz `IF NOT EXISTS`, pravi Postgres u testovima, „preuzmi, ne proveravaj pa piši", audit u istoj transakciji, srpske poruke / engleski kodovi, mutacioni dokaz po tasku, commit poruke).
- Grana: `phase-1b-api`. Sledeća migracija je `0007`.
- Svaka nova `/admin/v1` ruta ima `@RequirePermission` (centralni sken ruta to proverava); svaka nova `/v1` ruta mora ući u klasifikaciju `test/isolation.e2e-spec.ts`.
- Liste: `parseLimit` (podrazumevano 50, najviše 200) i keyset kursor iz `src/common/pagination.ts`; odgovor `{ items, nextCursor }`.
- Nijedan odgovor ne sadrži heš lozinke, TOTP tajnu, heš tokena, heš aktivacionog koda ni privatni ključ; svaki novi endpoint ima test koji to tvrdi za svoja polja.
- Sesija: neaktivnost najviše 12 h, apsolutni vek 24 h od prijave.

## Review Focus

1. **Pregled prava za izmenu koja bi bila odbijena** (npr. isključen modul od kog zavisi drugi): pregled vraća isti kod greške kao čuvanje, i ništa se ne upisuje. Test u Tasku 4.
2. **Obnova sesije posle apsolutnog isteka ili sa već obnovljenim (starim) tokenom**: `401 session_invalid`; stari token posle obnove više ne radi. Test u Tasku 1.
3. **Odbacivanje događaja koji je u međuvremenu uspešno obrađen**: `409 outbox_event_not_pending`, bez audita. Test u Tasku 6.
4. **Lista instalacija filtrirana po klijentu ne vraća instalacije drugog klijenta** ni kad je `subscriptionId` iz drugog klijenta: prazna lista. Test u Tasku 2.
5. **`TRUST_PROXY` sa nevažećom vrednošću** (npr. `yes`): pokretanje pada sa porukom koja imenuje promenljivu; podrazumevano je isključeno. Test u Tasku 6.

---

## File Structure

```text
apps/admin-api/src/
  db/migrations/0007_session_absolute_and_outbox_permission.sql
  operators/  (auth.controller.ts, sessions.service.ts — obnova; operators.controller.ts — čitanje)
  installations/installations-read.controller.ts, installations-read.service.ts
  products/catalogue.controller.ts
  subscriptions/subscriptions-read.controller.ts, rights-preview.ts
  service-tokens/ (čitanje u postojećem kontroleru)
  keys/keys.controller.ts (čitanje u postojećem admin kontroleru)
  outbox/outbox.controller.ts, outbox.service.ts
  dashboard/dashboard.controller.ts
  common/trust-proxy.ts
  installation-api/, hosted-api/ (throttle dekoratori)
test/*.e2e-spec.ts
```

---

### Task 1: Obnova sesije i apsolutni vek

**Files:** Create `src/db/migrations/0007_session_absolute_and_outbox_permission.sql`; Modify `src/db/schema.ts`, `src/operators/sessions.service.ts`, `src/operators/auth.controller.ts`, `src/operators/operator-auth.guard.ts`; Test `test/auth.e2e-spec.ts`.

**Interfaces:** Produces `POST /admin/v1/auth/refresh` (`@AnySession()`) → `200 { token, expiresAt, absoluteExpiresAt }`; `login` odgovor dobija `absoluteExpiresAt`.

Migracija 0007 (komentar zašto, guarded): `operator_session.absolute_expires_at timestamptz` (backfill `= expires_at`, zatim `NOT NULL`); dozvola `outbox.manage` dodeljena samo ulozi `owner` (koristi Task 6).

Pravila: prijava postavlja `absolute_expires_at = now + 24 h`, `expires_at = now + 12 h`. Obnova u jednoj transakciji: uslovni `UPDATE operator_session SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL AND expires_at > now() AND absolute_expires_at > now() RETURNING absolute_expires_at` — nijedan red → `401 session_invalid`; zatim nova sesija sa istim `absolute_expires_at` i `expires_at = min(now + 12 h, absolute_expires_at)`. Guard odbija sesiju kojoj je istekao bilo koji od dva roka.

- [ ] **Step 1: Failing tests:** obnova vraća novi token koji radi na `/me`, a stari vraća 401; dve paralelne obnove istim tokenom → tačno jedna 200; sesija kojoj je `absolute_expires_at` u prošlosti (namestiti u bazi) → obnova 401 i `/me` 401; `expiresAt` posle obnove nikad nije posle `absoluteExpiresAt`.
- [ ] **Step 2–4:** RED → implementacija → GREEN. **Step 5: Commit** „Renew operator sessions within an absolute lifetime".

---

### Task 2: Čitanje instalacija i licenci

**Files:** Create `src/installations/installations-read.service.ts`, `installations-read.controller.ts`; Test `test/installations-read.e2e-spec.ts`.

**Interfaces:**
- `GET /admin/v1/installations?clientId=&subscriptionId=&productId=&status=&limit=&cursor=` (`installation.read`) → `items: [{ id, subscriptionId, clientId, clientName, productKey, kind, name, status, version, releaseChannel, lastHeartbeatAt, createdAt, latestRevision, latestValidUntil }]` (najnovije prvo).
- `GET /admin/v1/installations/:id` (`installation.read`) → isto + `licenses: [{ revision, issuedAt, validUntil, keyId, subscriptionStatus, modules, limits, expiryMode }]` (iz sačuvanog payload-a, najnovija prva, najviše 50), `activationCodeActive: boolean` (postoji nekorišćen, neistekao kod — sam kod se nikad ne vraća).
- Nepoznat id → `404 installation_not_found`.

- [ ] **Step 1: Failing tests:** filter po `clientId` vraća samo instalacije tog klijenta, a kombinacija `clientId` A + `subscriptionId` iz klijenta B vraća praznu listu (Review Focus 4); status filter prihvata samo `pending|active|revoked` (inače 400); detalj vraća licence u opadajućem redosledu revizija; nijedno polje odgovora nije `publicKey`-ov privatni par niti kod (proveriti da u JSON-u nema `code_hash`, `codeHash`, `envelope`); `sales` (ima `installation.read`) dobija 200, sve uloge imaju `installation.read` pa je red u matrici dozvola 200 za svih pet.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „List installations and their licences for operators".

---

### Task 3: Katalog proizvoda

**Files:** Create `src/products/catalogue.controller.ts`; Test `test/catalogue.e2e-spec.ts`.

**Interfaces:** `GET /admin/v1/products/:id/catalogue` (`product.read`) → `{ modules: [{ key, name, description, dependsOn, core, remoteToggle, requiredByProfile, deprecated }], limitTypes: [{ key, name, unit, deprecated }], manifests: [{ version, publishedAt }] }` — moduli i limiti sortirani po ključu, manifesti najnoviji prvi (najviše 20). Proizvod bez manifesta → prazni nizovi.

- [ ] **Step 1: Failing tests:** posle objave v1.0.0 i v1.1.0 (koja izbacuje modul) katalog prikazuje izbačeni modul sa `deprecated: true` i oba manifesta; nepoznat proizvod → 404; sve uloge sa `product.read` dobijaju 200.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Serve a product's module and limit catalogue".

---

### Task 4: Globalna lista pretplata i pregled prava

**Files:** Create `src/subscriptions/subscriptions-read.controller.ts`, `src/subscriptions/rights-preview.ts`; Test `test/rights-preview.e2e-spec.ts`.

**Interfaces:**
- `GET /admin/v1/subscriptions?productId=&clientId=&status=&limit=&cursor=` (`subscription.read`) → `items: [{ id, clientId, clientName, productId, productKey, planId, planName, status, currentPeriodStart, currentPeriodEnd, installationCount }]`.
- `previewRights(db, input: { subscriptionId?: string; clientId?: string; planId: string; extraModules?: string[]; removedModules?: string[]; limitOverrides?: Record<string, number|null> }): Promise<{ ok: true; modules: string[]; limits: Record<string, number|null>; added: string[]; removed: string[]; limitsChanged: string[]; affectedInstallations: number } | { ok: false; code: string; detail: string }>` — za postojeću pretplatu poredi sa sačuvanim efektivnim pravima (isti `storedEffectiveModules` / `previous` kao PATCH); za novu (`clientId` bez `subscriptionId`) `added` = sva prava, `affectedInstallations` = 0. Koristi istu funkciju `computeEntitlements` i ista pravila kao `subscriptions.service` (povučen modul, zavisnosti, limiti) — izdvojiti zajednički deo ako je potrebno, ne duplirati logiku.
- `POST /admin/v1/subscriptions/preview` (`subscription.read`) sa telom iznad (`rejectUnknownFields`) → `200` sa rezultatom (i `ok: false` je 200 — pregled nije greška).

- [ ] **Step 1: Failing tests:** pregled isključenja modula od kog zavisi uključeni → `{ ok: false, code: 'module_dependency' }` isti kod kao PATCH istog tela (Review Focus 1), i posle poziva nema novog audit/outbox/change reda; pregled dodavanja modula vraća `added: [key]` i `affectedInstallations` = broj aktivnih instalacija pretplate; pregled za novu pretplatu na planu sa povučenim modulom vraća isti kod kao kreiranje; lista filtrirana po `productId` ne vraća pretplate drugog proizvoda.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Preview effective rights before saving a subscription".

---

### Task 5: Čitanje operatera, servisnih tokena i ključeva

**Files:** Modify `src/operators/operators.controller.ts`, `src/service-tokens/service-tokens.controller.ts`, `src/keys/keys.controller.ts`; Test `test/admin-reads.e2e-spec.ts`.

**Interfaces:**
- `GET /admin/v1/operators` i `GET /admin/v1/operators/:id` (`operator.manage`) → `{ id, email, displayName, status, roles, createdAt, lastLoginAt }` (`lastLoginAt` = poslednja kreirana sesija).
- `GET /admin/v1/products/:productId/service-tokens` (`service_token.manage`) → `items: [{ id, role, name, createdAt, revokedAt }]`.
- `GET /admin/v1/keys` (`key.rotate`) → `{ keys: [{ keyId, status, activeFrom, activeUntil, retireAfter, publicKey }], latestKeySetIssuedAt }`.

- [ ] **Step 1: Failing tests:** nijedan odgovor ne sadrži ključeve `passwordHash`, `totpSecret`, `totpLastStep`, `tokenHash` (provera nad celim JSON-om); `support` dobija 403 na operatere i ključeve, `owner` 200; lista tokena ne vraća tokene drugog proizvoda.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Let owners read operators, tokens and signing keys".

---

### Task 6: Operativni dodaci (trust proxy, ograničenje `/v1`, red događaja)

**Files:** Create `src/common/trust-proxy.ts`, `src/outbox/outbox.service.ts`, `src/outbox/outbox.controller.ts`; Modify `src/config.ts`, `src/app.setup.ts`, kontroleri pod `src/installation-api/`, `src/hosted-api/`, `src/keys/` (javna ruta); README „Napomene za produkciju"; Test `test/operability.e2e-spec.ts`, `src/common/trust-proxy.spec.ts`.

**Interfaces:**
- `parseTrustProxy(raw: string | undefined): false | number | string[]` — prazno ili `off` → `false`; ceo broj 1–10 → broj skokova; lista IP adresa/CIDR-ova razdvojenih zarezom → niz; sve ostalo baca grešku koja imenuje `TRUST_PROXY`. `loadConfig` dobija `trustProxy`; `app.setup.ts` poziva `app.set('trust proxy', value)` samo kad nije `false`.
- Ograničenja (imenovani throttleri, odvojeni od prijave i aktivacije): `GET /v1/license` i `POST /v1/heartbeat` 120/min po vrednosti zaglavlja `X-Installation-Id` (ili IP-u kad zaglavlje nedostaje); `GET /v1/keys` 60/min po IP-u; hosted rute 600/min po id-u servisnog tokena (ključ = SHA-256 tokena iz zaglavlja, nikad sam token). Prekoračenje → `429 rate_limited`.
- `GET /admin/v1/outbox?stuck=true&limit=&cursor=` (`outbox.manage`) → `items: [{ seq, kind, payload, attempts, lastError, lastAttemptAt, createdAt }]`; `stuck=true` = `processed_at IS NULL AND attempts >= 10`.
- `POST /admin/v1/outbox/:seq/discard { reason }` (`outbox.manage` + `@RequireFreshTotp()`, `reason` 1–500): uslovni `UPDATE outbox_event SET processed_at = now(), last_error = 'discarded: ' || $reason WHERE seq = $1 AND processed_at IS NULL RETURNING seq` — nijedan red → `409 outbox_event_not_pending` (ili 404 ako seq ne postoji); audit `outbox.discard`.

- [ ] **Step 1: Failing tests:** `parseTrustProxy`: `''`, `off` → false; `2` → 2; `10.0.0.1,10.0.0.0/8` → niz; `yes`, `0`, `11` → greška sa `TRUST_PROXY` (Review Focus 5); 121. `GET /v1/license` za istu instalaciju u minuti → 429, a druga instalacija nije pogođena; odbacivanje zaglavljenog događaja → 200, posle toga ga worker ne bira i postoji audit; odbacivanje već obrađenog → 409 bez audita (Review Focus 3); `sales` → 403 na outbox rute; nova javna/tokenska ograničenja ne menjaju klasifikaciju izolacije (test izolacije i dalje prolazi).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Add trust proxy, /v1 rate limits and an outbox discard tool".

---

### Task 7: Kontrolna tabla

**Files:** Create `src/dashboard/dashboard.controller.ts`; Test `test/dashboard.e2e-spec.ts`.

**Interfaces:** `GET /admin/v1/dashboard` (`client.read`) → `{ clients: { active, archived }, subscriptions: [{ productKey, trial, active, pastDue, suspended }], installations: { pending, active, revoked, silentOver24h }, outbox: { pending, stuck }, keys: { activeKeyId, lastRotationAt } }` — `silentOver24h` = aktivne instalacije čiji `last_heartbeat_at` je stariji od 24 h ili null; brojevi iz jednog upita po oblasti (bez N+1).

- [ ] **Step 1: Failing tests:** sa poznatim fixture-ima (2 klijenta, pretplate u dva proizvoda, instalacije u sva tri statusa, jedna aktivna bez heartbeat-a, jedan zaglavljen događaj) svaki broj je tačan; bez ključa `keys.activeKeyId` je `null`; sve uloge sa `client.read` dobijaju 200.
- [ ] **Step 2–4:** RED → GREEN.
- [ ] **Step 5:** Ceo paket: `pnpm test && pnpm typecheck` iz korena → zeleno. **Commit** „Summarise the platform for the dashboard".
