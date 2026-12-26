# AGENTS.md

Centralni admin je platforma za licenciranje proizvoda: klijenti, proizvodi, planovi, pretplate, moduli, aktivacija instalacija, potpisane licence, naplata, nadzor instalacija, ažuriranja, operateri i audit. Ne sadrži znanje o konkretnom proizvodu: proizvod je podatak, a module i limite objavljuje svojim manifestom. Pregled i pokretanje su u [README.md](README.md).

Repo je javan. Ne commitujte tajne, ključeve, prave adrese e-pošte, lične podatke ni podatke o serverima.

## Mapa `apps/`

| Aplikacija | Šta je |
|---|---|
| `admin-api` | NestJS API: operaterski `/admin/v1`, `/v1` za instalacije i hostovane servise, SQL migracije |
| `admin-web` | Next.js 15 / React 19 konzola; BFF koji zove API, pokreće se kroz `server.js` |
| `admin-worker` | Outbox (izdavanje licenci) i periodični poslovi; koristi kod iz `admin-api` relativnim putanjama |
| `admin-mcp` | MCP server (Streamable HTTP) koji prosleđuje ključ operatera na API; alati i za POS i hotel |

Ostalo: `docs/`, `infra/` (backup, staging, produkcija), `vendor/platform/`.

## Preduslovi

- Node.js 20+ i pnpm 9.6.0
- PostgreSQL 16
- Env fajlovi: `.env.example` (kopija u `.env`) i `.env.test.example` (kopija u `.env.test`, samo ako podrazumevana test baza ne odgovara)

Aplikacije ne učitavaju `.env` same; promenljive izvezite u okruženje (primeri u README, odeljak `.env`). Obavezne su `DATABASE_URL` i `SIGNING_KEYS_DIR` (apsolutna putanja, van gita).

## Komande (iz korena)

```bash
pnpm install                                # CI: pnpm install --frozen-lockfile
pnpm --filter admin-api migrate             # gradi API i primenjuje migracije
pnpm --filter admin-api bootstrap-owner -- --email <adresa> --name "<ime>"   # samo na praznoj bazi

pnpm --filter admin-api build && pnpm --filter admin-api start        # nema dev/watch skripte
pnpm --filter admin-worker build && pnpm --filter admin-worker start
pnpm --filter admin-web dev                 # port iz PORT, podrazumevano 3100; API iz ADMIN_API_URL
pnpm --filter admin-web build && pnpm --filter admin-web start
pnpm --filter admin-mcp build && pnpm --filter admin-mcp start        # traži ADMIN_API_URL

pnpm typecheck                              # tsc --noEmit u svakom paketu
pnpm test                                   # svi paketi, jedan po jedan
pnpm --filter admin-api test                # jedan paket (Jest; admin-web koristi Vitest)

pnpm --filter admin-web exec playwright install chromium              # jednom
pnpm test:e2e                               # gradi API, worker i web, pa Playwright

pnpm test:backup                            # test backup skripti, bez Dockera i mreže
```

Korenske `build` i `dev` skripte ne postoje.

- Testovi sa bazom traže pravi PostgreSQL. Podrazumevano `admin_panel_test` na `localhost:5432` (`postgres`/`postgres`); ime baze mora da se završava na `_test`, a harness je sam pravi i prazni.
- E2E koristi bazu `admin_panel_e2e_test` i portove 3199 i 4199 (`E2E_DATABASE_URL`, `E2E_WEB_PORT`, `E2E_API_PORT`).
- `test:backup` je `sh` skripta. Kad je postavljena promenljiva `CI`, `shellcheck` je obavezan.
- CI ([.github/workflows/ci.yml](.github/workflows/ci.yml), [docs/ci.md](docs/ci.md)) radi na PR ka `master` i ručno: typecheck, `pnpm test`, poseban e2e job. `test:backup` se tamo ne pokreće.

## Konvencije

### Autentifikacija i dozvole

- `OperatorAuthGuard` se ne primenjuje globalno: stavlja se na kontroler ili rutu (`@UseGuards`). Svaka zaštićena ruta deklariše `@RequirePermission(...)` ili `@AnySession()`, inače je odbijena.
- Osetljive radnje dodatno nose `@RequireFreshTotp()` (zaglavlje `X-TOTP`, kod je jednokratan).
- API ključevi otvaraju samo rute navedene u `apps/admin-api/src/operators/api-key-scopes.ts`.
- Nova dozvola ide u migraciju i u `PERMISSION_KEYS` (`operators/permissions.ts`).
- `/v1` rute koriste `InstallationAuthGuard` ili `ServiceTokenGuard(uloga)` uz throttler guard.
- Provere koje će pasti ako nešto zaboravite: `test/route-permissions.e2e-spec.ts` i `test/isolation.e2e-spec.ts` (u `apps/admin-api`; svaka `/v1` ruta mora imati klasifikaciju izolacije).

### Baza

- Migracije su ručno pisan SQL u `apps/admin-api/src/db/migrations/`, primenjuju se po imenu, svaka u svojoj transakciji. Bez `BEGIN`/`COMMIT` i bez `CREATE INDEX CONCURRENTLY`.
- Ne koristite `drizzle-kit generate` ni `migrate`. Uz migraciju ažurirajte `db/schema.ts` i očekivane liste u `db/migrate.spec.ts`.
- Ne menjajte već primenjene migracije (beleže se po imenu i ne izvršavaju ponovo).

### Licence i `@platform/licensing`

- Format, potpis i verifikacija su u paketu `@platform/licensing`, vendorovanom kao tarball u `vendor/platform/`. Ne pišite sopstvenu implementaciju potpisa.
- Privatni ključevi žive samo u `SIGNING_KEYS_DIR`, nikad u gitu (`.keys*/` je ignorisan). Licence se izdaju kroz outbox: API upisuje događaj, worker ga obrađuje.
- Nova verzija paketa: postupak u [docs/ci.md](docs/ci.md) (override u korenskom `package.json`, `admin-api`, `admin-worker` i lockfile zajedno). Traži pristup privatnom registru.

### Jezik i stil

- Interfejs (`lang="sr-Latn"`), poruke grešaka API-ja i veći deo dokumentacije su na srpskom (latinica). Komentari u kodu su pretežno engleski.
- Commit poruke: kratka engleska rečenica u imperativu, bez prefiksa tipa ("Add ...", "Refuse ..."). Promene ulaze kroz PR.
- `.prettierrc` i `.gitattributes` (LF) važe za sve fajlove.

## Zamke

- Ne pokrećite dva test procesa nad istom bazom; `pnpm -r test` bez `--workspace-concurrency=1` to radi.
- Worker slika instalira samo zavisnosti iz `apps/admin-worker/package.json`. Ako kod iz `admin-api` koji worker uvozi povuče novi paket, dodajte ga i tamo ili razdvojite modul (`worker-imports.spec.ts`).
- `/v1` API instalacija je ugovor: [docs/openapi/v1.json](docs/openapi/v1.json) mora da prati kod (`test/openapi-contract.e2e-spec.ts`).
- `admin-mcp` ima contract testove i snapshot fajlove (`*-contract.snapshot.json`). Promena API ruta ili DTO-a može da zahteva i izmenu MCP alata.
- Prazna vrednost env promenljive kod API-ja i workera je greška, nije isto što i nepostavljena.
- Produkcioni start odbija razvojne vrednosti (`apps/admin-api/src/production-gate.ts`, `apps/admin-web/server.js`). Pravila za proxy i kolačiće su u README, "Napomene za produkciju".
- `THROTTLE_MULTIPLIER` je samo za testove, `ADMIN_WEB_INSECURE_COOKIES` samo za staging.
- Posle prve rotacije ključa pročitajte upozorenje o pinovanju u README pre nego što dirate klijentske gateway-e.

## Gde je detaljnije

- Dizajn: [docs/specs/](docs/specs/), planovi: [docs/plans/](docs/plans/)
- API: [docs/admin-api.md](docs/admin-api.md), [docs/installation-api.md](docs/installation-api.md), [docs/contracts/signed-license-check.md](docs/contracts/signed-license-check.md), [docs/license-state-matrix.md](docs/license-state-matrix.md)
- Naplata i knjižna odobrenja: [docs/billing.md](docs/billing.md), [docs/credit-notes.md](docs/credit-notes.md)
- Worker i upozorenja: [docs/worker.md](docs/worker.md), [docs/alerts.md](docs/alerts.md)
- Backup, deploy i operacije: [docs/backup-restore.md](docs/backup-restore.md), [docs/runbooks/](docs/runbooks/), [infra/production/README.md](infra/production/README.md)
