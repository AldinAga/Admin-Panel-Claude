# Centralni admin — liquid glass redizajn — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ceo web interfejs Centralnog admina (`apps/admin-web`) dobija „liquid glass“ izgled odobren u prototipu `docs/design/liquid-glass-mockup.html`, sa modernijom kontrolnom tablom (trendovi, grafikoni, brze akcije) i izborom teme Sistem/Svetla/Tamna.

**Architecture:** Jedan sloj dizajnerskih tokena i staklenih primitiva (CSS promenljive + nekoliko React komponenti) zamenjuje nedefinisane Tailwind klase; sve stranice se prebacuju na te primitive bez promene ponašanja. Kontrolna tabla dobija nov endpoint sa dnevnim nizovima za trendove. Bez novih UI biblioteka — CSS + SVG, uz `prefers-reduced-motion` i rezervu za pregledače bez `backdrop-filter`.

**Tech Stack:** Next.js 15, React 19, Tailwind 3.4 (tokeni kroz CSS promenljive), TanStack Query 5, Vitest + Testing Library, Playwright (postojeći E2E), NestJS + Drizzle za endpoint.

**Spec (dizajn):** `docs/design/liquid-glass-mockup.html` — odobren od vlasnika 2026-10-17 (originalne boje; mrlje iza stakla prigušene: opacity .28, `blur(60px) saturate(70%)`; svetla tema sa „multiply“ mrljama i obojenom senkom; odsjaj oko kursora prečnika 120 px; izbor teme Sistem/Svetla/Tamna, podrazumevano Sistem). Dizajn smernice: Kyant0/AndroidLiquidGlass (vibrancy ≈ saturate 1,5–1,6; blur; svetao obod; opružne animacije pri pritisku).

## Global Constraints

- Vrednosti iz prototipa su obavezujuće: tokeni `--bg-1/--bg-2/--text/--muted/--glass/--glass-strong/--edge/--edge-soft/--accent/--ok/--warn/--danger/--shadow/--blob-opacity/--blob-blend/--glare/--inset-top/--row` sa tamnim i svetlim vrednostima iz `liquid-glass-mockup.html`; staklo `backdrop-filter: blur(22px) saturate(160%)`; radijus kartica 26px; opruga `cubic-bezier(.34,1.56,.64,1)`.
- Tema: `data-theme` na `<html>` = `light` | `dark`, bez atributa = prati sistem (`prefers-color-scheme`); izbor se pamti u `localStorage` (`lg-theme`), skript pre hidratacije sprečava bljesak pogrešne teme.
- Izbor teme su tri ikonice (monitor = prati sistem, sunce = svetla, mesec = tamna) u kliznom staklenom izboru, sa `title`/`aria-label` na srpskom i `role="radiogroup"` — ne tekst.
- Responsive (provereno na prototipu pri 360/375/768/1000/1024/1440 px, bez horizontalnog skrola): ≤1100 px dve KPI kolone i gornja traka se prelama; ≤900 px bočni meni postaje stakleni „drawer“ koji otvara dugme ☰ (zatvara se klikom van njega ili Escape), izbor perioda ide u svoj red, plutajuća traka se širi preko cele širine; ≤380 px jedna KPI kolona. Svaki grid potomak ima `min-width: 0`.
- Sav tekst na srpskom (latinica), komentari na engleskom. Reč „admin“ samo u „Centralni admin“.
- Ponašanje i bezbednost se ne menjaju: BFF, kolačići, TOTP dijalozi, tajne prikazane jednom (nikad u React Query kešu), zaštite od dvostrukog klika, dozvole. Svi postojeći testovi i E2E tok operatera moraju proći (dozvoljene samo izmene selektora).
- Pristupačnost: kontrast teksta ≥ 4.5:1 u obe teme; `prefers-reduced-motion` gasi pomeranje mrlja, odbrojavanje i opruge; fokus vidljiv; prekidači imaju `role="switch"`.
- Rezerva: bez `backdrop-filter` staklo dobija neprozirniju pozadinu (`--glass-strong`), čitljivo.
- Nema lažnih podataka u aplikaciji: grafikoni i trendovi samo iz API-ja; prazno stanje kad podataka nema.

## Review Focus

1. **Svetla tema na slabom monitoru / visokom kontrastu Windows-a:** tekst i obodi ostaju čitljivi (forced-colors režim ne ruši raspored). Test u Tasku 1.
2. **Pregledač bez `backdrop-filter` (stariji Firefox ESR):** kartice ostaju neprozirne i čitljive. Test u Tasku 1.
3. **Mnogo podataka u tabelama na telefonu:** sidebar se skuplja, tabele se horizontalno skroluju unutar kartice, plutajuća traka ne prekriva poslednji red. Test u Tasku 4.
4. **Kontrolna tabla bez ijednog proizvoda/pretplate (nov sistem):** grafikoni pokazuju prazno stanje sa porukom, ne prazan okvir ili NaN. Test u Tasku 3.
5. **Smena teme dok je otvoren TOTP dijalog:** dijalog ostaje otvoren, unos se ne gubi. Test u Tasku 2.

---

### Task 1: Tokeni, stakleni primitivi i tema

**Files:** `apps/admin-web/app/globals.css` (tokeni, `.glass`, mrlje, opruga, reduced-motion, rezerva), `tailwind.config.ts` (boje mapirane na CSS promenljive — `background`, `muted`, `primary` i ostale koje se već koriste, da prestanu da budu nedefinisane), `app/theme-script.tsx` (tri režima), `components/ThemeProvider.tsx` (`mode: 'system'|'light'|'dark'`, prati `matchMedia` promene), `components/glass/{GlassCard,GlassBackdrop,SpringPress}.tsx`, `components/ThemeModeSwitch.tsx` (klizni izbor Sistem/Svetla/Tamna); testovi.

**Interfaces — Produces:** `<GlassCard as? className? interactive?>` (staklo + obod + odsjaj koji prati pokazivač kad je `interactive`), `<GlassBackdrop/>` (fiksne mrlje), `useThemeMode(): { mode, resolved, setMode }`, `<ThemeModeSwitch/>`.

- [ ] **Step 1: Failing tests:** `setMode('system')` uklanja `data-theme`, `'light'`/`'dark'` ga postavljaju i pamte u `localStorage`; promena sistemske teme se primenjuje dok je režim `system`, a ignoriše dok je `dark`; `GlassCard` ima klasu `glass`; pod `prefers-reduced-motion` mrlje nemaju animaciju (proveriti izračunati stil ili klasu); `@supports not (backdrop-filter)` pravilo postoji (test nad CSS tekstom); Tailwind konfiguracija definiše `background`, `muted`, `primary`.
- [ ] **Step 2–4:** RED → GREEN; `pnpm --filter admin-web build`.
- [ ] **Step 5: Commit** „Add liquid glass tokens, primitives and a system-aware theme“.

### Task 2: Ljuska aplikacije — sidebar, gornja traka, plutajuća traka, dijalozi

**Files:** `components/DashboardSidebar.tsx`, `DashboardHeader.tsx`, `components/QuickActionsDock.tsx` (+ Klijent, + Pretplata, Pozivnica, + Instalacija — svaka vodi na postojeći tok i poštuje dozvole), `components/ModalShell.tsx` i svi dijalozi (staklo + zatamnjena pozadina), `app/(dashboard)/layout.tsx` (`GlassBackdrop`), `app/(auth)/login/page.tsx` (stakleni ekran prijave); testovi.

- [ ] **Step 1: Failing tests:** sidebar je `GlassCard` sa istim stavkama i filtriranjem po dozvolama; aktivna stavka označena; brze akcije skrivene bez odgovarajuće dozvole; smena teme dok je TOTP dijalog otvoren ne zatvara dijalog i ne briše unos (Review Focus 5); prijava radi kao ranije.
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Wrap the app shell and dialogs in liquid glass“.

### Task 3: Kontrolna tabla sa trendovima

**Files:** API `apps/admin-api/src/dashboard/` — `GET /admin/v1/dashboard/trends?days=7|30` (dozvola kao `GET /dashboard`) → `{ days, series: { clientsActive: number[], subscriptionsLive: number[], installationsActive: number[] }, byProduct: [{ productKey, name, live: number[] }] }` izračunato iz postojećih tabela (kumulativno po danu, UTC); web `app/(dashboard)/dashboard/page.tsx`, `components/dashboard/{KpiCard,Sparkline,AreaChart,StatusRing,InstallationsList,KeyCard}.tsx`, `hooks/useDashboardTrends.ts`; testovi.

**Interfaces — Produces:** `KpiCard({ label, value, trend?, spark?, tone? })` (odbrojavanje do vrednosti, gasi se pod reduced-motion), `AreaChart({ series: { label, values }[] })`, `StatusRing({ parts: { label, value, tone }[] })`.

- [ ] **Step 1: Failing tests:** API — trend za 7 dana ima 7 tačaka, vrednosti odgovaraju stvarnim redovima iz test baze, i traži dozvolu (403 bez nje); web — KPI prikazuje broj iz API-ja; „utihnule > 24 h“ i „zaglavljeni“ naglašeni (`data-tone="warning"`); prazan sistem → poruka „Još nema podataka“ umesto praznog grafikona (Review Focus 4); izbor perioda Danas/7/30 menja upit.
- [ ] **Step 2–4:** RED → GREEN (NAS kapija za API). **Step 5: Commit** „Rebuild the dashboard with live trends in liquid glass“.

### Task 4: Ostale stranice u staklu

**Files:** sve stranice pod `app/(dashboard)/` (klijenti, proizvodi, pretplate, instalacije, ključevi, operateri, red događaja, audit) — tabele, forme, kartice, značke, prazna stanja, paginacija prelaze na primitive iz Taska 1; `ModuleSwitches` dobija „tečni“ prekidač iz prototipa; testovi selektora po potrebi.

- [ ] **Step 1: Failing tests:** na širini 375 px sidebar skupljen, tabela se skroluje unutar kartice, plutajuća traka ne prekriva poslednji red (padding na dnu sadržaja) (Review Focus 3); `ModuleSwitches` zadržava sva pravila (jezgro zaključano, zavisnosti, remoteToggle).
- [ ] **Step 2–4:** RED → GREEN; svi postojeći admin-web testovi zeleni. **Step 5: Commit** „Bring every page into the liquid glass design“.

### Task 5: Komandna paleta (Ctrl K)

**Files:** `components/CommandPalette.tsx` (otvara se na Ctrl/Cmd K i klikom na polje pretrage u gornjoj traci; pretraga klijenata i instalacija preko postojećih list endpointa sa `q`/filterima koji postoje — bez novog API-ja ako postojeći filteri dovoljni, inače mali `q` parametar na `GET /admin/v1/clients`), prečice do stranica i brzih akcija; testovi.

- [ ] **Step 1: Failing tests:** Ctrl K otvara, Escape zatvara, strelice + Enter vode na izabrani rezultat; rezultati poštuju dozvole; nema zahteva dok se ne otkuca bar 2 znaka (debounce 250 ms).
- [ ] **Step 2–4:** RED → GREEN. **Step 5: Commit** „Add a Ctrl K command palette“.

### Task 6: Završna provera i staging

- [ ] Ceo admin-web suite, admin-api suite (NAS kapija `bash infra/staging/deploy.sh`), E2E tok operatera (`pnpm test:e2e`) zeleni; ručna provera u pregledaču (snimci ekrana obe teme, telefon 375 px) priložena u izveštaju; deploy na NAS staging.
- [ ] **Commit** „Verify the liquid glass redesign end to end“.
