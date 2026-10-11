# Admin Panel — faza 1b-web (web interfejs) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `apps/admin-web` — web interfejs Admin Panela na srpskom: prijava sa TOTP-om, kontrolna tabla, klijenti, proizvodi (katalog, planovi, servisni tokeni), pretplate sa pregledom prava pre čuvanja, instalacije (aktivacioni kod, licence, opoziv), ključevi, operateri, red događaja i audit.

**Architecture:** Next.js App Router aplikacija sa tankim BFF slojem: pregledač nikad ne vidi token sesije — Next route handler-i drže ga u `httpOnly` kolačiću i prosleđuju zahteve ka `admin-api`. Izgled (ljuska, sidebar, tema, stanja učitavanja/greške, straničenje) se preuzima iz POS-ovog `apps/central-admin-web` kopiranjem i prilagođavanjem, bez zavisnosti od POS paketa. Nema lažnih (mock) podataka: svaki ekran radi samo nad pravim API-jem.

**Tech Stack:** Next.js ^15.5, React ^19, TypeScript 5.5, Tailwind CSS ^3.4, TanStack Query ^5, zod ^3, lucide-react, `qrcode` (za otpauth QR), Vitest + Testing Library + jsdom, Playwright (E2E).

**Spec:** `docs/specs/2026-10-10-licensing-platform-design.md` (§3 `admin-web`, §4.1 formulari iz manifesta, §6.2 prikaz uticaja pre isključenja, §8 flota, §10 uloge i ponovna TOTP potvrda, §16 E2E tok operatera). API: `docs/admin-api.md`, plan `docs/plans/2026-10-11-admin-panel-phase-1b-api.md` (mora biti završen pre ovog plana).

## Global Constraints

- Repo `D:\Claude\Admin Panel`, grana `phase-1b-web`, workspace paket `apps/admin-web` (port `3100`, `ADMIN_API_URL` podrazumevano `http://localhost:4100`).
- Sav tekst u interfejsu na srpskom (latinica), komentari u kodu na engleskom. Poruke grešaka sa API-ja se prikazuju onakve kakve stignu (`message`), a polje greške se vezuje po `code` gde postoji.
- Token sesije živi samo u kolačiću `ap_session` (`httpOnly`, `SameSite=Strict`, `Path=/`, `Secure` kad `NODE_ENV=production`); nikad u `localStorage`, `sessionStorage`, URL-u ni u JS promenljivoj klijenta.
- Svi pozivi API-ja idu kroz `/api/admin/*` (BFF). BFF nikad ne prosleđuje `Authorization` koji je poslao pregledač; mutirajući zahtevi (`POST`/`PATCH`/`DELETE`) moraju imati zaglavlje `X-Admin-Web: 1` i `Origin` jednak sopstvenom poreklu, inače `403`.
- Novac se prikazuje iz `priceMinor` (para) kao dinari sa dve decimale; unos se pretvara u celobrojne minor jedinice pre slanja.
- Akcije koje API štiti ponovnom TOTP potvrdom (kreiranje operatera, izmena operatera, kreiranje/opoziv servisnog tokena, rotacija ključa, opoziv instalacije, odbacivanje događaja) uvek idu kroz zajednički dijalog `FreshTotpDialog`.
- Interfejs sakriva ili onemogućava akcije za koje operater nema dozvolu (iz `/admin/v1/auth/me`), ali se na to ne oslanja: API je izvor istine, a 403 se prikazuje razumljivo.
- Tajne prikazane jednom (aktivacioni kod, servisni token, otpauth adresa novog operatera) prikazuju se samo u odgovoru na akciju, nikad se ne keširaju u React Query kešu i nestaju sa zatvaranjem prozora.
- Testovi: Vitest za komponente, hook-ove i BFF route handler-e (sa lažnim `fetch`-om ka API-ju); Playwright E2E protiv pravog `admin-api` i test baze (Task 11).
- Commit poruke kao u fazi 1a.

## Review Focus

1. **Istekla sesija usred rada** (API vrati 401): korisnik se preusmerava na prijavu sa porukom, kolačić se briše, nema beskonačne petlje zahteva. Test u Tasku 2.
2. **Dvostruki klik na „Sačuvaj" ili „Opozovi"**: šalje se jedan zahtev (dugme onemogućeno dok traje). Test u Tasku 6 i Tasku 9.
3. **Promena pretplate koja bi bila odbijena** (zavisnost modula): pregled prava prikazuje razlog pre čuvanja, a dugme „Sačuvaj" je onemogućeno. Test u Tasku 8.
4. **Zahtev ka BFF-u sa drugog porekla** (CSRF pokušaj): `403`, zahtev ne stiže do API-ja. Test u Tasku 2.
5. **Aktivacioni kod / token / otpauth prikazan jednom**: posle zatvaranja prozora i povratka na stranicu više se ne vidi. Test u Tasku 7 i Tasku 9.

---

## File Structure

```text
apps/admin-web/
  package.json  next.config.js  tailwind.config.ts  postcss.config.js  tsconfig.json  vitest.config.ts  playwright.config.ts
  middleware.ts                         preusmeravanje neprijavljenih na /login
  app/layout.tsx  app/globals.css  app/theme-script.tsx  app/error.tsx  app/not-found.tsx
  app/(auth)/login/page.tsx
  app/(dashboard)/layout.tsx            ljuska: sidebar + header
  app/(dashboard)/{dashboard,clients,clients/[id],products,products/[id],subscriptions/[id],installations/[id],keys,operators,outbox,audit}/page.tsx
  app/api/auth/{login,logout,refresh,me}/route.ts
  app/api/admin/[...path]/route.ts      BFF proxy
  lib/bff.ts                            kolačić, provera porekla, prosleđivanje
  lib/api.ts                            klijent: fetch kroz BFF, ApiError, zod šeme
  lib/schemas.ts  lib/format.ts  lib/money.ts  lib/permissions.ts  lib/utils.ts  lib/theme.ts  lib/status-labels.ts
  hooks/                                React Query hook-ovi po resursu
  components/                           DashboardSidebar, DashboardHeader, DataState, Pagination, Providers, ThemeProvider,
                                        FreshTotpDialog, OneTimeSecret, ConfirmDialog, FormField, StatusBadge, ModulePicker, RightsPreview
  e2e/operator-flow.spec.ts
```

---

### Task 1: Paket, ljuska i tema

**Files:** Create konfiguracione fajlove iz File Structure, `app/layout.tsx`, `app/(dashboard)/layout.tsx`, `components/{DashboardSidebar,DashboardHeader,DataState,Pagination,Providers,ThemeProvider,StatusBadge}.tsx`, `lib/{utils,format,theme,status-labels}.ts`, `app/theme-script.tsx`; Test `components/__tests__/*.test.tsx`.

Kopirati iz `D:\Claude\Ugostiteljski POS\repo\apps\central-admin-web\` (samo čitanje u tom repou) `components/DashboardSidebar.tsx`, `DashboardHeader.tsx`, `DataState.tsx`, `Pagination.tsx`, `Providers.tsx`, `ThemeProvider.tsx`, `app/theme-script.tsx`, `app/globals.css`, `tailwind.config.ts`, `lib/utils.ts`, `lib/format.ts`, `lib/theme.ts` — ukloniti sve vezano za mock podatke, Turnstile, crash reporter, `@pos/*`. Stavke sidebar-a (tim redom): Kontrolna tabla, Klijenti, Proizvodi, Ključevi, Operateri, Red događaja, Audit. Naslov aplikacije „Admin Panel".

- [ ] **Step 1: Failing tests:** sidebar prikazuje tačno sedam stavki gornjim redom sa linkovima `/dashboard`, `/clients`, `/products`, `/keys`, `/operators`, `/outbox`, `/audit`; `DataState` prikazuje učitavanje, praznu listu i grešku sa porukom; `Pagination` sa `nextCursor: null` onemogućava „Sledeća"; prebacivanje teme menja klasu `dark` na `<html>`.
- [ ] **Step 2–4:** RED → implementacija → GREEN; `pnpm --filter admin-web build` prolazi.
- [ ] **Step 5: Commit** „Scaffold admin-web with the shell carried over from the POS".

---

### Task 2: BFF — sesija u kolačiću i proxy

**Files:** Create `lib/bff.ts`, `app/api/auth/{login,logout,refresh,me}/route.ts`, `app/api/admin/[...path]/route.ts`, `middleware.ts`; Test `lib/__tests__/bff.test.ts`, `app/api/__tests__/*.test.ts`.

**Interfaces:**
- `POST /api/auth/login { email, password, totp }` → prosleđuje na `POST {ADMIN_API_URL}/admin/v1/auth/login`; na 200 postavlja `ap_session` (vrednost = token, `Max-Age` do `absoluteExpiresAt`) i vraća `{ expiresAt, absoluteExpiresAt }` (bez tokena); greške prosleđuje kao `{ code, message }` sa istim statusom.
- `POST /api/auth/refresh` → `POST …/auth/refresh` sa tokenom iz kolačića; zamenjuje kolačić. `POST /api/auth/logout` → `POST …/auth/logout` pa briše kolačić (briše ga i kad API vrati grešku). `GET /api/auth/me` → `…/auth/me`.
- `/api/admin/[...path]` → isti metod, putanja i query na `{ADMIN_API_URL}/admin/v1/<path>`, telo i zaglavlja `Content-Type`, `X-TOTP` prosleđena; `Authorization: Bearer <kolačić>`; BFF postavlja `X-Forwarded-For` na adresu klijenta koju sam vidi (dolazni `X-Forwarded-For` od pregledača se odbacuje, ne nadovezuje), da bi ograničenje prijave i audit u API-ju videli operatera, a ne BFF (API se tada pokreće sa `TRUST_PROXY` = adresa BFF-a); ostala dolazna zaglavlja se ne prosleđuju. Odgovor API-ja se vraća sa istim statusom i telom; 401 sa API-ja briše kolačić — osim kad je zahtev poslat sa starim tokenom koji je u međuvremenu obnovljen (kolačić se tada ne dira).
- CSRF pravilo za mutirajuće metode (Global Constraints) → `403 { code: 'csrf_rejected' }` bez poziva API-ja.
- `middleware.ts`: stranice osim `/login` bez kolačića → preusmeravanje na `/login?next=<putanja>`.
- Klijent: kad `expiresAt` padne ispod 30 min, jedan poziv `/api/auth/refresh` (ne paralelno više njih).

- [ ] **Step 1: Failing tests:** proxy šalje `X-Forwarded-For` = adresa klijenta i odbacuje dolazni `X-Forwarded-For`; prijava postavlja `httpOnly` kolačić i telo odgovora ne sadrži token; proxy dodaje `Authorization` iz kolačića i ne prosleđuje `Authorization` iz dolaznog zahteva; `POST` bez `X-Admin-Web` ili sa tuđim `Origin` → 403 i lažni `fetch` ka API-ju nije pozvan (Review Focus 4); 401 sa API-ja briše kolačić, a klijentski sloj preusmerava na `/login` tačno jednom (Review Focus 1); odjava briše kolačić i kad API odgovori 500.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Keep the session token server-side behind a BFF".

---

### Task 3: API klijent, šeme i zajedničke komponente

**Files:** Create `lib/api.ts`, `lib/schemas.ts`, `lib/money.ts`, `lib/permissions.ts`, `hooks/useMe.ts`, `components/{FreshTotpDialog,OneTimeSecret,ConfirmDialog,FormField}.tsx`; Test odgovarajući `__tests__`.

**Interfaces:**
- `api<T>(method, path, { body?, totp?, schema }): Promise<T>` — poziva `/api/admin/<path>` sa `X-Admin-Web: 1`; validira odgovor zod šemom; ne-2xx → `ApiError { status, code, message }`.
- `toMinor(input: string): number` (prihvata `1.234,56` i `1234.56`, odbija više od dve decimale) i `formatRsd(minor: number): string`.
- `can(me, permission): boolean`.
- `FreshTotpDialog` — `open`, `title`, `onConfirm(totp: string): Promise<void>`; šest cifara, dugme onemogućeno dok poziv traje, prikazuje `totp_required` poruku i ostaje otvoren za novi kod.
- `OneTimeSecret` — prikazuje vrednost sa dugmetom „Kopiraj" i upozorenjem „Prikazuje se samo jednom"; vrednost drži samo u sopstvenom stanju.

- [ ] **Step 1: Failing tests:** `toMinor('1.234,56') === 123456`, `toMinor('12.345') ` baca, `formatRsd(123456) === '1.234,56 RSD'`; `api` baca `ApiError` sa `code` iz tela; odgovor koji ne odgovara šemi baca; `FreshTotpDialog` šalje kod jednom na dvostruki klik; `OneTimeSecret` posle zatvaranja i ponovnog renderovanja roditelja ne prikazuje vrednost.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Add the typed API client and shared dialogs".

---

### Task 4: Prijava i odjava

**Files:** Create `app/(auth)/login/page.tsx`; dopuna `DashboardHeader` (ime operatera, uloge, „Odjavi se"); Test `app/(auth)/login/__tests__/page.test.tsx`.

Forma: e-pošta, lozinka, šestocifreni kod iz aplikacije za autentifikaciju; greške `invalid_credentials` i `rate_limited` prikazane porukom sa API-ja; posle uspeha preusmeravanje na `next` ili `/dashboard` (samo relativne putanje — `next=https://…` se ignoriše).

- [ ] **Step 1: Failing tests:** uspešna prijava preusmerava na `/dashboard`; `next=//evil.com` preusmerava na `/dashboard`; poruka greške sa API-ja se prikazuje; dugme onemogućeno dok traje zahtev.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Sign operators in with password and TOTP".

---

### Task 5: Kontrolna tabla i audit

**Files:** Create `app/(dashboard)/dashboard/page.tsx`, `app/(dashboard)/audit/page.tsx`, `hooks/useDashboard.ts`, `hooks/useAudit.ts`; Test `__tests__`.

Kontrolna tabla prikazuje kartice iz `GET /dashboard`: klijenti, pretplate po proizvodu i statusu, instalacije (sa „utihnulih preko 24 h" naglašenim), red događaja (zaglavljeni naglašeni, link na `/outbox` za `outbox.manage`), aktivni ključ i datum poslednje rotacije. Audit: lista sa filterom tip/id entiteta i straničenjem kursorom.

- [ ] **Step 1: Failing tests:** svaki broj iz lažnog odgovora se prikazuje; kartica reda događaja sa `stuck > 0` ima upozoravajući stil; audit straničenje šalje `cursor` iz `nextCursor`.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Show the dashboard and the audit trail".

---

### Task 6: Klijenti

**Files:** Create `app/(dashboard)/clients/page.tsx`, `clients/[id]/page.tsx`, `components/ClientForm.tsx`, `hooks/useClients.ts`; Test `__tests__`.

Lista sa filterom statusa i straničenjem; „Novi klijent" (forma: naziv, pravno lice, PIB, matični broj, adresa, e-pošta, SEF id, beleške). Detalj: podaci sa izmenom, arhiviranje (potvrda), lista pretplata klijenta (link na `/subscriptions/[id]`, dugme „Nova pretplata") i lista instalacija klijenta. Greške `invalid_pib` i sl. vezane za polje.

- [ ] **Step 1: Failing tests:** `invalid_pib` sa API-ja se prikazuje ispod polja PIB; dvostruki klik na „Sačuvaj" šalje jedan zahtev (Review Focus 2); arhiviranje traži potvrdu; detalj prikazuje pretplate i instalacije iz dva poziva.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Manage clients in the web interface".

---

### Task 7: Proizvodi — katalog, planovi, servisni tokeni

**Files:** Create `app/(dashboard)/products/page.tsx`, `products/[id]/page.tsx` (kartice: Podaci, Katalog, Planovi, Servisni tokeni), `components/{ProductForm,PlanForm,ModulePicker}.tsx`, `hooks/useProducts.ts`; Test `__tests__`.

- `ModulePicker({ catalogue, value, onChange, previous? })`: jezgro (`core`) uvek označeno i onemogućeno; povučeni (`deprecated`) moduli se ne mogu dodati (prikazani samo ako su već u `previous`); označavanje modula automatski označava njegove `dependsOn` (i prikazuje zašto), a skidanje modula od kog zavisi označeni prikazuje upozorenje i ne skida ga.
- `PlanForm`: naziv, moduli (`ModulePicker`), limiti (polje po tipu limita iz kataloga; prazno = bez ograničenja), cena (`toMinor`), valuta, period, probni dani, aktivan.
- Servisni tokeni: lista, „Novi token" (uloga, naziv) kroz `FreshTotpDialog` → `OneTimeSecret` sa tokenom; opoziv kroz `FreshTotpDialog`.

- [ ] **Step 1: Failing tests:** označavanje modula sa zavisnošću označava i zavisnost; core modul se ne može skinuti; povučen modul nije ponuđen za dodavanje; cena `1.200,00` šalje `priceMinor: 120000`; novi token se prikazuje jednom i ne pojavljuje se posle zatvaranja i osvežavanja liste (Review Focus 5).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Manage products, plans and service tokens".

---

### Task 8: Pretplata sa pregledom prava

**Files:** Create `app/(dashboard)/subscriptions/[id]/page.tsx` (i forma za novu pod klijentom), `components/{SubscriptionForm,RightsPreview}.tsx`, `hooks/useSubscriptions.ts`; Test `__tests__`.

Forma: plan (samo aktivni planovi proizvoda), dodatni i uklonjeni moduli (`ModulePicker` sa `previous` = trenutna efektivna prava), prepisani limiti, status, početak i kraj perioda. `RightsPreview` poziva `POST /subscriptions/preview` (debounce 400 ms, samo poslednji odgovor se primenjuje) i prikazuje dodate i uklonjene module, promenjene limite i broj pogođenih instalacija; za `ok: false` prikazuje poruku za `code` i onemogućava „Sačuvaj". Otkazana pretplata je samo za čitanje.

- [ ] **Step 1: Failing tests:** pregled sa `ok: false, code: 'module_dependency'` prikazuje razlog i „Sačuvaj" je onemogućeno (Review Focus 3); zakasneli odgovor starijeg pregleda ne prepisuje noviji; pregled prikazuje „Pogođene instalacije: 2"; otkazana pretplata nema aktivna polja.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Edit subscriptions with a live rights preview".

---

### Task 9: Instalacije

**Files:** Create `app/(dashboard)/installations/[id]/page.tsx`, `components/{InstallationCreateDialog,RevokeDialog}.tsx`, `hooks/useInstallations.ts`; Test `__tests__`.

Nova instalacija (sa stranice pretplate): vrsta (samo vrste koje proizvod dozvoljava), naziv → `OneTimeSecret` sa aktivacionim kodom (grupisano 5+5 znakova, „važi 72 sata"). Detalj: podaci, status, verzija, poslednji heartbeat, kanal, tabela licenci (revizija, izdata, važi do, ključ, status pretplate, moduli), „Aktivacioni kod je aktivan" kad jeste. „Opozovi" → razlog + `FreshTotpDialog`.

- [ ] **Step 1: Failing tests:** aktivacioni kod se prikazuje jednom i nije u React Query kešu (Review Focus 5); dvostruka potvrda opoziva šalje jedan zahtev (Review Focus 2); `already_revoked` prikazuje poruku i osvežava detalj; tabela licenci je u opadajućem redosledu revizija.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Create, inspect and revoke installations".

---

### Task 10: Ključevi, operateri, red događaja i dozvole u interfejsu

**Files:** Create `app/(dashboard)/{keys,operators,outbox}/page.tsx`, `components/{OperatorForm,OtpauthQr}.tsx`, `hooks/{useKeys,useOperators,useOutbox}.ts`; Test `__tests__`.

- Ključevi: lista (status, aktivan od/do, povlačenje), „Rotiraj ključ" (potvrda koja objašnjava posledice + `FreshTotpDialog`).
- Operateri: lista, „Novi operater" (e-pošta, ime, privremena lozinka, uloge) kroz `FreshTotpDialog` → `OtpauthQr` (QR iz `qrcode` + tekst adrese, prikaz jednom); izmena uloga/statusa kroz `FreshTotpDialog`; `last_owner` greška prikazana.
- Red događaja: zaglavljeni događaji (vrsta, pokušaji, poslednja greška, vreme), „Odbaci" (razlog + `FreshTotpDialog`).
- Dozvole: stavke sidebar-a i dugmad za koje `can(me, …)` vraća false su skriveni (ključevi, operateri, red događaja) ili onemogućeni sa objašnjenjem; direktan odlazak na stranicu bez dozvole prikazuje „Nemate dozvolu" (API 403).

- [ ] **Step 1: Failing tests:** operater sa ulogom `support` ne vidi stavke Ključevi i Operateri; QR novog operatera se prikazuje jednom; odbacivanje šalje razlog i `X-TOTP`; 403 sa API-ja prikazuje „Nemate dozvolu".
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Manage keys, operators and the outbox".

---

### Task 11: E2E tok operatera (Playwright)

**Files:** Create `playwright.config.ts`, `e2e/operator-flow.spec.ts`, `e2e/setup.ts`; dopuna root `package.json` (`test:e2e`), README sekcija „E2E".

`e2e/setup.ts` (pre testa): resetuje test bazu kroz harness `admin-api`, primenjuje migracije, pravi vlasnika preko `bootstrap-owner` sa poznatom lozinkom i čita TOTP tajnu iz baze, pokreće `admin-api` (test baza, apsolutni privremeni `SIGNING_KEYS_DIR`) i `admin-web` (`ADMIN_API_URL` ka njemu). Test (spec §16): prijava (TOTP generisan iz tajne) → prva rotacija ključa → klijent → proizvod + servisni token → objava manifesta preko API-ja tim tokenom → plan → pretplata → instalacija (čitanje aktivacionog koda sa ekrana) → aktivacija preko `POST /v1/installations/activate` sa generisanim Ed25519 parom → isključenje dodatnog modula na pretplati (pregled prikazuje uklanjanje) → posle obrade reda (`admin-worker` pokrenut u setup-u ili `processOutboxBatch` pozvan) detalj instalacije prikazuje novu reviziju licence bez tog modula.

- [ ] **Step 1:** Napisati test → pokrenuti → FAIL dok tok nije kompletan, zatim PASS.
- [ ] **Step 2:** `pnpm test`, `pnpm typecheck`, `pnpm --filter admin-web test:e2e` → zeleno.
- [ ] **Step 3: Commit** „Prove the operator flow end to end".
