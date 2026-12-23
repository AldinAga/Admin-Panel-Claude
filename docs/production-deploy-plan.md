# Plan produkcije: NAS + Cloudflare Tunnel (admin.ald1n.com)

Aktuelna lista je [docs/go-live-checklist.md](go-live-checklist.md).

Status: samo plan. Ništa ovde nije pokrenuto. Nije dirnut DNS, NAS, Cloudflare nalog ni deploy.
Datum: 2026-12-20. Zamenjuje plan od 2026-12-18 (VPS + Caddy + ACME DNS-01).

Osnova: `infra/staging/` (samo čitanje), [staging-runbook.md](staging-runbook.md), [ci.md](ci.md), [billing.md](billing.md),
[worker.md](worker.md), [installation-api.md](installation-api.md), `apps/admin-api/src/config.ts` i modul `keys`.
Šta repo ne potvrđuje, označeno je sa **Pretpostavka**. Komande označene sa "proveriti" nisu pokretane nigde.

Redosled prvog dana kao tabela (korak, ko, komanda, očekivano, provera, povratak): [go-live.md](go-live.md) (engleski).

Ko radi šta: **VLASNIK** drži Cloudflare nalog, Google nalog, Telegram bota, prijavu na NAS i svaku tajnu.
**CLAUDE** menja repo i proverava rezultate. Korak sa oba imena traži oba.

## Odluke vlasnika (zaključane)

| Tema | Odluka |
| --- | --- |
| Hosting | NAS, poseban compose projekat `admin-prod` |
| DNS | zona `ald1n.com` u Cloudflare-u |
| Pristup sa interneta | Cloudflare Tunnel, bez otvorenih portova na ruteru |
| Cloudflare Access ispred admina | NE (2026-12-23: "Ne, samo prijava sa TOTP kodom"). Prijava operatera: lozinka i TOTP, uz ograničenja u aplikaciji |
| Gde radi produkcijski POS cloud-api (bivša otvorena odluka 8) | Isti NAS, drugi tunel (2026-12-23). POS cloud-api je na ovom NAS-u iza svog tunela, a admin ima svoj tunel `admin-prod` |
| TLS | na Cloudflare ivici; unutar Docker mreže je običan HTTP |
| Upozorenja | Telegram |
| Backup | Google Drive |
| Rotacija ključa | jednom godišnje, samo vlasnik |
| Nove verzije | bilo kad, uz najavu u Telegramu |

## 0. Kako to izgleda

```mermaid
flowchart LR
  U[Posetilac ili instalacija] -->|HTTPS 443| CF[Cloudflare ivica<br/>TLS, DNS, HSTS]
  CF -->|tunel, odlazna veza sa NAS-a| CD[cloudflared<br/>172.30.98.10]
  CD -->|"/v1/*"| API[admin-api :4100]
  CD -->|ostalo| WEB[admin-web :3100]
  WEB -->|"/admin/v1/*, interna mreža"| API
  API --> PG[(postgres)]
  W[admin-worker] --> PG
```

```
 internet --443--> Cloudflare --tunel (odlazno 7844)--> cloudflared --> admin-api  (/v1/*)
                                                                    \-> admin-web  (sve ostalo) --> admin-api (/admin/v1/*)
 Ruter: nijedan otvoren port. NAS: nijedan objavljen port u admin-prod projektu.
```

Pet kontejnera u projektu `admin-prod`:

| Deo | Port (interni) | Stanje |
| --- | --- | --- |
| `cloudflared` | nema | token tunela (u `prod.env`) |
| `postgres` | 5432 | baza `admin_panel` |
| `admin-api` | 4100 | `keys` volume, deli ga sa workerom |
| `admin-web` | 3100 | nema |
| `admin-worker` | nema | `keys` volume |

Šta se čuva: baza i direktorijum sa ključevima. Backup jednog bez drugog nije backup.

Javno je dostupno samo `/v1/*` i operaterski web. `/admin/v1/*` poziva samo `admin-web` preko interne mreže.
Pravilo tunela šalje na API samo putanje koje počinju sa `/v1/`, pa `/admin/v1/*` i `/health` iz spoljnog sveta završe na
Next-u (404). Primer fajlova: [infra/production/docker-compose.yml](../infra/production/docker-compose.yml).

## 1. NAS kao domaćin

Prednosti: nema mesečnog računa, bez promene rutera, bez javne adrese (radi i uz CGNAT ili dinamičku adresu).
Slabosti, koje plan prihvata:

- Jedno napajanje i jedan volume. Backup na Drive štiti podatke, ne dostupnost.
- Licenca preživi kratak ispad (zakup plus grace, podrazumevano 30 + 7 dana), pa sat-dva ispada ne zaustavlja restoran.
  Duži ispad zaustavlja.
- Staging živi na istom NAS-u (`claude-staging`, podmreža `172.30.99.0/24`). Produkcija je zaseban projekat sa svojim
  volume-ima, mrežom i bez zajedničkih portova. **Proveriti** da je `172.30.98.0/24` slobodna (`docker network ls`).
- NAS Docker nema buildx i ima compose v2.20 (zaglavlje `infra/staging/Dockerfile`). Compose primer je pisan za to.
- Container Manager šalje mejl "stopped unexpectedly" pri svakom zaustavljanju, uključujući deploy. Očekuj ga.
- Pi-hole (`192.168.1.199`) može da blokira domene koje tunel i Telegram traže. Ako se tunel ne podigne, uporedi
  `Resolve-DnsName <host> -Server 192.168.1.199` sa `-Server 1.1.1.1`, pa vlasniku javi tačne domene za whitelist.
  **Pretpostavka:** treba `*.argotunnel.com` i `api.telegram.org`; nije proveravano.
- Tunel traži samo odlaznu vezu ka Cloudflare-u (**Pretpostavka:** port 7844, TCP i UDP; proveriti na ruteru da nije blokiran).

Koraci:

1. VLASNIK: na NAS-u napravi folder `/volume1/docker/admin-prod` (putanja je pretpostavka za Synology), vlasnik root, mod 750.
2. VLASNIK: uključi NTP u DSM-u. API prima potpisan zahtev samo u roku od 5 minuta od svog sata (worker.md, `prune-nonces`).
3. CLAUDE: kad dođe red na probu, proveri `docker compose version` i da korisnik `1000:1000` može da piše u `keys` volume.

## 2. Cloudflare: domen, tunel, TLS

Bez Caddy-ja, bez ACME-a, bez DNS tokena na serveru i bez CAA koraka. Sertifikat za `admin.ald1n.com` drži Cloudflare
(Universal SSL). Šta je izbačeno u odnosu na stari plan: `Dockerfile.caddy`, `Caddyfile`, `CF_API_TOKEN`, `ACME_EMAIL`, objavljeni
portovi 80 i 443, `ufw` pravila za 80 i 443.

Koraci za VLASNIKA u Cloudflare nalogu:

1. Proveri da je `ald1n.com` aktivna zona u nalogu (Websites). DNS zapis za `admin` pravi sam tunel (korak 4).
2. Otvori Zero Trust (`one.dash.cloudflare.com`), meni Networks, pa Tunnels (naziv menija se menja; nije proveren).
   Create a tunnel, tip Cloudflared, ime `admin-prod`.
3. Na ekranu sa instalacijom izaberi Docker i kopiraj samo token (dugačak niz posle `--token`). Ne lepi ga u chat ni u repo.
   Na NAS-u:
   ```
   install -m 600 /dev/null /volume1/docker/admin-prod/prod.env
   # upiši TUNNEL_TOKEN=<token>, POSTGRES_PASSWORD i IMAGE_TAG (imena su u infra/production/prod.env.example)
   ```
   Token se po potrebi opet vidi u Tunnels, na tvom tunelu; ako procuri, tamo ga i obnoviš (Refresh token), pa ažuriraš `prod.env`.
4. Karticu Public Hostname (ili Published application routes) popuni redom, **prvo specifično pravilo**:

   | Redosled | Subdomain.Domen | Putanja | Servis |
   | --- | --- | --- | --- |
   | 1 | `admin.ald1n.com` | `^/v1/` | `HTTP` `admin-api:4100` |
   | 2 | `admin.ald1n.com` | prazno (sve ostalo) | `HTTP` `admin-web:3100` |

   Cloudflare sam dodaje CNAME `admin` ka tunelu. **Pretpostavka:** polje za putanju prima regularni izraz; sintaksa nije
   proverena. U probi: `curl -s https://admin.ald1n.com/v1/keys` mora da vrati odgovor API-ja (200 ili 503 `no_key_set`),
   a `curl -si https://admin.ald1n.com/admin/v1/dashboard` mora da vrati 404 sa Next-a, ne 401 sa API-ja.
5. SSL/TLS: režim Full ili Strict nije bitan za tunel (veza do NAS-a je već šifrovana tunelom). Uključi Always Use HTTPS.
6. HSTS (SSL/TLS, Edge Certificates): počni sa `max-age` 3600, posle nedelju dana bez problema podigni na 31536000.
   Bez `includeSubDomains` i bez `preload`: pod `ald1n.com` žive drugi sajtovi.
7. Preporučeno: pravilo za ograničenje brzine (Security, WAF) za `/api/auth/login`, 20 u minuti po adresi. Aplikacija ima
   svoje ograničenje; ovo je gruba grana ispred. Ograničenja besplatnog plana nisu proverena.
8. **Cloudflare Access: ne postoji (odluka vlasnika, 2026-12-23: "Ne, samo prijava sa TOTP kodom").** Ranija verzija ovog koraka tražila je
   Access pre prvog operatera; to više ne važi. Nema Access aplikacije ni Bypass pravila. Putanje `/v1/*` stižu do API-ja po pravilu tunela
   `^/v1/`, a operaterski web (stranica prijave i BFF `/api/*`) dostupan je sa interneta preko iste adrese; `/admin/v1/*` tunel ne šalje na API
   (Next vraća 404), do njih stiže samo `admin-web` preko interne mreže. Prijavu štite lozinka (scrypt), TOTP sa zaštitom od ponavljanja koda,
   najviše 5 pokušaja u minuti po adresi i 10 u 15 minuta po mejlu, sesija od 12 sati mirovanja i 24 sata ukupno, kolačić `HttpOnly`, `SameSite=Strict`,
   `Secure`, i sveži TOTP kod za rotaciju ključa, servisne tokene, operatere, fakture i uplate. Praznine i spisak sa mestima u kodu su u
   [go-live-checklist.md](go-live-checklist.md), odeljak 2. Provera: `curl -si https://admin.ald1n.com/` vraća stranicu admin-weba, nikad prijavu Cloudflare Access-a.

Zaštita koju je Caddy davao, a sada je drugde: zaglavlja bezbednosti dolaze iz `apps/admin-web/next.config.js`; HSTS iz
Cloudflare-a; limit tela od 2 MiB radi sam API (`JSON_BODY_LIMIT`, 413 na prekoračenje); ograničenja brzine rade u aplikaciji.

Obnova sertifikata nije naš posao. Praćenje isteka je u sekciji 9 samo kao rezerva.

## 3. Staging i produkcija ostaju odvojeni

| Stavka | Staging (NAS) | Produkcija (NAS) |
| --- | --- | --- |
| Projekat | `claude-staging` | `admin-prod` |
| Baza | `postgres-claude` | sopstveni `postgres` i volume |
| Ključevi | sopstveni `keys` volume | sopstveni `keys` volume, prva rotacija pravi par |
| Tajne | `staging.env` | `prod.env` i `app.env`, druge nasumične vrednosti |
| Adresa | `http://192.168.1.199:4100` / `:3100` | `https://admin.ald1n.com` |
| Kolačići | `ADMIN_WEB_INSECURE_COOKIES=1` | nije postavljeno, kolačić je `Secure` |

Licenca nema polje "issuer" u ovom repou. Razdvajanje je ključ:

1. Nikad ne kopiraj direktorijum sa ključevima, dump baze ni vrednosti iz `.env` između stagingа i produkcije.
2. Produkcijski buildovi POS-a i hotela nose **produkcijski** koren skupa ključeva i produkcijsku adresu. Staging licenca
   nosi ključ koji produkcija ne navodi, pa pada sa `unknown_key`.
3. Staging dump se nikad ne vraća u produkciju.
4. **Pretpostavka:** kako POS i hotel ugrađuju koren i adresu je u njihovim repoima i nije proveravano. CLAUDE to proverava
   pre puštanja (stavka 9, sekcija 12).
5. Doslovni `issuer` u licenci bi bio izmena u `@platform/licensing` (Platform-Kit), ne ovde. Razdvajanje ključeva je dovoljno.

## 4. Prava adresa klijenta iza tunela

Dva skoka, oba su podešena u `infra/production/docker-compose.yml`.

**admin-api** (zahtevi na `/v1/*` stižu direktno iz cloudflared-a):

- Cloudflare dodaje `CF-Connecting-IP` sa pravom adresom posetioca. Tu adresu čita novi `cfConnectingIp` u
  `apps/admin-api/src/common/client-ip.ts`, kad je `TRUST_CF_CONNECTING_IP=true`.
- Zaglavlju se veruje samo kad je direktni sagovornik (socket) pouzdan prema `TRUST_PROXY`. Svako drugi može da pošalje
  `CF-Connecting-IP`, pa se od njega ignoriše. Ispravna adresa se upisuje u `X-Forwarded-For`, a `req.ip` (ograničenja
  brzine, audit `ip`) ostaje jedini izvor.
- `TRUST_PROXY=172.30.98.10,172.30.98.11` (cloudflared, pa `admin-web`). Sa `TRUST_CF_CONNECTING_IP=true` `TRUST_PROXY` mora biti
  lista **tačnih adresa**: broj skokova (`1`) ili mreža šira od `/32` (`10.0.0.0/8`) zaustavlja pokretanje, jer bi svaki kontejner
  na toj mreži mogao da pošalje `CF-Connecting-IP` i izabere sebi adresu (zaobiđe ograničenje i zaključavanje prijave).
- Ograničenja po adresi broje IPv6 po mreži `/64`, ne po punoj adresi (`ipBucket`), jer jedan korisnik drži celu `/64` i
  inače bi mogao da menja adresu bez ograničenja. Audit čuva punu adresu.
- Testovi: `apps/admin-api/src/common/client-ip.spec.ts` i `apps/admin-api/test/client-address.e2e-spec.ts` (ograničenje prijave i `GET /v1/keys` po adresi iz zaglavlja, `/64`, audit `ip`; padaju ako neko zameni `req.ip` adresom socket-a). Sadrži negativnu kontrolu: `CF-Connecting-IP` i `X-Forwarded-For`
  poslati pravo na API sa nepouzdane adrese se ignorišu, a ista zaglavlja od pouzdanog sagovornika važe.

**admin-web** (operaterski put: pregledač, Cloudflare, cloudflared, `admin-web`, pa `admin-api`):

- `apps/admin-web/server.js` briše zaglavlja koja šalje pregledač, a `X-Forwarded-For` uzima samo kad je sagovornik
  cloudflared (`TRUSTED_PROXY_ADDRESSES=172.30.98.10`). Uzima krajnji desni unos koji nije pouzdan.
- **Pretpostavka:** Cloudflare dopisuje adresu posetioca na kraj `X-Forwarded-For`. Ako to ne radi, `server.js` bi video
  adresu cloudflared-a. Proverava se stavkom 12 u sekciji 12. Ako ne uspe, `server.js` treba da čita `CF-Connecting-IP`
  istim pravilom pouzdanosti (izmena van ovog PR-a).
- `admin-web` šalje API-ju jednu adresu u `X-Forwarded-For`, a API mu veruje jer je u `TRUST_PROXY`.

Pošto nijedan port nije objavljen, na API ne može da stigne nijedan zahtev mimo cloudflared-a i `admin-web`. Test iznad
štiti od greške u podešavanju (na primer, ako neko kasnije objavi port).

Ograničenja koja aplikacija već primenjuje (README, "Napomene za produkciju"): `/v1` licenca i heartbeat 120 u minuti po
instalaciji, `GET /v1/keys` 60 po adresi, hostovane rute 600 po tokenu, objava manifesta 60 po tokenu, 600 po adresi kao
rezerva, prijava operatera po adresi i po mejlu. Brojači su u memoriji i nestaju pri restartu. Nikad dve replike `admin-api`.
`THROTTLE_MULTIPLIER` ostaje nepostavljen. Ograničenja po adresi traže ispravnu adresu; zato je ova sekcija obavezna.

## 5. Produkcioni compose i slika

Primer: [infra/production/docker-compose.yml](../infra/production/docker-compose.yml), uz
[prod.env.example](../infra/production/prod.env.example) i [app.env.example](../infra/production/app.env.example).
Razlike u odnosu na staging, namerno: nema objavljenih portova; cloudflared umesto proksija; nije root; `NODE_ENV` postavljen;
fiksne adrese za cloudflared, `admin-web` i `admin-api`; bez `ADMIN_WEB_INSECURE_COOKIES`; tri mreže (`edge`, `data` sa `internal: true`, pa
cloudflared ne može do `postgres:5432`, i `egress` samo za `admin-worker`, da upozorenja i heartbeat ping izađu napolje bez puta do baze); `cap_drop: [ALL]` i `no-new-privileges` (osim `cap_drop` na Postgresu); healthcheck za `admin-web`;
ograničenje logova (10 MB, 5 fajlova). `POSTGRES_PASSWORD` mora biti hex, jer znakovi `@ / :` kvare `DATABASE_URL`.

- `admin-api` je jedini koji migrira (pri startu, pod advisory lock-om).
- `admin-worker` čeka zdrav API; nikad ga ne pravi ponovo sa `--no-deps` (staging-runbook, 2026-12-17).
- Slika `cloudflared` je pinovana na verziju i digest pročitane 2026-12-20 (`2026.12.2`). **Proveriti pri deployu** da su aktuelni i da healthcheck radi.

Slika: stagingov `Dockerfile` kopira stablo koje je napravio CI runner na NAS-u, pa se ne može preuzeti. Višestepeni
`Dockerfile` je napisan: [infra/production/Dockerfile](../infra/production/Dockerfile), uputstvo u
[infra/production/README.md](../infra/production/README.md); nije još građen ni pokrenut. Plan (R2): `node:20-bookworm-slim`, `corepack prepare pnpm@9.6.0`, `pnpm install --frozen-lockfile`, build tri
aplikacije, rad kao korisnik `node`. `@platform/licensing` je u `vendor/platform/`, pa nema tokena ni registra.
**Otvoreno:** gde se gradi (NAS nema buildx, build na računaru pa `docker save | ssh ... docker load`, ili staro `docker build` na NAS-u).
Tag je `admin-panel:<sha>`.

## 6. Okruženje i tajne

Raspored na NAS-u, u `/volume1/docker/admin-prod`:

| Fajl | Mod | Sadržaj |
| --- | --- | --- |
| `prod.env` | 600 | `POSTGRES_PASSWORD`, `IMAGE_TAG`, `TUNNEL_TOKEN` |
| `app.env` | 600 | promenljive aplikacije (primer: `app.env.example`) |
| `backup-recipients.txt` | 644 | samo javni `age` ključevi |
| `notify.env` | 600 | Telegram token bota i `chat_id`, ime `rclone` udaljenog mesta |

Pravila: nijedna tajna u gitu (repo je **javan**), compose fajlu, sloju slike ni build argumentu. Vrednosti se generišu na
serveru (`head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'`) i kopiraju u menadžer lozinki. U repou su samo imena i
komentari. Token tunela postavlja VLASNIK na serveru u `prod.env`, nikad u repo.

**Prazna vrednost je greška, ne "nije postavljeno".** `config.ts` odbija postavljeno ali prazno `BILLING_ISSUE_DAY` ili
`ADMIN_API_PORT`. Promenljivu koju ne koristiš izbaci iz fajla.

| Promenljiva | Vrednost u produkciji | Čita | Napomena |
| --- | --- | --- | --- |
| `DATABASE_URL`, `SIGNING_KEYS_DIR` | iz compose-a | API, worker | obavezne; putanja apsolutna i ista u oba |
| `TRUST_PROXY` | `172.30.98.10,172.30.98.11` | API | obavezno; tačne adrese (sa `TRUST_CF_CONNECTING_IP` bez broja skokova i mreža); pogrešna vrednost spaja sve klijente u jednu korpu |
| `TRUST_CF_CONNECTING_IP` | `true` | API | novo; traži `TRUST_PROXY` |
| `ADMIN_DEPLOY_ENV` | `production` | API, worker, web | postavlja compose iznad `app.env`; uz `NODE_ENV=production` uključuje produkcionu kapiju (razvojna lozinka baze, `THROTTLE_MULTIPLIER`, `ADMIN_WEB_INSECURE_COOKIES`, `BILLING_EUR_CASH=true`, široka `TRUST_PROXY`, kratak `DEMO_ADMIN_TOKEN` i ostalo iz go-live-checklist.md odeljak 5 zaustavljaju start, uz imena promenljivih u poruci). Samo `staging` je preskače |
| `TRUSTED_PROXY_ADDRESSES` | `172.30.98.10` | web | adresa cloudflared-a |
| `ADMIN_API_URL`, `PORT` | `http://admin-api:4100`, `3100` | web | |
| `THROTTLE_MULTIPLIER` | **nikad** | API | samo E2E |
| `ADMIN_WEB_INSECURE_COOKIES` | **nikad** | web | bez `Secure` kolačić ide u čistom tekstu |
| `BILLING_AUTO_INVOICE` | `false` | API, worker | tačno `true` ili `false` |
| `BILLING_SEF_MODE` | `off` | API, worker | |
| `SEF_PROVIDER`, `INVOICE_PDF_PROVIDER`, `MAIL_PROVIDER` | `noop` | API, worker | postoji samo `noop` |
| `BILLING_EUR_CASH` | **izostavljeno** (isključeno) | API | tačno `true` uključuje gotovinu u EUR; čeka računovođu |
| `BILLING_SELLER_NAME`, `_PIB`, `_MB`, `_ADDRESS`, `_ACCOUNT` | prave vrednosti vlasnika | API, worker | svih pet ili nijedna |
| `BILLING_SELLER_VAT_STATUS`, `BILLING_VAT_NOTE` | od vlasnika i računovođe | API, worker | `non_payer` traži napomenu |
| `BILLING_PAYMENT_CODE` | čeka računovođu | API, worker | podrazumevano `221` je predlog |
| `DEMO_API_URL`, `DEMO_ADMIN_TOKEN` | interna adresa cloud-api; token min. 32 znaka | web | samo server; nikad javna adresa |

Direktorijum sa ključevima je najvažnija tajna: ko ga ima, može da izda bilo koju licencu. Aplikacija ga pravi sa `0700`
i fajlovima `0600` u `keys` volume-u. Ne montirati ga drugde i ne čitati van backupa.

## 7. Backup na Google Drive i vežba obnove

Uvek baza i ključevi zajedno.

Cilj: dump baze svake noći u 02:30, arhiva ključeva svake noći i odmah posle svake rotacije; šifrovano pre odlaska sa NAS-a;
jedna kopija na Google Drive-u.

Zadržavanje: 14 dnevnih, 8 nedeljnih (nedelja), 12 mesečnih (prvi u mesecu). **Pretpostavka:** za fakture i uplate
računovodstveni propisi mogu tražiti duže (10 godina se često navodi, nije proveravano). Mesečne kopije dobijaju taj rok
(**otvorena odluka 3**). Retencija na Drive-u ide skriptom (`rclone delete --min-age`), jer Drive nema pravilo životnog veka.

Koraci:

1. VLASNIK: na računaru pokreni `rclone authorize "drive"`, prijavi se Google nalogom, pa rezultat unesi na NAS-u u
   `rclone config` (novo udaljeno mesto tipa `drive`, opseg `drive.file`, ime npr. `gdrive`). Podaci ostaju u
   `rclone.conf` (mod 600). CLAUDE ne dobija token, samo ime udaljenog mesta. Napravi poseban folder `admin-prod-backup`.
2. VLASNIK: `age-keygen` dvaput na svom računaru: jedan par za bazu, drugi, drugačiji, za potpisne ključeve. Oba privatna
   ključa u menadžer lozinki (i štampana kopija na sigurnom mestu), pod različitim imenima. Na NAS ide samo javni red
   (`age1...`) u dva recipient fajla (`AGE_RECIPIENTS_FILE`, `KEYS_AGE_RECIPIENTS_FILE`); skripta odbija zajedničkog primaoca.
   Backup koji niko ne može da dešifruje isto je što i nema backupa.
3. CLAUDE (R2): `infra/production/backup/backup.sh` (napisano: age, vidi `infra/production/backup/README.md`), cron na NAS-u (DSM Task Scheduler) u 02:30. Skripta radi kao ranije:
   `pg_dump -Fc` kroz `age`, arhiva volume-a `admin-prod_keys` kroz `age`, provera da fajlovi nisu prazni, `rclone copy` u
   `gdrive:admin-prod-backup/daily` (nedeljom i `/weekly`), retencija 14 dnevnih i 8 nedeljnih, lokalno i na Drive-u. Na
   grešku Telegram poruka (samo ako postoje token i chat id), na uspeh samo log `BACKUP OK <TS>` i izlazni kod 0. Ime volume-a pretpostavlja projekat `admin-prod`.
4. Backup kopija na istom NAS-u nije off-site; Drive jeste. Dok prvi prenos ne uspe, nema off-site kopije.

### Vežba obnove

Jednom pre puštanja na probnim podacima, pa mesečno (restore testovi iz `infra/production/backup/README.md`) i posle svake izmene backupa ili compose-a. Uzmi najnovije
fajlove sa Drive-a, ne lokalne, da se dokaže i kopija.

1. VLASNIK: oba restore testa iz `infra/production/backup/README.md`, sa svog računara kroz ssh. Privatni ključ ide kroz stdin
   (`AGE_IDENTITY=-`), dešifrovani sadržaj ide kroz cev, i ništa od toga ne postaje fajl ni na NAS-u ni na računaru vlasnika.
   Identity fajlovi nikad ne ostaju na NAS-u i nikad ne idu Claude-u. Restore testove pokreće samo vlasnik.
   ```
   ssh <nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < baza-identity.txt
   ssh <nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=<aktivni key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh' < kljucevi-identity.txt
   ```
   `restore-test.sh` sam pravi probnu bazu `<PG_DB>_restoretest` u produkcijskom Postgresu (živa baza ostaje netaknuta), vraća
   dump, poredi brojeve redova i briše je. Claude ovaj korak ne radi i ne dobija ključ.
2. Provere baze i ključeva rade sami testovi: `schema_migrations` nije prazna i nema više redova nego živa baza,
   `installation`, `subscription` i `license` nisu sve prazne, svaki očekivani `<key_id>.pem` je u arhivi. Provere drugih tabela
   (`operator`, `client`, `invoice`, `outbox_event`) nisu u skriptama; ako ih vlasnik želi, radi ih sam nad probnom bazom.
3. IZUZETAK, jednom pre puštanja, samo VLASNIK (nikad Claude): probni API na obnovljenim podacima, samo na lokalnoj adresi, sa
   kopijom ključeva u posebnom volume-u, na privremenom portu (npr. `127.0.0.1:4199`). Ovo je jedini korak u kome plaintext
   ključ stoji na disku, pa se radi u šifrovanom folderu na računaru vlasnika, kopija se dobija kroz cev
   (`age -d -i - <ime>.tar.age | tar -xf - -C <šifrovani folder>`) i briše odmah posle (`shred` nije garancija na SSD-u i
   snimcima). `GET /v1/keys` obnovljenog API-ja poređen sa živim (`curl -s https://admin.ald1n.com/v1/keys | jq -S .`) mora biti
   isti (`SAME`). Dodaj `--env-file app.env` za pun odgovor.
4. VLASNIK: prijava na obnovljeni API (`POST /admin/v1/auth/login`, mejl, lozinka, svež TOTP kod), očekuje se `token`.
5. Čišćenje (VLASNIK): zaustavi probni kontejner, obriši probni volume i šifrovani folder sa kopijom ključeva.
Uspeh je kad važe svi uslovi: broj i poslednje ime migracija se poklapaju, brojevi redova se poklapaju u okviru aktivnosti
posle dumpa, svaki očekivani ključ je u arhivi, `/v1/keys` je isti, prijava sa TOTP radi, i zabeleženo je
vreme od koraka 1 do 4 (to je stvarno vreme oporavka).

Obnova preko žive baze: zaustavi worker, pa web, pa API; `postgres` ostaje; `dropdb`/`createdb`/`pg_restore`; vrati ključeve u
`keys` volume; pokreni API (migrira stariju bazu), sačekaj zdrav, pa worker i web; proveri `/v1/keys`, prijavu i log workera.

## 8. Rotacija potpisnog ključa

Sve je pročitano iz `keys.service.ts`, `key-store.ts`, `keys.controller.ts` i `installation-api.md`.
Postupak korak po korak (engleski, samo VLASNIK): [runbooks/key-rotation.md](runbooks/key-rotation.md).

Ponašanje koda:

- `POST /admin/v1/keys/rotate`: dozvola `key.rotate` (uloga `owner`) i **svež TOTP kod** (kod sledećeg koraka od 30 sekundi;
  ponovljen se odbija).
- Jedna transakcija pod advisory lock-om: prvo upiše fajl novog privatnog ključa (`wx`, nikad ne prepisuje), upiše novi
  ključ kao `active`, stari prelazi u `retiring` sa `retire_after` = sad + najveći `lease_days + grace_days` po proizvodima
  (37 dana bez proizvoda, najviše 90), potpiše novi skup **starim** ključem i upiše audit `key.rotate`. Greška vraća sve
  unazad.
- Prva rotacija na praznoj bazi nema prethodnika: novi ključ potpisuje sopstveni skup. To je **koren** koji proizvod pinuje.
- `GET /v1/keys` je javan, `Cache-Control: public, max-age=300`, 60 u minuti po adresi. `?since=<iso>` vraća do 50 skupova.
- Ključ izlazi iz objavljenog skupa pri **sledećoj** rotaciji posle `retire_after`, ili odmah kroz
  `POST /admin/v1/keys/:keyId/revoke`.
- Nema "objavi sad, aktiviraj kasnije": novi ključ postaje potpisnik čim se transakcija potvrdi, u istom trenutku kad i skup.

Šta gateway-i trebaju: koren skupa ključeva u izdanju (produkcijski), centralnu adresu, odlazni HTTPS ka `admin.ald1n.com:443`
i sistemski CA store koji poznaje CA koji izdaje Cloudflare Universal SSL (**Pretpostavka:** Google Trust Services ili Let's Encrypt,
oba su u običnim store-ovima; nije proveravano za POS i hotel gateway). Na `unknown_key` prolaze `GET /v1/keys?since=<issued_at>`.
**Pretpostavka:** da POS i hotel to implementiraju nije proveravano; CLAUDE proverava u njihovim repoima.

Prvi produkcijski ključ (stavka 7, sekcija 12):

1. CLAUDE: backup (prazno stanje). VLASNIK se prijavi na `https://admin.ald1n.com` i rotira (UI, ili dva `curl` iz README-a,
   "Prva rotacija ključa"), svežim TOTP kodom, ne onim iz prijave.
2. CLAUDE: `curl -s https://admin.ald1n.com/v1/keys | jq .` daje 200 i jedan skup sa jednim ključem i `active_until: null`.
3. CLAUDE: ručno pokreni `backup.sh` (sad postoji arhiva ključeva), pa izlaz iz koraka 2 u **golom obliku** (`issued_at` i
   `keys`, ne omotnica) u beleške izdanja POS-a i hotela. Produkcijski buildovi se prave posle ovog koraka.

Planirana rotacija: **jednom godišnje, samo VLASNIK**, plus odmah pri sumnji na curenje.

1. CLAUDE: worker radi, `outbox` nema zaglavljenih događaja, poslednji backup mlađi od 26 sati. Najava u Telegramu.
2. CLAUDE: ručni `backup.sh`.
3. VLASNIK: rotira (svež TOTP), u mirnom satu. Izdavanje licenci je blokirano samo dok traje transakcija.
4. CLAUDE: `GET /v1/keys` pokazuje oba ključa (stari sa `active_until`, novi otvoren); kontrolna tabla pokazuje novi
   `activeKeyId` (`GET /admin/v1/dashboard`, `keys.activeKeyId`).
5. CLAUDE: **odmah** opet `backup.sh`. Novi privatni ključ postoji samo na NAS-u dok se to ne završi.
6. CLAUDE: narednih dana prati `docker logs admin-worker` za `signing_key_unavailable`.

Povratak: rotacija se ne može poništiti kroz API.

- Nedostaje fajl novog ključa (`signing_key_unavailable`, 503): vrati fajl iz poslednje arhive ključeva u `keys` volume.
  Zato korak 5 nije opcion.
- Loš ključ, a fajlovi celi: stare licence važe (stari ključ je u skupu), nove potpisuje novi. Popravi unapred.
- Vraćanje dumpa pre rotacije poništava rotaciju, ali licence potpisane novim ključem prestaju da važe. Samo odlukom VLASNIKA.

### Pinovanje gateway-a posle rotacije (goli skup)

> **Pinuj goli oblik `{issued_at, keys}`. Važi na svakom buildu i preporučen je kao siguran izbor.**
> Stariji parser posle prve rotacije ili opoziva odbija potpisanu omotnicu iz `GET /v1/keys`: proverava nalepljenu omotnicu
> prema ključevima koje ona navodi, a poslednji skup potpisuje **prethodni** ključ, koji isti skup navodi sa `active_until`,
> pa provera pada na `unknown_key`. POS gateway tada javlja `no_trusted_keys`, a hotelski API sa starijeg builda se ne pokreće.
> Samo prvi skup se samoproverava.
>
> POPRAVLJENO: hotelski API (`HOTEL_ROOT_KEYSET`) i hub (`HUB_ROOT_KEYSET`) od commita `17a41b2` (19.12.2026) prihvataju i
> omotnicu i goli oblik; hotel build stariji od 19.12.2026 traži goli oblik. POS gateway (`CENTRAL_ADMIN_ROOT_KEYSET`):
> POTVRĐENO čitanjem koda 2026-12-23, bez popravke: parser (`apps/site-gateway/src/licensing/licence-manager.ts:132-138`) proverava nalepljenu omotnicu prema
> sopstvenim ključevima (`acceptKeySet`, ključ potpisnik mora biti otvoren, `keyset.ts:115-116`), pa posle rotacije odbija omotnicu. Pinuj goli oblik.
> Popravka je u POS repou (isti postupak kao hotel `17a41b2`) i ovde se ne radi.

Goli oblik je sadržaj omotnice bez potpisa. Kod ga prihvata kad ima string `issued_at` i neprazan niz `keys`.

Uzmi `payload.issued_at` i `payload.keys` sa svim unosima nepromenjenim; izbaci `format`, `key_id`, `signature`, `payload.type`.
Ne menjaj, ne sortiraj i ne filtriraj ključeve.

1. Čitaj **trenutni** skup u vreme instalacije, ne staru kopiju. Mora biti najnoviji, jer gateway uči kasnije skupove šetnjom
   `GET /v1/keys?since=<njegov issued_at>`.
2. Goli oblik (Node 18+, svaka ljuska):
   ```
   node -e "fetch(process.argv[1]).then(r=>r.json()).then(e=>console.log(JSON.stringify({issued_at:e.payload.issued_at,keys:e.payload.keys})))" https://admin.ald1n.com/v1/keys
   ```
   Uz curl i jq: `curl -s https://admin.ald1n.com/v1/keys | jq -c '{issued_at: .payload.issued_at, keys: .payload.keys}'`.
   Proveri okom da je `issued_at` isti kao `latestKeySetIssuedAt` iz `GET /admin/v1/keys` (operaterski token).
3. Ljuske kvare navodnike u JSON-u, pa radije base64 (oba parsera ga primaju): isti Node poziv sa
   `Buffer.from(JSON.stringify({...})).toString('base64')`, ili `... | jq -c '...' | base64 -w0`; u PowerShell-u
   `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))`.
4. Postavi vrednost u jednom redu, bez razmaka: POS gateway `CENTRAL_ADMIN_ROOT_KEYSET=<goli JSON ili base64>`,
   hotelski API `HOTEL_ROOT_KEYSET=<goli JSON ili base64>`.
5. Restartuj gateway i proveri: POS se diže bez `CENTRAL_ADMIN_ROOT_KEYSET nije ispravan skup ključeva`, a status licence više
   ne kaže `no_trusted_keys`; hotelski API se diže (loš pin baca `HOTEL_ROOT_KEYSET is not a valid key set (...)` i proces izlazi).
6. Posle sledeće rotacije ništa se ne pinuje ponovo: gateway šeta lanac od pinovanog skupa. Ponovo pinuj samo pri novoj instalaciji.

Pin sadrži samo javne ključeve, nije tajna. Nikad ne lepi privatni ključ ni `.pem` iz `keys` volume-a.

### Kompromitovan ključ

> **UPOZORENJE:** isto kao gore, pinuj goli oblik iz skupa koji postoji posle opoziva (do popravke gateway-a).

Obična rotacija ostavlja stari ključ `retiring` i poverljiv do `retire_after`, pa procureli ključ i dalje potvrđuje licence
(i unazad datirane, SPEC 5). Da ga odmah odbaciš:

1. VLASNIK: rotiraj (svež TOTP) ako je kompromitovan **trenutni** ključ. Opoziv odbija trenutni (`409 key_is_current`).
2. VLASNIK: `POST /admin/v1/keys/<keyId>/revoke` (dozvola `key.rotate`, svež TOTP, drugi kod od onog za rotaciju). Ključ postaje
   `retired` sa `retire_after` = sad, objavljuje se novi skup bez njega, potpisan trenutnim ključem. Audit `keys.revoke`.
   Nepoznat id: `404 key_not_found`. Ponovljen poziv: `200` sa `alreadyRetired: true`.
3. CLAUDE: `GET /v1/keys` navodi samo preostale ključeve. `.pem` opozvanog ključa briši tek kad se incident zatvori.

Posledice: gateway-i odbacuju ključ pri sledećem dohvatanju (keš do 5 minuta), a svaka licenca koju je potpisao pada sa
`unknown_key`. Opoziv stavlja po jedan `subscription.changed` događaj u outbox za svaku pretplatu sa aktivnom instalacijom,
pa `admin-worker` ponovo izdaje licence novim ključem; proveri da se outbox prazni. Dok gateway ne dobije novu licencu, nije
licenciran. Instalacije koje su propustile rotaciju iz koraka 1 mogu dobiti lažan skup dok ne prošetaju lanac.

## 9. Praćenje i upozorenja (Telegram)

Šta postoji: `GET /health` radi `SELECT 1` sa limitom od 2 s i vraća `200 {"status":"ok"}` ili `503 {"status":"unavailable"}`.
`GET /health/worker` vraća 200 dok je poslednji otkucaj workera (jednom u minutu) stariji najviše 180 s, inače 503
(`stale`). Oba su interna: tunel ih ne izlaže. Worker nema port i loguje samo kad se nešto desi. Nema endpoint-a sa metrikama.
Notifikator "tiha instalacija" je `NoopAlertNotifier`: niko ne dobija poruku kad instalacija utihne (R8).

Kanal je Telegram. VLASNIK pravi bota kod `@BotFather`, šalje mu jednu poruku, pa upiše token i `chat_id` u `notify.env` na
NAS-u (mod 600). Token nikad u repo ni chat. CLAUDE piše `infra/production/notify.sh` (jedan `curl` ka `api.telegram.org`,
tekst kroz `--data-urlencode`).

| Provera | Izvor | Prolazi | Upozori kad |
| --- | --- | --- | --- |
| Javni put do API-ja kroz tunel | `https://admin.ald1n.com/v1/keys` spolja | 200 i telo sadrži `"signature"` | pao 2 minuta |
| Operaterski UI | `https://admin.ald1n.com/` spolja | 200 ili 3xx | pao 2 minuta |
| Tunel | `docker inspect` stanje `cloudflared` i status u Cloudflare-u | zdrav | nije zdrav 2 minuta |
| Svež backup | `monitor.sh` | najnoviji fajl mlađi od 26 sati | stariji |
| Host | `monitor.sh` na svakih 5 min | sve ispod prolazi | bilo šta ne prolazi |

Spoljna provera je jedina koja javi i kad je ceo NAS ili kućna linija pala (tada `monitor.sh` ne radi). Treba servis van
kuće (npr. UptimeRobot ili healthchecks.io, oba imaju Telegram integraciju; **Pretpostavka:** besplatni plan je dovoljan,
nije proveravano). Izbor servisa je **otvorena odluka 4**.

`monitor.sh` (CLAUDE piše, DSM Task Scheduler na 5 minuta) šalje poruku samo kad nešto ne prolazi:

1. Svih pet kontejnera `running`, `admin-api` `healthy`.
2. Disk: `df --output=pcent` ispod 80 na volume-u sa Docker podacima.
3. Backlog outbox-a, u Postgres kontejneru:
   ```
   select count(*) filter (where processed_at is null) as pending,
          coalesce(extract(epoch from now() - min(created_at) filter (where processed_at is null)), 0)::int as oldest_seconds,
          count(*) filter (where processed_at is null and attempts >= 10) as stuck
   from outbox_event;
   ```
   Upozori kad je `oldest_seconds` preko 600 (worker radi na 2 s, pa čekanje od 10 minuta znači da je pao) ili `stuck` preko 0.
4. Poslednji fajl u backup folderu mlađi od 26 sati.
5. Sat: odstupanje ispod 1 s (NTP u DSM-u).
6. Unutar mreže: `/health` (baza dostupna) i `/health/worker` (worker kuca); ne-200 sa drugog hvata zakucan worker i kad je outbox prazan.

Jedna rupa: posao koji svaki put padne (`Job <name> failed` u logu) ne kvari otkucaj, pa je alarm na log potreban.
Logovi: `docker logs admin-worker`, tražiti `Job <name> failed`, `Outbox event ... failed, attempt`,
`N outbox event(s) have failed 10 or more times`. Rotacija logova: u `daemon.json` ili `logging:` u compose-u (proveriti šta DSM dozvoljava).

## 10. Izdanja i povratak

Izdanja su namerna, bez automatskog deploy-a, ali **bilo kad** uz najavu u Telegramu. API je jedna replika (brojači u memoriji),
pa izdanje znači nekoliko sekundi greške 502 dok `admin-api` migrira i restartuje. Zato najava ide pre, a potvrda posle.

1. CLAUDE: izaberi commit na `master` sa zelenim hosted CI-jem (`gh run list --workflow ci.yml --branch master`). Zapiši `<sha>`.
2. CLAUDE: pročitaj migracije između isporučenog i novog sha (`git diff --stat <staro>..<novo> -- apps/admin-api/src/db/migrations`).
   Svaka mora biti dodatna (additive), inače povratak nije bezbedan.
3. CLAUDE: **najava u Telegramu** ("Izdanje <sha> za 5 minuta, kratak prekid"). Pa backup (`backup.sh`) i potvrda da oba nova fajla
   postoje na Drive-u.
4. CLAUDE: napravi sliku `admin-panel:<sha>` (mesto gradnje je otvoreno, sekcija 5).
5. CLAUDE: upiši `IMAGE_TAG=<sha>` u `prod.env` (staru vrednost zapiši), pa
   `docker compose --env-file /volume1/docker/admin-prod/prod.env -f infra/production/docker-compose.yml up -d --remove-orphans`.
   Nikad `--no-deps` na workeru. Neuspela migracija drži API nezdravim, pa `up -d` javlja da zavisnost nije pokrenuta i worker ne startuje.
6. CLAUDE: proveri `/v1/keys` 200, UI se učitava, svi kontejneri gore i `admin-api` zdrav, `docker logs --since 5m admin-worker`
   bez `Job ... failed`, outbox bez zaglavljenih. **Poruka u Telegramu**: izdanje završeno ili neuspelo.
7. CLAUDE: čuvaj tri najnovije slike; starije briši po imenu (`docker rmi <tag>`), nikad `docker image prune -a`.

Povratak:

1. Bez migracije (ili samo dodatne): vrati `IMAGE_TAG` na prethodni sha i isti `up -d`. Stari kod radi nad novijom šemom.
2. Migracija nije dodatna ili su podaci oštećeni: zaustavi worker, web i API; vrati dump pre izdanja (sekcija 7, obnova preko
   žive baze); stari `IMAGE_TAG`; pokreni. Sve upisano posle backupa se gubi (revizije licenci, fakture, uplate): reci to VLASNIKU pre.
3. Nema down migracija. Migracija ide samo unapred.

Svako izdanje se beleži u `/volume1/docker/admin-prod/releases.log` (datum, sha, ko, ishod).

## 11. Izmene u repou pre puštanja (CLAUDE)

Svaka je mali PR na `master` sa testovima gde se menja kod.

| # | Izmena | Blokira |
| --- | --- | --- |
| R1 | `admin-web/server.js` veruje podešenom proksiju (`TRUSTED_PROXY_ADDRESSES`) | Gotovo (raniji PR) |
| R1b | `admin-api`: `CF-Connecting-IP` samo od pouzdanog sagovornika, uz test sa negativnom kontrolom | Ovaj PR |
| R2 | `infra/production/`: višestepeni `Dockerfile` (ne root), `backup.sh`, `monitor.sh`, `notify.sh`, `release.sh`; CI korak koji gradi sliku (kad se sme dirati `.github/workflows`) | **Da** (compose i env primeri su u ovom PR-u) |
| R3 | Healthcheck za web u compose-u i provera da `.env*` i `.keys*` ne uđu u kontekst slike | Ne |
| R4 | Otkucaj workera i `GET /health/worker` | Gotovo u kodu; provera je stavka 6 u sekciji 9 |
| R5 | Opoziv kompromitovanog ključa | Gotovo |
| R6 | `/health` radi `SELECT 1` | Gotovo |
| R7 | Posle stvarnog deploy-a pretvori ovaj plan u `docs/production-runbook.md` | Posle puštanja |
| R8 | Telegram implementacija za "tiha instalacija" umesto `NoopAlertNotifier` | Ne, ali bez toga niko ne zna da je instalacija utihnula |

Proba: sagradi slike i podigni ceo stek na probnom domenu (poseban Cloudflare tunel i hostname, ne produkcijski), sa probnim
tokenom, i prođi sekcije 4, 5, 7 i 8 do kraja pre nego što produkcijski NAS dobije bilo šta. Proba nikad ne koristi
produkcijske ključeve ni podatke.

## 12. Lista za puštanje

Redosled je važan. Upiši datum i ko je uradio.

1. VLASNIK: tunel `admin-prod` napravljen, hostname pravila postavljena (sekcija 2), `TUNNEL_TOKEN` u `prod.env` na NAS-u.
2. CLAUDE: R1b i R2 spojeni; proba prošla, uključujući vežbu obnove sa kriterijumima uspeha.
3. VLASNIK: `prod.env` i `app.env` na NAS-u, mod 600; `docker compose config` bez grešaka (čitaj izlaz samo na ekranu).
4. CLAUDE: prvi start (`up -d`); `curl -sI https://admin.ald1n.com/v1/keys` daje 503 `no_key_set` preko ispravnog TLS-a.
5. VLASNIK: prave vrednosti za fakturisanje (`BILLING_SELLER_*`, `BILLING_SELLER_VAT_STATUS`, za neobveznika `BILLING_VAT_NOTE`
   tačnim tekstom od računovođe). Dok nisu konačne, svih pet izostavi (ručno izdavanje tada vraća `422 seller_not_configured`).
6. VLASNIK sa računovođom: `BILLING_EUR_CASH` ostaje nepostavljen (isključeno) dok računovođa ne odgovori na pitanja iz
   billing.md. `BILLING_PAYMENT_CODE` ostaje predlog `221` do potvrde. `BILLING_SEF_MODE=off`, `SEF_PROVIDER=noop`,
   `INVOICE_PDF_PROVIDER=noop`, `BILLING_AUTO_INVOICE=false`.
7. Prvi ključ: sekcija 8, "Prvi produkcijski ključ". Produkcijski buildovi se prave posle.
8. Mail: `MAIL_PROVIDER=noop`. Pravi mailer ne postoji u kodu. Posledice: mejlovi faktura i opomene završe `failed` sa
   `email_not_configured`, a upozorenja o tihim instalacijama (R8) idu samo ako se napravi Telegram notifikator. Poziv vlasniku
   se ne šalje mejlom, kod se prikazuje na stranici pretplate (važi 72 sata).
9. CLAUDE: u repoima POS-a i hotela proveri da produkcijski buildovi uzimaju produkcijsku adresu i koren skupa, šetaju
   lanac ključeva i ne mogu da dosegnu staging adresu. **Napomena:** posle prve rotacije ili opoziva pinuj goli `{ issued_at, keys }` iz sekcije 8;
   omotnicu posle rotacije prihvata hotel build od 19.12.2026, a POS gateway je odbija (`licence-manager.ts:116-143` uz `acceptKeySet`, pročitano 2026-12-23), pa za POS uvek goli oblik.
10. VLASNIK: tunel je proveren sa tri `curl` provere (Access ne postoji, sekcija 2, korak 8). Tek onda prvi operater, u terminalu na NAS-u (komanda traži TTY za lozinku; lozinka ima 12+ znakova i nikad u komandnoj liniji):
    ```
    docker compose --env-file /volume1/docker/admin-prod/prod.env -f <putanja do repoa>/infra/production/docker-compose.yml \
      exec -w /app/apps/admin-api admin-api node dist/operators/bootstrap-owner.js --email <mejl vlasnika> --name "<ime>"
    ```
    Odštampani `otpauth://` URI odmah u aplikaciju za autentifikaciju (prikazuje se jednom). Komanda se ne pokreće ako
    operater već postoji. Dodaj drugi uređaj ili plan oporavka pre odlaska sa stranice (**otvorena odluka 5**).
11. VLASNIK: prijava na `https://admin.ald1n.com`; po želji drugi operater (zamenik), `operator.manage`, TOTP na oba upisa.
12. CLAUDE: provera adrese klijenta. Prijava se ne upisuje u audit (u kodu nema akcije `operator.login`), pa pročitaj audit `key.rotate` posle prve rotacije: `ip` je javna adresa VLASNIKA, ne `172.30.98.x`.
    Pošalji dve pogrešne lozinke sa druge adrese i potvrdi drugu korpu. Spolja pošalji `curl` sa lažnim
    `CF-Connecting-IP`: Cloudflare ga prepisuje pravom adresom, pa se ograničenje i dalje računa po stvarnoj adresi.
    Ako `ip` u auditu nije prava adresa, vidi napomenu u sekciji 4.
13. VLASNIK: prvi proizvod (`pos`, kasnije hotel) i njegovi servisni tokeni, iz README-a ("Staging na NAS-u: povezivanje POS-a kao
    deteta") sa produkcijskim vrednostima; tokeni se prikazuju jednom, idu u produkcijsko okruženje POS-a, nikad u git ni chat.
    Za pin koristi goli skup ključeva.
14. Prva pozivnica: prvi klijent, plan, pretplata, pa **Pozivnica za vlasnika** na stranici pretplate; kod važi 72 sata i
    VLASNIK ga predaje lično ili telefonom.
15. CLAUDE: `BILLING_AUTO_INVOICE` ostaje `false` dok VLASNIK ne odobri pismeno i dok se koraci iz billing.md ("Staging
    first-run checklist") ne pročitaju prema stvarnim pretplatama: prvi krug izda fakturu za svaku podobnu pretplatu odjednom,
    a brojevi faktura se ne vraćaju.
16. CLAUDE: `backup.sh`, pa vežba obnove na živim podacima; zapiši vreme oporavka.
17. CLAUDE: HSTS posle sedam dana bez problema podigni na 31536000 u Cloudflare-u.
18. CLAUDE: svaka spoljna provera iz sekcije 9 je zelena i jedan namerni kvar (zaustavi worker na 15 minuta u probi) je
    proizveo Telegram poruku.

## 13. Otvorene odluke za VLASNIKA

Ilustrovana verzija: [production-decisions.html](production-decisions.html). Zatvoreno: hosting (NAS), DNS (Cloudflare),
pristup (tunel), kanal upozorenja (Telegram), backup (Drive), rotacija (godišnje, vlasnik), izdanja (bilo kad uz najavu).

1. Da li je razdvajanje ključeva dovoljno ili licenca traži doslovni `issuer` (izmena u Platform-Kit-u).
2. Gde se gradi slika (računar pa `docker save | ssh`, ili `docker build` na NAS-u) i ko sme da pokrene izdanje.
3. Koliko dugo se čuvaju fakture, uplate i bankovni uvozi (računovođa), pa koliko mesečni backupi na Drive-u.
4. Spoljna provera dostupnosti koja javlja i kad NAS padne (UptimeRobot, healthchecks.io ili drugo) i ko je plaća.
5. Oporavak TOTP-a: drugi uređaj za autentifikaciju ili drugi vlasnik-operater, jer put oporavka ne postoji u dokumentima.
6. Podaci za fakturisanje: naziv, PIB, MB, adresa, račun, PDV status, tekst oslobođenja, šifra plaćanja i odgovori računovođe o
   gotovini u EUR. SEF ostaje isključen dok ne postoje API ključ, adapter i testovi na demo okruženju (billing.md).
7. Kad se uključuje `BILLING_AUTO_INVOICE` i sme li prvi krug da se izda bez nadzora.
8. ZATVORENO 2026-12-23 ("Isti NAS, drugi tunel"): produkcijski POS cloud-api je na ovom NAS-u iza svog tunela, admin ima drugi tunel `admin-prod`.
   Servisni tokeni se koriste sa ovog NAS-a. Nepotvrđeno: koju adresu admin vidi kad ga POS cloud-api zove kroz Cloudflare (ograničenja na `/v1/*` idu po adresi, pa više pozivalaca sa jedne adrese deli korpu `hosted-ip`, 600 u minuti).
9. Da li se pravi pravi mailer (pošta faktura i opomena) pre ili posle puštanja.

## 14. Pretpostavke u ovom planu

- Zona `ald1n.com` je u Cloudflare nalogu vlasnika i Cloudflare može da napravi CNAME `admin` ka tunelu.
- Polje za putanju u pravilima tunela prima izraz `^/v1/`; nazivi menija Zero Trust-a su kakvi su opisani.
- Cloudflare dopisuje adresu posetioca u `X-Forwarded-For` i šalje `CF-Connecting-IP`; cloudflared ih prosleđuje neizmenjene.
- Digest slike `cloudflared` je pročitan sa Docker Hub-a 2026-12-20 i mora se ponovo proveriti pri deployu; njen healthcheck (`cloudflared tunnel ready`) nije proveravan.
- NAS može da drži produkciju pored stagingа (resursi, podmreža `172.30.98.0/24` slobodna) i dopušta izlaz na Cloudflare i Telegram.
- `user: 1000:1000` može da piše u `keys` volume, a Next.js radi kao ne-root bez upisa u `.next`; proveriti u probi.
- Višestepena slika može da se napravi iz javnog repoa bez prijave u registar.
- POS i hotel gateway pinuju koren skupa i šetaju lanac sa `?since=`: pročitano u njihovom kodu 2026-12-23 (vidi go-live-checklist.md, odeljak 4), nije pokrenuto. Da veruju CA-u koji je izdao sertifikat nije proveravano.
- Rok čuvanja računovodstvenih dokumenata (10 godina) i pravni tekst napomene o PDV-u potvrđuje računovođa.
- Trenutni opoziv ključa pokriven je e2e specifikacijama; uvežbati na stagingu pre produkcije.
- Ništa u ovom dokumentu nije izvršeno; nijedan server, DNS zapis, NAS kontejner ni GitHub podešavanje nije menjano.
