# Produkcija: slika i compose (admin-api, admin-worker, admin-web)

Status: napisano, **nije građeno ni pokrenuto**. U vreme pisanja nije bilo Docker-a, pa je sve ispod provereno samo čitanjem
repoa. Šta nije potvrđeno, piše na kraju. Plan i odluke: [docs/production-deploy-plan.md](../../docs/production-deploy-plan.md),
tabela koraka prvog dana: [docs/go-live.md](../../docs/go-live.md).

## Šta je u folderu

| Fajl | Čemu služi |
| --- | --- |
| `Dockerfile` | Jedna slika `admin-panel:<sha>` za sve tri aplikacije. Tri faze: `build`, `deps` (samo produkcione zavisnosti), `runtime`. |
| `docker-compose.yml` | Projekat `admin-prod`: postgres, admin-api, admin-web, admin-worker, cloudflared. |
| `prod.env.example` | Imena za `prod.env` (`POSTGRES_PASSWORD`, `IMAGE_TAG`, `APP_ENV_FILE`, `TUNNEL_TOKEN`). |
| `app.env.example` | Imena za `app.env` (promenljive aplikacije). |

Slika radi kao korisnik `node` (uid 1000), bez root-a. Sadrži samo `dist` oba backend-a, `.next` i `server.js` za web i
produkcione `node_modules` (`pnpm install --prod`). Nema izvornog koda, testova, `.git`, `.npmrc` ni tajni.
`@platform/licensing` je u `vendor/platform/`, pa gradnja ne traži registar ni token.

Nijedan servis nema `ports:`. U kontejnere se ulazi samo kroz tunel koji `cloudflared` otvara ka Cloudflare-u. Mreža `data`
je `internal: true`: postgres, API i worker nemaju izlaz napolje, a `cloudflared` ne vidi postgres. Svi servisi imaju
`restart: unless-stopped`.

Healthcheck: API gleda `GET /health` (200 kad baza odgovara, inače 503), web gleda `GET /` (status ispod 500). Worker nema port;
njegovo zdravlje je `GET /health/worker` na API-ju (200 dok je poslednji otkucaj mlađi od 3 minuta). Healthcheck workera je u
compose-u isključen, jer bi slika inače nasledila API-jev.

## Gradnja

Uvek iz čistog stabla jednog commit-a, nikad iz radnog foldera (u njemu mogu biti neukomitovane izmene, `node_modules` i `.env`).

```
SHA=$(git rev-parse --short=12 <ref>)            # npr. origin/master, samo commit sa zelenim CI-jem
SRC=$(mktemp -d)
git archive --format=tar <ref> | tar -x -C "$SRC"
docker build -f "$SRC/infra/production/Dockerfile" -t admin-panel:$SHA "$SRC"
```

Gradnja ne prima tajne i `--build-arg`. Koren `.dockerignore` izbacuje `.git`, `.npmrc`, `.env*`, `node_modules`, `dist` i `.next`.
Gradi se običnim `docker build` (nema `buildx`, nema `RUN --mount`), pošto NAS nema buildx.

Gde se gradi je otvorena odluka (plan, sekcija 5). Dve mogućnosti:

1. Na NAS-u: izvući `git archive` tamo (kao `infra/staging/deploy.sh`, ali bez njega) i pokrenuti `docker build`.
   Pri gradnji se pnpm i paketi skidaju sa npm registra, pa NAS mora imati izlaz ka njemu.
2. Na računaru, pa preneti: `docker save admin-panel:$SHA | ssh -p <port> <korisnik>@<nas> docker load`.

Provera posle gradnje, pre prvog pokretanja:

```
docker run --rm --entrypoint id admin-panel:$SHA                  # uid=1000(node)
docker run --rm --entrypoint ls admin-panel:$SHA -ld /var/lib/admin-panel/keys   # vlasnik node, drwx------
docker image inspect admin-panel:$SHA --format '{{.Config.User}} {{.Config.Healthcheck.Test}}'
```

## Pokretanje

Na serveru (`/volume1/docker/admin-prod`, putanja je pretpostavka za Synology):

```
C="docker compose --env-file /volume1/docker/admin-prod/prod.env -f <repo>/infra/production/docker-compose.yml"
$C config -q                          # sintaksa i obavezne promenljive; ne ispisuje tajne
$C up -d --remove-orphans
$C ps
```

Bez `--wait`: compose v2.20.1 na NAS-u vraća exit 1 za `admin-worker` ("has no healthcheck configured") iako je u compose-u
`healthcheck: {disable: true}`. `up -d` ipak čeka zdrav API pre starta workera (`depends_on`), pa neuspela migracija ovde
izlazi kao greška zavisnosti. Zdravlje se zato proverava posebno:

```
$C ps                                                                     # svi "Up", admin-api i admin-web (healthy)
docker inspect --format '{{.Name}} {{.State.Health.Status}}' admin-prod-admin-api-1 admin-prod-admin-web-1 admin-prod-postgres-1   # healthy (imena kontejnera: proveri sa $C ps)
docker exec admin-prod-admin-api-1 node -e "fetch('http://127.0.0.1:4100/health/worker').then(async r=>console.log(r.status,await r.text()))"
```

`/health/worker` vraća 200 `{"status":"ok",...}` tek kad je worker poslao otkucaj (jednom u minuti); odmah posle starta je 503
`stale`, što je normalno. Proveriti ga posle oko 3 minuta (`WORKER_STALE_AFTER_S` je 180 s); i dalje 503 posle toga znači da worker
ne radi: `docker logs --since 5m admin-prod-admin-worker-1`. Provera: nepotvrđeno do prvog pokretanja na NAS-u posle ove izmene.

Ne koristiti `--no-deps` na workeru: čeka zdrav API samo kroz `depends_on` (staging-runbook, 2026-12-17). Nikad `down -v`.

## Migracije

API pri startu pokreće `node dist/db/migrate-cli.js`, pa tek onda server. Migracija ide pod advisory lock-om, već primenjeni
fajlovi se preskaču, a neuspela migracija drži API nezdravim, pa `up -d` javlja da zavisnost nije pokrenuta i worker ne startuje. Nema down migracija.

Pošto se migracija izvršava sama pri `up`, kontrola je ovde, pre `up`:

1. Pročitati šta se menja: `git diff --stat <staro>..<novo> -- apps/admin-api/src/db/migrations`. Svaka mora biti dodatna
   (additive), inače povratak slike nije bezbedan.
2. Ako ima novih fajlova, prvo backup baze i ključeva ([docs/backup-restore.md](../../docs/backup-restore.md)) i potvrda da oba
   fajla postoje na Drive-u. Tek onda promena `IMAGE_TAG` i `up`.
3. Bez novih fajlova backup pre izdanja nije obavezan, ali je preporučen.

Pokretanje migracije ručno, pre promene slike, nije predviđeno: kontejner koji izađe pravi "stopped unexpectedly" poruku na
Synology-ju, zbog čega staging migrira unutar API kontejnera.

## Povratak na prethodnu sliku (rollback)

Svaka slika nosi tag `admin-panel:<sha>`. Pre prelaska na novu zabeležiti staru vrednost `IMAGE_TAG` i zaštititi je od čišćenja:

```
OLD=$(grep '^IMAGE_TAG=' /volume1/docker/admin-prod/prod.env | cut -d= -f2)
docker tag admin-panel:$OLD admin-panel:rollback-$(date +%Y%m%d)
```

Povratak:

1. Samo dodatne migracije ili nijedna: vratiti `IMAGE_TAG=$OLD` u `prod.env`, pa isti `up -d`. Stari kod radi nad novijom šemom.
2. Migracija nije bila dodatna ili su podaci oštećeni: zaustaviti web, worker i API, vratiti dump pre izdanja
   ([docs/backup-restore.md](../../docs/backup-restore.md)), staru vrednost `IMAGE_TAG`, pa pokrenuti. Sve upisano posle backupa
   se gubi (revizije licenci, fakture, uplate). Reći to vlasniku pre toga.

Čuvati tri najnovije slike; starije brisati po imenu (`docker rmi admin-panel:<tag>`), nikad `docker image prune -a`.

## Okruženje

Sve ide iz fajlova na serveru (mod 600), nikad iz repoa, slike ni build argumenta. U repou su samo `*.env.example` bez vrednosti.

`prod.env` (čita ga samo `docker compose`, za interpolaciju): `POSTGRES_PASSWORD`, `IMAGE_TAG`, `APP_ENV_FILE`, `TUNNEL_TOKEN`,
opciono `DEMO_API_URL` i `DEMO_ADMIN_TOKEN`. Compose odbija pokretanje bez prve četiri.
`APP_ENV_FILE` je apsolutna putanja do `app.env`; relativna bi se računala od foldera compose fajla, ne od foldera odakle se pokreće.

Obavezno za admin-api i worker, potvrđeno u `apps/admin-api/src/config.ts` (`loadConfig`), a oba procesa ga pozivaju pri startu:

| Promenljiva | Odakle | Napomena |
| --- | --- | --- |
| `DATABASE_URL` | compose (iz `POSTGRES_PASSWORD`) | bez nje proces ne startuje |
| `SIGNING_KEYS_DIR` | compose, `/var/lib/admin-panel/keys` | mora biti apsolutna putanja, ista u API-ju i workeru |

Sve ostalo ima podrazumevanu vrednost. Postavljena a prazna vrednost je greška, ne "nije postavljeno" (cela `app.env.example`
je napisana tako). Za produkciju važi:

| Promenljiva | Vrednost | Provera |
| --- | --- | --- |
| `TRUST_PROXY` | `172.30.98.10,172.30.98.11` (iz compose-a) | `config.ts`: uz `TRUST_CF_CONNECTING_IP=true` mora biti lista tačnih adresa |
| `TRUST_CF_CONNECTING_IP` | `true` (iz compose-a) | `config.ts` prihvata samo `true` ili `false` |
| `ADMIN_API_PORT` | `4100` (iz compose-a) | opseg 1-65535 |
| `BILLING_AUTO_INVOICE` | `false` | `config.ts`: samo `true` ili `false` |
| `BILLING_SEF_MODE` | `off` | `config.ts`: `off` ili `on` |
| `SEF_PROVIDER`, `INVOICE_PDF_PROVIDER`, `MAIL_PROVIDER` | `noop` | `config.ts`: druga vrednost zaustavlja start |
| `BILLING_SELLER_NAME`, `_PIB`, `_MB`, `_ADDRESS`, `_ACCOUNT` | svih pet ili nijedna | `config.ts`: pola kompleta zaustavlja start |
| `BILLING_SELLER_VAT_STATUS`, `BILLING_VAT_NOTE` | od vlasnika i računovođe | `non_payer` ili stopa 0 traži `BILLING_VAT_NOTE` |
| `THROTTLE_MULTIPLIER`, `ADMIN_WEB_INSECURE_COOKIES` | **nikad** | samo za E2E i staging |

Web čita `ADMIN_API_URL`, `PORT`, `TRUSTED_PROXY_ADDRESSES` (compose), `DEMO_API_URL` i `DEMO_ADMIN_TOKEN` (`prod.env`).

## Šta radi vlasnik, a šta chat 13

Vlasnik (tajne i nalozi):

1. Pravi `/volume1/docker/admin-prod`, `prod.env` i `app.env` (mod 600) iz `*.env.example`, sa vrednostima generisanim na serveru.
   `POSTGRES_PASSWORD` je hex (`head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'`); znakovi `@ / :` kvare `DATABASE_URL`.
2. Pravi tunel u Cloudflare Zero Trust-u, stavlja `TUNNEL_TOKEN` u `prod.env` i podešava pravila: `/v1/*` ka `http://admin-api:4100`,
   ostalo ka `http://admin-web:3100`. Cloudflare Access ne postoji (odluka vlasnika 2026-12-23). Token nikad u chat ni repo.
3. Odlučuje i drži: NAS pristup, računovođine odgovore za fakturisanje, rotaciju ključa (jednom godišnje).
4. Uključuje NTP u DSM-u i proverava da je podmreža `172.30.98.0/24` slobodna (`docker network ls`, pa `inspect`).

Chat 13 (rad sa servera, bez tajni u chatu):

1. Gradi sliku iz `git archive` stabla i javlja `<sha>` i rezultat provera iz odeljka "Gradnja".
2. Pre svakog izdanja čita migracije između dva sha-a i traži backup kad ih ima.
3. Piše `IMAGE_TAG` u `prod.env`, pokreće `up -d`, proverava `/v1/keys`, `GET /health/worker` i logove workera.
4. Beleži izdanje u `releases.log`, drži rollback tagove i briše stare slike po imenu.

Ko god radi na serveru: ne dirati `.github/workflows`, kod licenci, ni postojeće NAS projekte (`claude-staging`, `claude-ci`).

## Provera: nepotvrđeno

- Da se slika gradi: `pnpm install --frozen-lockfile --prod` sa vendor tarball-om i `pnpm@9.6.0` preko corepack-a nije pokrenut.
- Da su `node_modules` simbolički linkovi iz faze `deps` ispravni posle `COPY --from` (pnpm koristi relativne linkove i putanja `/app`
  je ista u obe faze, ali nije probano). Ako ne rade, zamena je `pnpm --filter <app> deploy --prod` po aplikaciji.
- Da API i worker ne traže paket koji je samo u devDependencies; i da `next start` (preko `server.js`) ne traži ništa van `.next`,
  `next.config.js` i produkcionih paketa.
- Da `corepack prepare pnpm@9.6.0` radi na NAS-u (izlaz ka npm registru) i da stari `docker build` na NAS-u prihvata `COPY --from`
  sa imenovanim fazama (očekivano da, nije probano).
- Da novi `keys` volume nasleđuje vlasnika `node` sa putanje u slici (Docker to radi za imenovane volume-e; nije probano na Synology-ju).
- Uid 1000 za korisnika `node` u `node:20-bookworm-slim` (poznato iz zvanične slike, nije proveravano ovde).
- Da compose v2.20 na NAS-u prihvata `${APP_ENV_FILE:?...}` u `env_file` i `healthcheck: { disable: true }`.
- Digest bazne slike `node:20-bookworm-slim` nije pinovan; slika `cloudflared` jeste (plan, sekcija 5), ali je treba ponovo proveriti pri deployu.
- Mesto gradnje (NAS ili računar) je otvorena odluka vlasnika.
- Naziv kontejnera u `infra/backup/backup.env` za produkciju (compose projekat `admin-prod` daje druga imena nego staging).
