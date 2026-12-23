# Centralni admin

Centralna platforma za licenciranje svih proizvoda: klijenti, proizvodi, planovi,
pretplate, uključivanje i isključivanje modula, aktivacija instalacija, potpisane
licence, naplata, nadzor instalacija, daljinska ažuriranja, operateri i audit.

Prvi klijenti su Ugostiteljski POS i Hotelski sistem. Centralni admin ne sadrži znanje
ni o jednom konkretnom proizvodu: proizvod je podatak, a module i limite svaki
proizvod objavljuje kroz svoj manifest.

## Povezani repoi

| Repo | Uloga |
|---|---|
| [Platform-Kit-Claude](https://github.com/AldinAga/Platform-Kit-Claude) | `@platform/licensing` (format licence, potpis, verifikacija) i `@platform/money` |
| [Ugostiteljski-POS-Claude](https://github.com/AldinAga/Ugostiteljski-POS-Claude) | Prvi klijent Centralnog admina |
| [Hotelski-System-Claude](https://github.com/AldinAga/Hotelski-System-Claude) | Drugi klijent Centralnog admina |

Paket `@platform/licensing` je u repou kao tarball (`vendor/platform/`), bez privatnog registra.

## Dokumentacija

- Dizajn: [docs/specs/2026-10-10-licensing-platform-design.md](docs/specs/2026-10-10-licensing-platform-design.md)
  (faze u §15; faza 0 je završena u Platform Kit-u, sledeća je faza 1 — jezgro Centralnog admina).
- Operaterski API (`/admin/v1`): [docs/admin-api.md](docs/admin-api.md)
- API za instalacije i hostovane servise (`/v1`): [docs/installation-api.md](docs/installation-api.md)
- Naplata (fakture, poziv na broj, izvodi, isporuka, prelazak na pravi SEF; prvo pokretanje
  `BILLING_AUTO_INVOICE` na stagingu): [docs/billing.md](docs/billing.md)
- OpenAPI ugovor za `/v1` API instalacija: [docs/openapi/v1.json](docs/openapi/v1.json); drži ga test `apps/admin-api/test/openapi-contract.e2e-spec.ts`
- Worker (outbox i periodični poslovi): [docs/worker.md](docs/worker.md)
- CI (GitHub-hosted runneri, vendorovani `@platform/licensing`, kako čitati grešku): [docs/ci.md](docs/ci.md)
- Staging na NAS-u, deploy, rollback, backup i restore: [docs/staging-runbook.md](docs/staging-runbook.md)
- Plan produkcije (admin.ald1n.com: VPS, TLS, proxy, backup, rotacija ključeva, go-live; samo plan, ništa nije pokrenuto): [docs/production-deploy-plan.md](docs/production-deploy-plan.md)
- Go-live, redosled prvog dana kao tabela (engleski): [docs/go-live.md](docs/go-live.md)
- Prva licenca korak po korak, po ekranima (vlasnik): [docs/owner/prva-licenca-korak-po-korak.md](docs/owner/prva-licenca-korak-po-korak.md)

## Pokretanje

### Preduslovi

- Node.js 20 ili noviji
- pnpm 9.6.0 (`corepack enable` pa `corepack prepare pnpm@9.6.0 --activate`)
- PostgreSQL 16
### `@platform/licensing`

Paket je commitovan kao tarball u `vendor/platform/` i povezan kroz `pnpm.overrides` u
korenskom `package.json`, pa `pnpm install` ne traži registar ni token. Za novu verziju
(pakuje se sa NAS registra, samo lokalna mreža):

```bash
npm pack @platform/licensing@<verzija> --registry http://192.168.1.199:4873 --pack-destination vendor/platform
```

Zatim ažurirajte naziv fajla u `pnpm.overrides` i u `apps/admin-api/package.json` i
`apps/admin-worker/package.json`, pa pokrenite `pnpm install`.

### `.env`

Kopirajte `.env.example` u `.env` (fajl je u `.gitignore`) i popunite:

| Promenljiva | Obavezna | Podrazumevano | Šta radi |
|---|---|---|---|
| `DATABASE_URL` | da | — | Veza ka PostgreSQL bazi, npr. `postgres://korisnik:lozinka@localhost:5432/admin_panel`. |
| `SIGNING_KEYS_DIR` | da | — | **Apsolutna** putanja (npr. `D:/admin-panel/keys` ili `/var/lib/admin-panel/keys`) do direktorijuma sa privatnim ključevima za potpisivanje licenci i skupova ključeva. Relativna putanja se odbija pri pokretanju: API i worker se pokreću iz različitih direktorijuma i videli bi dva različita foldera. Pravi se sam sa pravima `0700` (fajlovi `0600`). |
| `ADMIN_API_PORT` | ne | `4100` | Port `admin-api` servisa (1–65535). |
| `WORKER_POLL_MS` | ne | `2000` | Na koliko milisekundi `admin-worker` proverava red za izdavanje licenci (50–3600000). |
| `LOG_LEVEL` | ne | `info` | Nivo logova API-ja i workera: `debug`, `info`, `warn` ili `error`. |

Aplikacija ne učitava `.env` sama, promenljive moraju biti u okruženju procesa. Najlakše je
da ih izvezete u terminalu pre svake komande ispod:

```bash
# Git Bash / Linux / macOS
set -a; . ./.env; set +a
```

```powershell
# PowerShell
Get-Content .env | Where-Object { $_ -match '^\s*[^#\s].*=' } | ForEach-Object {
  $k, $v = $_ -split '=', 2; Set-Item "env:$($k.Trim())" $v.Trim()
}
```

Prazna vrednost promenljive je greška (ne vraća se na podrazumevanu), a nepoznata
numerička vrednost obara pokretanje sa jasnom porukom.

### Instalacija i baza

```bash
pnpm install
pnpm --filter admin-api migrate
```

`migrate` gradi servis i primenjuje ručno pisane SQL migracije iz
`apps/admin-api/src/db/migrations/`. Čita samo `DATABASE_URL`, bezbedno se ponavlja i
primenjuje samo ono što još nije zabeleženo. Ne koristite `drizzle-kit generate` ni
`drizzle-kit migrate`.

### Prvi vlasnik

Na praznoj bazi napravite prvog operatera sa ulogom `owner`:

```bash
pnpm --filter admin-api bootstrap-owner -- --email vlasnik@primer.rs --name "Ime Prezime"
```

Program traži lozinku (ne prikazuje se; najmanje 12 karaktera) i ispiše `otpauth://` adresu.
Dodajte je u aplikaciju za autentifikaciju (QR kod ili ručni unos) — prikazuje se samo jednom.
Komanda odbija da radi ako u bazi već postoji bilo koji operater.

### Prva rotacija ključa

Dok se ključ za potpisivanje ne napravi, nema potpisanih licenci i `GET /v1/keys` odgovara
`503 no_key_set`. Prijavite se pa rotirajte (`SIGNING_KEYS_DIR` mora biti podešen):

```bash
curl -s -X POST http://localhost:4100/admin/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"vlasnik@primer.rs","password":"...","totp":"123456"}'
# odgovor sadrži "token"

curl -s -X POST http://localhost:4100/admin/v1/keys/rotate \
  -H "Authorization: Bearer <token>" \
  -H "X-TOTP: <novi šestocifreni kod>"
```

TOTP kod je jednokratan: za rotaciju sačekajte sledeći kod (30 s) umesto da ponovite onaj
iz prijave. Rotacija zahteva dozvolu `key.rotate` (uloga `owner`).

> **Upozorenje: posle prve rotacije ili opoziva ključa NE kopirajte potpisanu omotnicu iz
> `GET /v1/keys` u pin novog gateway-a** (`CENTRAL_ADMIN_ROOT_KEYSET` u POS-u,
> `HOTEL_ROOT_KEYSET` u hotelu). Njihova provera omotnice tada odbija skup (`unknown_key`): POS
> gateway javlja `no_trusted_keys`, a hotelski API se ne pokreće. Upišite goli oblik
> `{ "issued_at": ..., "keys": [...] }` (`payload.issued_at` i `payload.keys` iz odgovora, bez
> `format`, `key_id`, `signature`) i to iz **trenutnog** skupa. Tačni koraci su u
> [docs/production-deploy-plan.md](docs/production-deploy-plan.md), odeljak 8, „Pinning a gateway
> after a rotation“. Zaobilazni korak važi dok se ne instalira verzija gateway-a sa ispravkom
> (FIXED IN: verzija se još određuje).

### Staging na NAS-u: povezivanje POS-a kao deteta (jednom, ručno)

Staging (`http://192.168.1.199:3100`, API `:4100`) i POS staging (projekat `claude-pos`) su dva
odvojena compose projekta; vezu im daje tek operater, jer tokene izdaje samo ovaj sistem i
prikazuje ih jednom. Dok to ne uradite, POS radi bez veze i to iskreno piše u svom logu.

1. Prijavite se kao vlasnik (lozinka + TOTP). Ako `curl http://192.168.1.199:4100/v1/keys`
   odgovara `503 no_key_set`, prvo uradite „Prva rotacija ključa“ iznad (bez ključa nema
   potpisanih licenci, a POS gateway nema čime da ih proveri).
2. Proizvodi → **Novi proizvod**: ključ `pos`, naziv „Ugostiteljski POS“, istek `hard_lock`,
   vrste isporuke `hosted` i `on_prem`, trajanje licence i grace period ostaju podrazumevani.
3. Na stranici proizvoda, odeljak **Servisni tokeni** → **Novi token**, dva puta:
   uloga „Hostovani servis“ (`hosted_service`) i uloga „Izdavač proizvoda“ (`product_publisher`).
   Token se prikazuje samo jednom; sačuvajte ga odmah u sledećem koraku.
4. Upišite ih na NAS-u u `/volume1/ci/pos/staging.env` kao `CENTRAL_ADMIN_SERVICE_TOKEN`
   (hostovani servis) i `CENTRAL_ADMIN_PUBLISHER_TOKEN` (izdavač). Tačne komande su u
   POS repou, `infrastructure/nas/README.md`, odeljak „Prvo podešavanje“.
5. Ponovo pokrenite deploy POS-a. Posle starta on objavljuje manifest modula (u proizvodu `pos`
   se pojavljuju prekidači po modulu) i cloud-api počinje da čita feed pretplata.
6. Na stranici proizvoda → **Novi plan** (izaberite module), pa Klijenti → klijent → **Nova
   pretplata** (proizvod `pos`, taj plan). POS sam pravi restoran, a na stranici pretplate
   **Pozivnica za vlasnika** daje kod koji važi 72 sata; vlasnik ga unosi na `/aktivacija`
   (http://192.168.1.199:13001) i sam postavlja lozinku.

### Pokretanje servisa

```bash
pnpm --filter admin-api build
pnpm --filter admin-api start            # API, port iz ADMIN_API_PORT

pnpm --filter admin-worker build
pnpm --filter admin-worker start         # worker koji izdaje licence iz reda (outbox)
```

Oba procesa čitaju isti `.env`. Worker se bez problema zaustavlja signalom `SIGTERM`/`SIGINT`
(završi tekuću seriju). Događaj iz reda se nikad ne odbacuje: neuspeh se ponavlja sa pauzom
`min(2^pokušaji, 3600)` sekundi (najviše na sat) dok ne uspe, a worker pri pokretanju i na svaki sat
upisuje upozorenje sa brojem događaja koji su neuspešni 10 ili više puta (`outbox_event.last_error`). Zdravlje API-ja: `GET /health`.

### Testovi

Testovi koji diraju bazu rade protiv prave lokalne PostgreSQL baze `admin_panel_test`
(harness je sam pravi, primeni migracije i prazni tabele pre svakog testa; odbija svaku bazu
čije ime ne završava na `_test`). Podrazumevana veza je
`postgres://postgres:postgres@localhost:5432/admin_panel_test`; za drugu vezu kopirajte
`.env.test.example` u `.env.test`.

```bash
pnpm test        # svi paketi, jedan po jedan (pnpm -r --workspace-concurrency=1 test)
pnpm typecheck   # provera tipova (pnpm -r exec tsc --noEmit)
```

Ne pokrećte dva jest procesa istovremeno: dele jednu test bazu. Zato `pnpm test` koristi
`--workspace-concurrency=1`; običan `pnpm -r test` pokreće `admin-api` i `admin-worker` paralelno i
oni se međusobno obaraju.
`apps/admin-api/test/isolation.e2e-spec.ts` nabraja svaku `/v1` rutu i pada ako neka nema
klasifikaciju izolacije (instalacija A ne vidi B, token proizvoda X ne vidi proizvod Y).

### E2E

Playwright test (`apps/admin-web/e2e/operator-flow.spec.ts`) prolazi ceo tok operatera iz
specifikacije (§16) kroz pravi interfejs, pravi `admin-api` i pravi `admin-worker`: prijava sa
TOTP kodom → prva rotacija ključa → klijent → proizvod i servisni token → objava manifesta tim
tokenom → plan → pretplata sa dodatnim modulom → instalacija (aktivacioni kod se čita sa ekrana) →
aktivacija sa novim Ed25519 parom → isključenje dodatnog modula (pregled prava pokazuje
uklanjanje) → posle obrade reda detalj instalacije prikazuje novu reviziju licence bez tog modula.

Preduslovi:

- Lokalni PostgreSQL 16 na `localhost:5432` sa nalogom `postgres`/`postgres`. Test koristi svoju
  bazu `admin_panel_e2e_test` (pravi je sam, primenjuje migracije i prazni je pre svakog pokretanja;
  ime mora da se završava na `_test`). Drugu vezu zadajte sa `E2E_DATABASE_URL`.
- Chromium za Playwright, jednom: `pnpm --filter admin-web exec playwright install chromium`.
- Slobodni portovi `3199` (web) i `4199` (API); menjaju se sa `E2E_WEB_PORT` / `E2E_API_PORT`.

```bash
pnpm test:e2e    # gradi admin-api, admin-worker i admin-web, pa pokreće Playwright
```

Pre testa se pravi prvi vlasnik pravom komandom `bootstrap-owner` (lozinka preko stdin-a), a
`admin-api` (sa `THROTTLE_MULTIPLIER=50` i privremenim `SIGNING_KEYS_DIR`), `admin-worker`
(`WORKER_POLL_MS=200`) i `admin-web` (`node server.js`) se pokreću kao zasebni procesi i gase na
kraju, i kad test padne. Logovi procesa ostaju u privremenom direktorijumu čiju putanju test
ispisuje. `pnpm test` (Vitest) ovaj test ne pokreće. Test traje oko pola minuta, a do 30 sekundi
duže kad mora da sačeka novi TOTP korak: API odbija ponovljen korak (`totp_last_step`), pa se tri
uzastopne radnje sa kodom ne smeju osloniti na isti.

### Napomene za produkciju

- **Reverzni proxy (`TRUST_PROXY`).** Sva ograničenja po IP adresi (prijava operatera, aktivacija,
  `GET /v1/keys`, instalacije bez ispravnog `X-Installation-Id`) koriste `req.ip`. Iza reverznog
  proksija to je adresa proksija, pa se svi klijenti broje kao jedan. Podrazumevano je `TRUST_PROXY`
  isključen (prazno ili `off`), jer bi inače bilo koji klijent koji može da stigne do API-ja mimo
  proksija lažirao `X-Forwarded-For` i birao svoju korpu. Iza proksija postavite broj skokova
  (`TRUST_PROXY=1`, najviše 10) ili listu adresa/CIDR opsega proksija
  (`TRUST_PROXY=10.0.0.5,10.0.1.0/24`). Bilo šta drugo (`yes`, `0`, `11`, IPv6 adresa sa zonom poput `fe80::1%eth0`) zaustavlja pokretanje
  porukom koja imenuje promenljivu.
  Web sloj (BFF, faza 1b-web) prosleđuje `X-Forwarded-For` sa adresom operatera: postavite
  `TRUST_PROXY` na adresu tog BFF-a (ne na broj skokova, osim ako je to zaista jedini proksi), da
  ograničenje prijave i IP u auditu vide operatera, a ne BFF. **U produkciji je ovo obavezno:**
  bez toga API vidi samo adresu BFF-a, pa svi operateri dele jednu korpu ograničenja prijave
  (nekoliko pogrešnih pokušaja jednog operatera zaključava prijavu svima) i audit za svaku radnju
  beleži adresu BFF-a umesto adrese operatera.
- **Ograničenja `/v1` ruta** (po minutu, u memoriji procesa, 429 `rate_limited`): `GET /v1/license` i
  `POST /v1/heartbeat` zajedno 120 po `X-Installation-Id` (ili po IP-u kad zaglavlje nije ispravan
  uuid); `GET /v1/keys` 60 po IP-u; rute hosted servisa 600 po tokenu; objava manifesta 60 po
  tokenu (korpa je SHA-256 tokena, nikad sam token). Povrh toga, rute instalacija, hosted servisa i objave manifesta imaju ograničenje po IP adresi od 600 u minutu (štiti
  od izmišljanja novih korpi menjanjem `X-Installation-Id` ili tokena); i ono zavisi od `TRUST_PROXY`
  iza proksija. Brojači se ne dele između više instanci API-ja.
  Korpa po instalaciji se određuje iz `X-Installation-Id` koji pozivalac samo tvrdi, pre provere
  potpisa: ko zna tuđi id, može da potroši njegovih 120 zahteva u minutu. To je poznato i
  prihvaćeno, jer rok počeka (grace) licence upija takav prekid. Ograničenje po IP adresi i dalje
  važi za sve ostalo.
- **`THROTTLE_MULTIPLIER` (samo za E2E testove).** Ceo broj 1-1000 (podrazumevano 1) koji množi
  svako imenovano ograničenje (prijava po IP-u i e-pošti, aktivacija, instalacije, ključevi, hosted,
  objava manifesta i IP rezerve). Postoji samo zato da E2E testovi mogu da šalju mnogo zahteva sa
  jedne adrese; **nikad ga ne postavljajte u produkciji**. Nevažeća vrednost zaustavlja pokretanje
  porukom koja imenuje promenljivu.
- **`SILENT_AFTER_MINUTES`.** Ceo broj 5-10080 (podrazumevano 30): posle toliko minuta bez signala aktivna
  on-prem instalacija važi za utihnulu. Čitaju ga `admin-api` i `admin-worker` i **oba kontejnera moraju imati istu
  vrednost**, inače se baner na kontrolnoj tabli i događaji utihnuća razilaze. Nevažeća vrednost zaustavlja
  pokretanje obe aplikacije porukom koja imenuje promenljivu.
- **`ADMIN_WEB_INSECURE_COOKIES` (samo za staging).** U produkciji (`NODE_ENV=production`, što
  `node server.js` postavlja sam) `admin-web` šalje kolačiće sesije sa atributom `Secure`, pa ih
  pregledač vraća samo preko HTTPS-a. Staging na NAS-u (`http://192.168.1.199:3100`) radi preko
  običnog HTTP-a na lokalnoj mreži i tamo bi pregledač odbacio kolačić, pa niko ne bi ostao
  prijavljen. Zato samo staging compose postavlja `ADMIN_WEB_INSECURE_COOKIES=1` (važi samo tačna
  vrednost `1`), čime se `Secure` izostavlja. **Nikad ga ne postavljajte u produkciji** ni bilo gde
  gde je aplikacija dostupna preko HTTPS-a ili van poverljive mreže: bez `Secure` kolačić sesije
  putuje nešifrovan.
- **Staging na NAS-u (`infra/staging`).** `deploy.sh` gradi i `admin-web`; compose ga pokreće kao
  `admin-web-claude` (port `3100`, `ADMIN_API_URL=http://admin-api-claude:4100`). Mreža projekta
  ima fiksni opseg `172.30.99.0/24`, `admin-web-claude` fiksnu adresu `172.30.99.10`, a
  `admin-api-claude` ima `TRUST_PROXY` tačno na tu adresu. Adrese: API `http://192.168.1.199:4100`,
  web `http://192.168.1.199:3100`.
  Podmreža `172.30.99.0/24` je fiksna u `infra/staging/docker-compose.yml`; Docker dinamički deli
  samo `172.30.99.128/25`, pa `.10` uvek ostaje za `admin-web-claude`. Ako je ta podmreža na NAS-u
  već zauzeta (compose tada odbija `up` sa „Pool overlaps“), promenite istovremeno `subnet`,
  `ip_range`, `ipv4_address` i `TRUST_PROXY`: `TRUST_PROXY` koji ne odgovara adresi BFF-a vraća
  problem zajedničke korpe opisan gore.
  Posle uspešnog `up` skripta briše stare slike `admin-panel-claude:<sha>` i ostavlja tri
  najnovije (upravo pokrenutu i dve prethodne, za povratak); druge slike i tag `:staging` ne dira.
- **Zaglavljeni događaji (outbox).** Worker nikad ne odustaje od događaja. Vlasnik ih vidi sa
  `GET /admin/v1/outbox?stuck=true` (neobrađeni sa 10 ili više pokušaja) i može da odbaci događaj
  sa `POST /admin/v1/outbox/:seq/discard` (`{ "reason": "..." }`, traži svež TOTP); odbacivanje se
  upisuje u audit kao `outbox.discard`.
  Pažnja: ako odbacite događaj `subscription.changed`, instalacije te pretplate ne dobijaju ponovo
  izdatu licencu dok neka kasnija promena ne stavi u red novi događaj. Za oporavak napravite
  izmenu pretplate koja stvarno menja pretplatu (npr. modul, ograničenje ili status): čuvanje bez
  promene ne stavlja u red nikakav događaj.
- **Ključevi za potpisivanje.** `SIGNING_KEYS_DIR` čuva privatne ključeve; ko ih ima, može da
  izda bilo koju licencu. Ostavite prava `0700` na direktorijumu i `0600` na fajlovima,
  pokrenite servise pod posebnim nalogom, i redovno pravite rezervnu kopiju (šifrovanu, van
  servera). Izgubljen ključ znači da postojeće licence moraju da se ponovo izdaju posle nove
  rotacije.
- **Pooler baze.** Svaka konekcija se otvara sa `-c DateStyle=ISO` (kursori listi porede
  tekst vremena). Pooler koji odbija startne parametre (npr. pgbouncer) treba podesiti sa
  `ignore_startup_parameters = options`.
- **Nikad ne commitujte** `.keys*` direktorijume ni `.env` fajlove; oboje je u `.gitignore`
  (pored `.env.example` i `.env.test.example`, koji su jedini dozvoljeni).
- Migracije primenite pre pokretanja nove verzije servisa.
