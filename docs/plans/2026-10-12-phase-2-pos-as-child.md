# Faza 2 — POS postaje dete Centralnog admina — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** POS dobija restorane, module i licencu isključivo iz Centralnog admina (roditelj); stari centralni deo POS-a (`central-admin-web` :13002, `central-admin`, `central-auth`, potpisivanje) se briše; Centralni admin dobija On/Off prekidače po modulu.

**Architecture:** Dva kanala, oba ih otvara dete (centrala nikad ne zove instalaciju):
(1) **cloud-api (hosted, mnogo restorana)** koristi servisni token `hosted_service`: čita feed promena, za svaki klijent pita `licenses/check`, a novu pretplatu pretvara u restoran (tenant) sa pozivnicom za vlasnika;
(2) **site-gateway (on_prem, jedan restoran)** je prava instalacija: pri uparivanju cloud-api za njega traži aktivacioni kod od Centralnog admina, gateway se sam aktivira, čuva potpisanu licencu i proverava je `@platform/licensing`-om offline.
Lokalni prekidači restorana (`tenant_module_settings` / `location_module_settings`, `@pos/module-registry`) ostaju kao sloj iznad licence: licenca kaže šta je kupljeno, restoran šta je uključeno.

**Tech Stack:** TypeScript, NestJS 10, Drizzle + PostgreSQL 16 (ručne migracije), Next.js 15, Vitest/Jest, BullMQ (cloud-worker), `@platform/licensing` (Verdaccio na NAS-u).

**Spec:** `D:\Claude\Admin Panel\docs\specs\2026-10-10-licensing-platform-design.md` — §4 (ugovor, format licence, resolver), §6 (aktivacija, izdavanje), §12 (prebacivanje POS-a), §15 faza 2. Istraživanje stanja koda: nalazi su ugrađeni u ovaj plan (POS licenciranje, API-ji Centralnog admina).

**Repoi:** `PK` = `D:\Claude\Platform Kit`, `CA` = `D:\Claude\Admin Panel` (Centralni admin), `POS` = `D:\Claude\Ugostiteljski POS\repo`. Grana u svakom repou: `phase-2-pos-child`. POS radi u sopstvenom worktree-ju (druga sesija koristi glavni checkout). POS testovi se puštaju na NAS-u (`pos-builder-claude`), jer se `pnpm install` na Windows-u zaglavljuje.

## Odluke vlasnika (2026-10-12)

- **Moduli u Centralnom adminu:** svih 18 modula iz `@pos/module-registry` prikazuju se kao On/Off prekidači; 4 jezgra (`identity`, `tenancy`, `modules`, `subscription`) su zaključana na On.
- **Novi klijent:** POS sam pravi restoran čim vidi novu pretplatu; vlasnik restorana dobija **jednokratnu pozivnicu** (kod koji Centralni admin prikaže jednom) i sam postavlja lozinku.
- **Ekrani starog admina:** uređaji/gateway-i → Centralni admin kao instalacije (automatski, jer gateway postaje instalacija); prijave rušenja → ostaju u POS bazi, pregled dolazi u Centralni admin u fazi 3 (nadzor); demo restorani → samo seed; pozadina prijave i Turnstile → konfiguracija (env), bez ekrana.

## Global Constraints

- Imena: reč „admin“ samo u „Centralni admin“; POS back office je „Upravljanje lokalom“. Tekst za korisnika na srpskom (latinica), komentari na engleskom.
- `tenants.id` u POS-u = `client_id` iz Centralnog admina (spec §12).
- Format licence je §4.2 (omotnica `{format:1,key_id,payload,signature}`, Ed25519 nad JCS, base64url, sirov 32-bajtni javni ključ); stari POS format (`EntitlementSnapshot`, SPKI DER, sortirani JSON) se ne zadržava — POS nije u produkciji, nema migracije podataka ni podrške za stare gateway-e (spec §2).
- Isteklo: `expiry_mode = hard_lock` za proizvod `pos`; POS ponašanje se ne menja: posle isteka poslovne akcije odbijene (cloud-api `402 subscription_expired`), gateway zadržava svoju listu dozvoljenih akcija (`close_order`, `print_receipt`, `login`, `logout`, `refresh_entitlement`, `subscription_status`, `health`). `hard-lock.e2e-spec.ts` mora proći.
- Isključen modul i dalje odbija (cloud-api `ModuleGuard` 403 sa imenom modula koji fali).
- Isključenje modula nikad ne briše podatke.
- Tajne (servisni token, aktivacioni kod, pozivnica) prikazuju se jednom i nikad se ne loguju; u bazi samo heš.
- Claim, don't check-then-write; tenant-scope svaki upit; novac u celobrojnim minor jedinicama; nikad lažni uspeh (Noop provajder beleži iskren neuspeh).
- POS migracije: ručne, od `0037` naviše, `IF NOT EXISTS`, komentar „zašto“, unos u `meta/_journal.json`; nikad `drizzle-kit generate`.
- Na NAS-u se nijedan kontejner ne sme gasiti sam od sebe (Container Manager šalje mejl); jednokratni poslovi idu unutar dugotrajnih kontejnera.

## Review Focus

1. **Ista nova pretplata viđena dva puta u feedu (restart workera usred obrade):** restoran se pravi tačno jednom (`tenants.id = client_id` kao ključ, `INSERT … ON CONFLICT DO NOTHING`), pozivnica se ne duplira. Test u Tasku 7.
2. **Centralni admin nedostupan:** cloud-api nastavlja sa poslednjim poznatim stanjem licence do `graceUntil`, posle toga hard lock; gateway radi offline na potpisanoj licenci. Nikad „otključano jer ne znam“. Test u Taskovima 8 i 10.
3. **Pozivnica pogođena napamet ili iskorišćena dvaput:** kod ima ≥50 bita entropije, provera je konstantnog vremena, preuzimanje uslovnim UPDATE-om (jedan uspeh), istek 72 h, ograničenje pokušaja. Test u Taskovima 3 i 9.
4. **Modul isključen dok je kasa usred narudžbe:** sledeći zahtev ka tom modulu dobija 403 sa razumljivom porukom; ništa se ne briše. Test u Tasku 8.
5. **Gateway uparen, pa instalacija opozvana u Centralnom adminu:** gateway pri sledećem osvežavanju dobija `403 installation_revoked` i prelazi u hard lock sa razlogom koji kasa prikazuje. Test u Tasku 10.

---

## Deo A — Centralni admin i Platform Kit

### Task 1: Potpisivanje zahteva prelazi u `@platform/licensing` 0.3.0

**Files:** PK `packages/licensing/src/request-signature.ts` (+ export u `src/index.ts`), `SPEC.md` (odeljak „Potpisani zahtevi“), test `src/request-signature.test.ts`; CA `apps/admin-api/src/installation-api/request-signature.ts` (postaje re-export ili se briše), `apps/*/package.json` → `@platform/licensing@0.3.0`.

**Interfaces — Produces:**
- `canonicalRequest(i: { method: string; pathWithQuery: string; timestamp: string; nonce: string; body: Uint8Array | string }): string` — 5 linija spojenih `\n`: METHOD, pathWithQuery, timestamp, nonce, `sha256hex(body)`.
- `signRequest(i: { installationId: string; privateKey: string /* base64url raw 32B seed */; method; pathWithQuery; body; now?: Date; nonce?: string }): Record<'X-Installation-Id'|'X-Timestamp'|'X-Nonce'|'X-Signature', string>`.
- `verifyRequestSignature(i: { publicKey: string; method; pathWithQuery; body; headers }): boolean` (bez provere sata i nonce-a — to ostaje serveru).

- [ ] **Step 1:** Testovi: postojeći vektori iz `CA/.../request-signature.spec.ts` prelaze u PK i prolaze nad novim modulom; prazno telo daje heš `e3b0c442…b855`; izmena jednog bajta putanje ili tela ruši potpis; `nonce` van `[A-Za-z0-9_-]{16,64}` baca.
- [ ] **Step 2–4:** RED → implementacija (premestiti kod, ne prepisivati) → GREEN; PK `pnpm test`.
- [ ] **Step 5:** Bump `0.3.0`, objava na Verdaccio (`npm publish --registry http://192.168.1.199:4873`); CA prelazi na 0.3.0, ceo CA suite zelen kroz NAS kapiju (`infra/staging/deploy.sh --test-only`).
- [ ] **Step 6: Commit** (PK i CA) „Move request signing into the licensing SDK“.

### Task 2: Servisni endpointi za decu — klijent i instalacija

**Files:** CA `apps/admin-api/src/hosted-api/{hosted-api.controller.ts,hosted-api.service.ts}`, `docs/admin-api.md`; test `test/hosted-children.e2e-spec.ts`.

**Interfaces — Produces** (sve sa `hosted_service` tokenom, proizvod iz tokena, `:productKey` mora odgovarati):
- `GET /v1/products/:productKey/clients/:clientId` → `{ id, name, legalName, pib, email, address, status }`; 404 `client_not_found` ako klijent nema pretplatu na taj proizvod (nikad tuđi klijent).
- `POST /v1/products/:productKey/installations` telo `{ clientId, name }` → kreira `on_prem` instalaciju na živoj pretplati tog klijenta za proizvod iz tokena; odgovor `{ installationId, activationCode, activationCodeExpiresAt }` (kod prikazan jednom, kao kod operatera). Greške: `subscription_not_live` 409, `installation_limit` 409, `delivery_kind_not_allowed` 409. Audit sa akterom „servisni token <ime>“.

- [ ] **Step 1:** Testovi: token proizvoda `pos` ne vidi klijenta koji ima samo pretplatu na `hotel` (404); instalacija preko tokena poštuje limit `installations` (druga → 409 kad je limit 1); aktivacioni kod sa ovog endpointa radi na `POST /v1/installations/activate`; audit red postoji; token uloge `product_publisher` → 403.
- [ ] **Step 2–4:** RED → GREEN (koristi postojeći `InstallationsService.create`, ne duplira logiku).
- [ ] **Step 5: Commit** „Let a hosted child read its clients and request installations“.

### Task 3: Pozivnica za vlasnika (opšta za sve proizvode)

**Files:** CA migracija `0008_owner_invite.sql` (+ journal), `apps/admin-api/src/subscriptions/owner-invite.service.ts`, `hosted-api` (endpoint), `apps/admin-web/app/(dashboard)/subscriptions/[id]/page.tsx` (dugme „Pozivnica za vlasnika“ + `OneTimeSecret`); testovi `owner-invite.service.spec.ts`, admin-web test.

**Interfaces — Produces:**
- Tabela `owner_invite(id, subscription_id, email, code_hash, expires_at, used_at, created_at)`; jedan aktivan po pretplati (novi poništava stari).
- `POST /admin/v1/subscriptions/:id/owner-invite` telo `{ email }` (dozvola `subscription.write`, sveži TOTP) → `{ code, expiresAt }` jednom; kod 12 znakova iz azbuke aktivacionih kodova (≥58 bita), važi 72 h.
- `GET /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite` (hosted) → `{ email, codeHash, expiresAt, usedAt }` ili 404.
- `POST /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite/claim` (hosted) → uslovni UPDATE `used_at IS NULL AND expires_at > now()`; 409 `invite_used`/`invite_expired`.
- `codeHash = sha256hex(code)` (kod je slučajan i dug; nije lozinka).

- [ ] **Step 1:** Testovi: kod se vraća samo jednom i nikad nije u bazi u čistom obliku; novi kod poništava stari; dva paralelna `claim` → tačno jedan uspeh; istekla pozivnica → 409 `invite_expired`; admin-web: kod se prikazuje kroz `OneTimeSecret` i nije u React Query kešu.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Issue one-time owner invites for a child product“.

### Task 4: On/Off prekidači modula

**Files:** CA `apps/admin-web/components/ModuleSwitches.tsx` (novi), `SubscriptionForm.tsx` (zamenjuje `ModulePicker` prekidačima; `PlanForm` zadržava `ModulePicker`), `lib/schemas.ts` (`remoteToggle` u `catalogueModuleSchema`); CA `apps/admin-api/src/subscriptions/subscriptions.service.ts` (`evaluateSubscriptionChange` poštuje `remote_toggle`); testovi.

**Interfaces — Produces:** `ModuleSwitches({ catalogue, value: string[], onChange, previous?, locked?: boolean })` — red po modulu: naziv, opis, prekidač On/Off. Pravila: `core` → On i zaključan („jezgro“); `remoteToggle=false` → zaključan u trenutnom stanju („menja se samo kroz plan“); uključivanje uključuje i zavisnosti (poruka „uključen jer ga traži X“); isključivanje modula od kog zavisi uključen → odbijeno sa porukom; povučeni (`deprecated`) samo ako su u `previous`. `RightsPreview` i dugme „Sačuvaj“ ostaju (pregled uticaja pre čuvanja).
- Server: izmena koja dodaje/uklanja modul sa `remote_toggle=false` van plana → 422 `module_not_remote_toggle`.

- [ ] **Step 1:** Testovi: klik na prekidač „Kasa“ menja `extraModules`/`removedModules` kao ranije; jezgro se ne može isključiti; zavisnost se uključuje automatski; isključivanje zavisnosti uključenog modula je odbijeno; `remoteToggle=false` zaključan; server odbija `module_not_remote_toggle`; dvostruki klik na „Sačuvaj“ šalje jedan zahtev.
- [ ] **Step 2–4:** RED → GREEN; NAS kapija. **Step 5: Commit** „Turn modules on and off per subscription with switches“.

---

## Deo B — POS postaje dete

### Task 5: POS manifest i objava

**Files:** POS `packages/module-registry/src/manifest.ts` (gradi manifest), `apps/cloud-api/src/scripts/publish-manifest.ts` (+ skripta `publish:manifest` u `package.json`), test `packages/module-registry/src/manifest.spec.ts`.

**Interfaces — Produces:** `buildPosManifest(version: string): ProductManifest` — `modules`: svih 18 iz `ALL_MODULES` sa srpskim `name` i `description`, `depends_on` = `dependencies`, `core: true` za `identity`, `tenancy`, `modules`, `subscription`, `remote_toggle: true` za sve ne-jezgro; `limit_types`: `locations` („Lokacije“), `devices` („Uređaji“), `users` („Korisnici“); `expiry_modes: ['hard_lock']`. Skripta šalje `POST {CENTRAL_ADMIN_URL}/v1/products/pos/manifests` sa `product_publisher` tokenom iz `CENTRAL_ADMIN_PUBLISHER_TOKEN`; verzija = verzija `apps/cloud-api/package.json`.

- [ ] **Step 1:** Testovi: manifest ima tačno 18 modula, 4 jezgra; svaki `depends_on` postoji u listi; bez ciklusa; ključevi odgovaraju regexu `^[a-z][a-z0-9_.]{1,63}$`; skripta sa lažnim `fetch`-om šalje tačan JSON i iskreno prijavljuje 409 `manifest_version_not_newer` kao „već objavljeno“, a ostale greške kao neuspeh (izlazni kod ≠ 0).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Publish the POS module manifest to Centralni admin“.

### Task 6: Zaseban ključ za potvrde zaposlenih

Potvrde storniranja/plaćanja (`EmployeeAssertionService`) danas potpisuje ključ licence; on odlazi, pa potvrde dobijaju svoj ključ.

**Files:** POS `apps/cloud-api/src/modules/auth/employee-assertion.service.ts`, `config/config.schema.ts` (`EMPLOYEE_ASSERTION_PRIVATE_KEY`, `EMPLOYEE_ASSERTION_KEY_ID`), `bootstrap/resolve-secrets.ts`, `crypto/ed25519.service.ts` premešten u `apps/cloud-api/src/common/crypto/`; gateway `src/core/employee-assertion.ts`, `config/index.ts` (`EMPLOYEE_ASSERTION_PUBLIC_KEY`), uparivanje ga preuzima (`GET /devices/trust-keys` → `{ employeeAssertion: { keyId, publicKey } }`); testovi postojeći + novi.

- [ ] **Step 1:** Testovi: potvrda potpisana novim ključem prolazi na gateway-u; potvrda potpisana starim ključem licence pada; bez `EMPLOYEE_ASSERTION_PRIVATE_KEY` u produkciji start pada sa jasnom porukom; uparivanje upisuje javni ključ potvrda.
- [ ] **Step 2–4:** RED → GREEN (NAS). **Step 5: Commit** „Give employee assertions their own signing key“.

### Task 7: Veza sa roditeljem u cloud-api i automatsko pravljenje restorana

**Files:** POS `apps/cloud-api/src/modules/parent-link/` (`parent-link.client.ts`, `parent-link.module.ts`, `tenant-provisioning.service.ts`), `apps/cloud-worker/src/workers/ParentFeedWorker.ts` (zamenjuje no-op `EntitlementRefreshWorker`), migracija `0037_parent_link.sql` (+ journal): tabele `parent_feed_cursor(product, since)`, `tenant_licence_state(tenant_id PK, status, subscription_status, modules jsonb, limits jsonb, current_period_end, grace_until, checked_at)`, `owner_invites(tenant_id, subscription_id, email, code_hash, expires_at, used_at)`; config `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_SERVICE_TOKEN`.

**Interfaces — Produces:**
- `ParentLinkClient`: `changes(since): Promise<{changes:{seq,kind,clientId,subscriptionId}[], nextSince}>`, `checkLicence(clientId)`, `getClient(clientId)`, `requestInstallation(clientId, name)`, `getOwnerInvite(subscriptionId)`, `claimOwnerInvite(subscriptionId)` — tanka obloga oko Taskova 2–3; greške mreže → `ParentUnavailableError` (nikad uspeh).
- `TenantProvisioningService.provision(clientId, subscriptionId): Promise<'created'|'exists'>` — u jednoj transakciji: tenant (`id = clientId`, naziv iz `getClient`), pravno lice (naziv, PIB, adresa), uloge iz `seed-role-specs.ts`, red u `owner_invites` (iz `getOwnerInvite`, ako postoji). `ON CONFLICT DO NOTHING` na tenant.
- `ParentFeedWorker`: ponavljajući BullMQ posao (60 s): čita feed od kursora; `created` → `provision` + `refreshLicence`; `updated`/`cancelled` → `refreshLicence(clientId)`; kursor se pomera tek posle uspešne obrade reda. Dodatno, jednom na sat `refreshLicence` za svaki tenant (hvata istek po datumu).
- `refreshLicence(tenantId)` upisuje `tenant_licence_state` iz `checkLicence`.

- [ ] **Step 1:** Testovi (lažni `ParentLinkClient`): `created` pravi tenant sa `id = clientId` i ulogama; isti `created` dvaput → jedan tenant, jedna pozivnica (Review Focus 1); greška na drugom redu ne pomera kursor preko njega; `cancelled` upisuje `status: none`; nedostupan roditelj ne menja postojeće stanje (Review Focus 2); Postgres tier: migracija `0037` se primenjuje i ponovo primenjuje bez greške.
- [ ] **Step 2–4:** RED → GREEN (NAS, Postgres tier na `postgres-test-claude`). **Step 5: Commit** „Provision restaurants from Centralni admin's change feed“.

### Task 8: Licenca u cloud-api — novi čuvar umesto snimka

**Files:** POS `apps/cloud-api/src/modules/licence/licence.guard.ts` (zamenjuje `SubscriptionSnapshotGuard`), `licence-state.service.ts`, `common/guards/module.guard.ts` (čita `request.licence`), `app.module.ts` (redosled čuvara isti); testovi: `hard-lock.e2e-spec.ts` (prilagođen, isti ishodi), `module.guard.spec.ts`, `module-gate-enforcement.e2e-spec.ts`.

**Interfaces — Produces:** `request.licence: { state: 'VALID'|'GRACE'|'EXPIRED'|'NONE'; modules: ReadonlySet<string>; limits: Record<string, number|null> }`.
- Stanje iz `tenant_licence_state`: `status:'active'` i sada ≤ `grace_until` → `VALID` (ili `GRACE` posle `current_period_end`); `expired`/`suspended` ili sada > `grace_until` → `EXPIRED`; nema reda / `none` → `NONE`.
- `EXPIRED` → 402 `subscription_expired`; `NONE` → 402 `no_entitlement` (isti kodovi kao danas). `@SkipAuth` lista nepromenjena.
- `ModuleGuard`: lanac zavisnosti iz registra mora biti u `request.licence.modules`, pa lokalni prekidači restorana kao danas (redovi `central_admin` se brišu u Tasku 11).

- [ ] **Step 1:** Testovi: istekla licenca → 402 `subscription_expired`, `/health/live` 200 (hard-lock spec, isti ishodi); modul isključen u licenci → 403 sa imenom modula koji fali (Review Focus 4); zavisnost isključena → 403 imenuje zavisnost; podaci tenanta posle isključenja i dalje postoje (čitanje kroz drugi modul); stanje starije od `grace_until` bez osvežavanja → hard lock (Review Focus 2).
- [ ] **Step 2–4:** RED → GREEN (NAS). **Step 5: Commit** „Gate cloud-api on the licence state from Centralni admin“.

### Task 9: Aktivacija vlasnika u Upravljanju lokalom

**Files:** POS `apps/cloud-api/src/modules/auth/owner-activation.controller.ts` (+ servis), `apps/admin-web/app/(auth)/aktivacija/page.tsx`, link „Aktivirajte nalog“ na prijavi; testovi.

**Interfaces — Produces:** `POST /auth/owner-activation` (`@SkipAuth`, throttle 5/min po IP) telo `{ email, code, password }` → proveri `owner_invites` (heš, konstantno vreme, istek), `claimOwnerInvite` kod roditelja (uslovni UPDATE na obe strane), napravi zaposlenog-vlasnika sa lozinkom (argon2, kao seed) i ulogom `owner`; odgovor kao prijava. Greške: `invite_invalid` (pogrešan kod ili mejl — ista poruka), `invite_used`, `invite_expired`, `password_too_weak`.

- [ ] **Step 1:** Testovi: ispravan kod pravi vlasnika i prijavljuje ga; pogrešan kod i pogrešan mejl daju istu poruku; dva paralelna zahteva → jedan vlasnik (Review Focus 3); šesti pokušaj u minuti → 429; stranica ne šalje zahtev za lozinku kraću od 12 znakova.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Let a restaurant owner activate their account from an invite“.

### Task 10: Gateway kao instalacija

**Files:** POS gateway `src/licensing/` (`licence-store.ts` — SQLite: omotnica, skup ključeva, `VerifierMemory`, privatni ključ instalacije; `licence-client.ts` — `GET /v1/license`, `POST /v1/heartbeat`, `GET /v1/keys?since=` sa `signRequest`), `components/hard-lock.ts` i `module-access-resolver.ts` (čitaju `evaluateLicense` + `createAccessResolver`), `bootstrap/cloud-link.ts` (uparivanje: cloud-api vraća i `activationCode` dobijen iz Taska 2; gateway generiše par ključeva i zove `POST /v1/installations/activate`), config `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_ROOT_KEYSET` (pinovan koreni skup); briše se `entitlement-cache.ts` i `GET /entitlements/current/:tenantId` zavisnost; cloud-api `POST /devices/pairing-codes/redeem` za `site_gateway` dodaje `activationCode`.

**Interfaces — Produces:** `LicenceState = { state: 'VALID'|'GRACE'|'EXPIRED'|'INVALID'; reason?: string; modules: string[] }`; `HardLockManager.getHardLockState()` zadržava postojeće kodove razloga i dozvoljene akcije, a mapira `INVALID:clock_rollback` → `CLOCK_TAMPER_SUSPECTED`, `EXPIRED` → `ENTITLEMENT_EXPIRED`, nema licence → `ENTITLEMENT_MISSING`, `403 installation_revoked` → novi `INSTALLATION_REVOKED` (srpska poruka na kasi).
- Osvežavanje: heartbeat na 5 min (upisuje `lastServerTime`), `GET /v1/license` sa `If-None-Match` kad heartbeat javi noviju reviziju ili na 1 h.

- [ ] **Step 1:** Testovi: uparivanje aktivira instalaciju i čuva licencu; restart gateway-a radi offline na sačuvanoj licenci; vraćen sat → `CLOCK_TAMPER_SUSPECTED`; opozvana instalacija → `INSTALLATION_REVOKED` (Review Focus 5); isključen modul u novoj reviziji → ruta modula odbijena posle osvežavanja; zapis memorije se čuva posle svake evaluacije; tuđa licenca (drugi `installation_id`) → `INVALID`.
- [ ] **Step 2–4:** RED → GREEN (NAS). **Step 5: Commit** „Make the site gateway a licensed installation of Centralni admin“.

---

## Deo C — Brisanje starog centralnog dela

### Task 11: Uklanjanje starog admina i potpisivanja iz POS-a

**Files (brisanje):** `apps/central-admin-web/`; cloud-api `modules/central-admin/`, `modules/central-auth/`, `modules/subscription/{entitlement-signer.service.ts,entitlement.service.ts,entitlement.controller.ts,plan*.ts,subscription*.ts,subscription-webhook-signature.service.ts}` (zadržava se samo ono što Task 8 koristi), `scripts/reissue-entitlements.ts`, `common/security/mfa-encryption.service.ts`, `packages/entitlement-contracts/`, `packages/time/` (prazan), `infrastructure/docker/Dockerfile.central-admin-web` i servis u compose-u, env `CENTRAL_*`, `PROXY_IDENTITY_CENTRAL_ADMIN_WEB*`, `ENTITLEMENT_PRIVATE_KEY`, `ENTITLEMENT_KEY_ID`, `ENTITLEMENT_KEY_PUBLIC`, `ENTITLEMENT_PUBLIC_KEY`, `SUBSCRIPTION_WEBHOOK_SECRET`, kolačić `central_access_token`, `ProxyIdentityApp.centralAdminWeb`.
**Files (izmene):** migracija `0038_drop_central.sql` (+ journal): drop `entitlement_snapshots`, `entitlement_public_keys`, `subscriptions`, `plans`, `central_admin_users`, enumi `plan_code`, `subscription_status`, `central_admin_role`, `platform_login_background`, `platform_turnstile_settings`; `DELETE FROM tenant_module_settings WHERE set_by_actor_type = 'central_admin'`; `demo-tenant` → bez kontrolera, samo seed; `platform` → Turnstile i pozadina prijave iz env (`TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`, `LOGIN_BACKGROUND_URL`), bez `CentralAuthModule`; `owner-digest.service.ts` čita `tenant_licence_state`; `seed.ts` bez planova/snimaka/centralnog korisnika, upisuje `tenant_licence_state` za demo (`status:'active'`, svih 18 modula); `demo-table-policy.ts`; `@pos/money` → `@platform/money` u pos-web i guest-web; `CLAUDE.md`, `/verify-suite`, `.claude/launch.json`, hook `check-tenant-scoping`.

- [ ] **Step 1:** Testovi koji dokazuju da ništa nije visilo o obrisanom: ceo cloud-api suite, Postgres tier (migracije `0037`–`0038` primenjene na čistu i na postojeću bazu), gateway suite, admin-web, pos-web, guest-web; `grep` za `central-admin|central_admin|CentralAuth|EntitlementSnapshot|entitlement-contracts` u `apps/` i `packages/` → 0 pogodaka van istorijskih migracija.
- [ ] **Step 2:** Brisanje i izmene; seed pravi demo restoran koji radi bez centralnog dela.
- [ ] **Step 3:** Sve iz Step 1 zeleno na NAS-u. **Step 4: Commit** (više commit-ova po celinama) „Remove the old central admin from POS“.

### Task 12: NAS staging i ceo tok od kraja do kraja

**Files:** POS `infrastructure/nas/` (compose bez `central-admin-web-claude`; nove promenljive; `deploy.sh` posle starta objavljuje manifest), `README.md`; CA `README.md` (koraci za proizvod `pos`); E2E `apps/admin-web/e2e/parent-child.spec.ts` u POS-u (Playwright protiv NAS staging-a ili lokalno).

- [ ] **Step 1 (operater, jednom):** u Centralnom adminu napraviti proizvod `pos` (`hard_lock`, isporuke `hosted` + `on_prem`), servisne tokene `hosted_service` i `product_publisher`; tokene upisati u `/volume1/ci/pos/staging.env` (chmod 600). Uputstvo korak po korak u README.
- [ ] **Step 2:** E2E tok: klijent → pretplata sa planom → POS sam napravi restoran (≤ 2 min) → pozivnica → vlasnik se aktivira na `/aktivacija` → uparivanje gateway-a → kasa prodaje → u Centralnom adminu prekidač „production“ Off → KDS rute odbijene posle osvežavanja → On → rade.
- [ ] **Step 3:** Deploy oba sistema na NAS, nijedan `-claude` kontejner u stanju Exited, `:13002` više ne postoji.
- [ ] **Step 4: Commit** „Run POS as a child of Centralni admin on the NAS staging“.

---

## Van ove faze (svesno)

- Gateway bez interneta koji licencu dobija preko cloud-api posrednika (spec §12, druga rečenica): gateway radi offline na poslednjoj licenci do `grace_until`; posrednik dolazi kasnije.
- Pregled prijava rušenja, flota sa metrikama, ciljne verzije (faza 3); naplata (faza 4); `@platform/time` (nema šta da se premesti — `@pos/time` je prazan).
