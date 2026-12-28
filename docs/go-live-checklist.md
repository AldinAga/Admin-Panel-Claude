# Go-live lista za licenciranje

Stanje `master`-a na dan 2026-12-28 (head `e7675c1`, PR #183). Stanje PR-a se proverava sa `git log origin/master --oneline`, pa red koji kaže GOTOVO sa brojem PR-a važi i kad se SHA pomeri.

Ova lista odgovara na jedno pitanje: šta mora da se uradi pre nego što prvi restoran (POS dete) dobije licencu od produkcionog Centralnog admina, i ko to radi. Ništa u njoj nije pokrenuto na produkciji. Redosled komandi i povratak po koraku su u [go-live.md](go-live.md) (engleski) i [runbooks/go-live-central-admin.md](runbooks/go-live-central-admin.md). Ovde su samo stavke, vlasnici i stvarno stanje.

Odluke vlasnika od 2026-12-23, više nisu otvorene:

- Cloudflare Access ispred admina NE postoji. Vlasnikov odgovor: "Ne, samo prijava sa TOTP kodom". Admin štite prijava operatera (lozinka i TOTP) i ograničenja u aplikaciji (odeljak 2).
- Odluka 8 iz plana (gde radi produkcijski POS cloud-api): "Isti NAS, drugi tunel". POS cloud-api je na istom NAS-u, a admin ima svoj, drugi Cloudflare tunel (`admin-prod`), odvojen od tunela za POS.

Šta mora lično vlasnik, redom, sa komandama: [owner/sta-mora-vlasnik.md](owner/sta-mora-vlasnik.md).

Ko: VLASNIK je vlasnik (Cloudflare, Google, Telegram, NAS, TOTP, sve tajne). TIM su Claude sesije (repo, slika, provere). Tajne, tokeni, ključevi i stvarne vrednosti ne ulaze u repo ni u čet. Uglaste zagrade u drugim dokumentima su mesta za vrednosti.

Stanje svake stavke je jedno od: GOTOVO (spojeno u `master`, sa brojem PR-a), U TOKU (postoji, ali nije u `master`), NE POSTOJI (nije napisano ni podešeno), ČEKA VLASNIKA (radi samo vlasnik ili čeka njegov odgovor). "Nepotvrđeno" znači da repo ne može da dokaže tvrdnju, pa se proverava na prvom pokretanju.

## 1. Slika, NAS i izdanja

| Stavka | Ko | Stanje |
| --- | --- | --- |
| `Dockerfile` i `docker-compose.yml` za produkciju (`infra/production/`) | TIM | GOTOVO, PR #83. Slika nikad nije građena ni pokrenuta. |
| Gradnja slike `admin-panel:<sha>` iz `git archive <ref>` stabla, nikad iz radnog foldera i nikad preko `infra/staging/deploy.sh` | TIM | NE POSTOJI, nije građena. |
| Odluka gde se gradi (na NAS-u, ili na računaru pa `docker save` i `docker load`) | VLASNIK | ČEKA VLASNIKA, otvorena odluka 2 u planu (nije menjana ovim PR-om). |
| Folder `/volume1/docker/admin-prod`, `prod.env` i `app.env` (mod 600, vrednosti generisane na serveru), NTP u DSM-u, podmreža `172.30.98.0/24` slobodna | VLASNIK | ČEKA VLASNIKA. |
| Migracije: 26 fajlova (`0001_init` do `0026_api_key_permissions`), pokreće ih `admin-api` sam pri startu pod advisory lock-om, nema down migracija | TIM | GOTOVO u kodu. |
| Backup baze i ključeva pre svakog izdanja koje ima novi migracioni fajl, pa tek onda promena `IMAGE_TAG` | TIM | GOTOVO kao postupak (`infra/production/README.md`), zavisi od backupa u odeljku 7. |
| `monitor.sh`, `notify.sh`, `release.sh` iz plana (R2) | TIM | NE POSTOJI. Upozorenja dolaze iz same aplikacije (odeljak 6), izdanja se rade ručno po planu, sekcija 10. |
| Beleška izdanja u `releases.log` (datum, sha, ko) | TIM | NE POSTOJI, vodi se ručno. |

## 2. Cloudflare: tunel i WAF (bez Access-a)

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Drugi tunel `admin-prod` na istom NAS-u (odluka 8, odvojen od tunela za POS), `TUNNEL_TOKEN` samo u `prod.env`. Pravila: `^/v1/` ka `http://admin-api:4100`, sve ostalo ka `http://admin-web:3100`. Na ruteru nijedan otvoren port | VLASNIK | ČEKA VLASNIKA. Nepotvrđeno: da polje putanje prima regularni izraz i nazivi menija. |
| Cloudflare Access ispred `admin.ald1n.com` | VLASNIK | ODLUČENO 2026-12-23: NE. Nema Access aplikacije ni Bypass pravila. Putanje `/v1/*` stižu do API-ja kroz tunel po pravilu `^/v1/`, a operaterski web (prijava i BFF `/api/*`) je dostupan sa interneta preko iste adrese. Zaštita je prijava i TOTP plus ograničenja ispod. `/admin/v1/*` tunel ne šalje na API (završava na Next-u, 404); do tih ruta stiže samo admin-web preko interne mreže. |
| Provera tunela posle podešavanja: `/v1/keys` vraća `503 no_key_set` pre prvog ključa, `/admin/v1/dashboard` vraća 404 sa Next-a, `/` vraća stranicu za prijavu admin-weba (200 ili preusmerenje na `/login`, ne na Cloudflare) | TIM | NE POSTOJI, čeka tunel. |
| Host zaglavlje i CSRF: admin-web poredi `Origin` sa `Host` zaglavljem (`rejectCsrf` u `apps/admin-web/lib/bff.ts`). Iza tunela `Host` mora ostati `admin.ald1n.com`. Ako ga tunel prepiše, svaki POST iz pregledača vraća `403 csrf_rejected` | TIM | Nepotvrđeno do probe iza pravog tunela. Proba: probni alarm iz konzole (odeljak 6). |
| Adresa operatera u auditu: audit red `key.rotate` (prva rotacija, vlasnik) mora da pokaže javnu adresu vlasnika, ne `172.30.98.x`. Zavisi od toga da Cloudflare dopiše adresu u `X-Forwarded-For`. Prijava sada ima audit red `operator.login` sa adresom, pa se prva prijava može proveriti i njime | TIM | Nepotvrđeno do probe (plan, sekcija 12, stavka 12). |
| WAF pravilo ispred `/v1/`: ograničenje za putanje koje počinju sa `/v1/` iznad 600 zahteva u minuti po adresi. Aplikacija ima isti prag po adresi kao rezervu (README, "Ograničenja `/v1` ruta") | VLASNIK | NE POSTOJI. Pravilo nije u dokumentima, vrednost 600 je dogovor, nije proverena u Cloudflare-u. |
| WAF pravilo za prijavu `/api/auth/login`, oko 20 u minuti po adresi (plan, sekcija 2, korak 7) | VLASNIK | NE POSTOJI. Bez Access-a ovo je jedina grana ispred aplikacije, pa je preporuka jača. Aplikacija već ograničava prijavu po adresi i po mejlu. |
| Ograničenja prijave u aplikaciji | TIM | GOTOVO. Nepotvrđeno iza tunela: dve pogrešne lozinke sa druge adrese moraju pasti u drugu korpu (plan, stavka 12). |
| Šta stvarno štiti prijavu admina bez Access-a (pročitano u `apps/admin-api` i `apps/admin-web`, nije pokretano): prijava traži lozinku (scrypt) i TOTP; jedna poruka greške za pogrešan mejl, lozinku ili kod (`sessions.service.ts:32-36`, `:56-60`); TOTP kod se ne može upotrebiti dvaput (`consumeTotpStep`, `:168`); najviše 5 pokušaja u minuti po adresi i 10 u 15 minuta po mejlu (`login-throttle.ts:18-21`, IPv6 po `/64`); sesija ističe posle 12 sati mirovanja i 24 sata ukupno (`sessions.service.ts:11-13`); kolačić `ap_session` je `HttpOnly`, `SameSite=Strict` i `Secure` (`apps/admin-web/lib/bff.ts:79`); CSRF provera `Origin` naspram `Host`; rotacija i opoziv ključa, servisni tokeni, operateri, fakture i uplate traže sveži TOTP kod (`@RequireFreshTotp`), a rotacija ključa i dozvolu `key.rotate` (`keys.controller.ts:15-30`) | TIM | GOTOVO u kodu. |
| Praznine koje kod ima: (1) prijava se ne upisuje u audit; (2) brojači ograničenja su u memoriji jednog procesa i nestaju pri restartu; (3) nema trajnog zaključavanja naloga ni alarma na pogrešne prijave; (4) korpa po mejlu broji i tuđe pokušaje, pa neko ko zna mejl vlasnika može da mu blokira prijavu na 15 minuta sa 10 pogrešnih pokušaja (nedostupnost, ne proboj) | TIM | (1) GOTOVO: audit redovi `operator.login`, `operator.login_failed` (sa razlogom, bez unetog teksta) i `operator.login_throttled` (jedan po prozoru), PR #126 (spojen 2026-12-23). Alarm iz (3) GOTOVO: `ALERT_LOGIN_FAILURES_THRESHOLD` / `ALERT_LOGIN_FAILURES_WINDOW_MINUTES`, Telegram samo sa brojevima. Trajno zaključavanje namerno ne postoji. (2) i (4) ostaju otvoreni. |
| HSTS: počinje na `max-age` 3600, posle sedam mirnih dana 31536000, bez `includeSubDomains` i bez `preload` | VLASNIK | ČEKA VLASNIKA, posle puštanja. |
| `pos.ald1n.com` za POS admin-web | VLASNIK | ČEKA VLASNIKA. Taj hostname služi POS, ne Centralni admin. Odluka 8 je doneta 2026-12-23 ("Isti NAS, drugi tunel"): produkcioni POS cloud-api je na istom NAS-u, iza svog tunela, a admin ima drugi. Tunel za POS postavlja tim koji diže POS stek. |

## 3. Operater i TOTP

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Prvi operater: `bootstrap-owner.js` u kontejneru, lozinka od 12 ili više znakova na TTY-u, `otpauth://` odmah u Google Authenticator (prikazuje se jednom). Tek posle provere tunela iz odeljka 2 (Access ne postoji, prijava je jedina zaštita) | VLASNIK | ČEKA VLASNIKA. |
| Drugi uređaj ili drugi vlasnik-operater pre odlaska sa stranice. Oporavak TOTP-a postoji kao komanda na serveru (`node dist/operators/reset-totp.js --email <mejl operatera>`, [go-live.md](go-live.md) korak 2), PR #154; nema HTTP rute, jer je vlasnikov TOTP u njegovom Google nalogu. Drugi uređaj je i dalje preporuka | VLASNIK | GOTOVO u kodu (PR #154), komanda nije probana na produkciji. Drugi uređaj ČEKA VLASNIKA. |
| Provera adrese u auditu posle prve rotacije ključa (ili u redu `operator.login` prve prijave) | TIM | Vidi odeljak 2. |

## 4. Ključevi potpisivanja

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Prvi potpisni ključ: UI Ključevi, "Rotiraj ključ", svež TOTP kod koji nije onaj iz prijave. Prva rotacija na praznoj bazi nema prethodnika, novi ključ potpisuje sopstveni skup, to je koren koji proizvodi pinuju | VLASNIK | ČEKA VLASNIKA. Do tada `GET /v1/keys` i `POST /v1/licenses/check` vraćaju 503. |
| Rotacija jednom godišnje, a van reda odmah kad postoji sumnja na curenje. Rotira samo vlasnik, TIM nikad ne rotira ni opoziva | VLASNIK | Vodič GOTOVO, PR #79 ([runbooks/signing-key-rotation.md](runbooks/signing-key-rotation.md)). |
| Opoziv ključa: posle rotacije, dugme "Opozovi ključ" na ekranu Ključevi (ili API), sa drugim svežim kodom. Instalacije sa licencom starog ključa padaju dok worker ne izda novu | VLASNIK | GOTOVO, dugme "Opozovi ključ" na ekranu Ključevi (PR #148 i #149). Licenca potpisana opozvanim ključem se potpisuje ponovo na prvom GET-u ili heartbeatu, bez čekanja workera (PR #166). Uvežbavanje na živom gatewayu i hubu (T-013) samo uz prisutnog vlasnika. |
| Backup odmah posle prvog ključa i posle svake rotacije, pa `restore-test-keys.sh` sa novim aktivnim `key_id` | TIM | Vidi odeljak 7. Do prvog backupa privatni ključ postoji samo na NAS-u. |
| Gubitak ključa: vraća se `<key_id>.pem` iz šifrovane kopije ključeva, zamena se nikad ne generiše. Bez `.pem` aktivnog ključa nema novih licenci, a nova rotacija ne pomaže | VLASNIK | Postupak GOTOVO u README backupa. Potpuno nov koren poverenja NE POSTOJI, odlučuje samo vlasnik. |
| Pin korena u POS gateway i hotel hub: goli oblik `{issued_at, keys}` iz `GET /v1/keys` (polja `payload.issued_at` i `payload.keys`), uz adresu `https://admin.ald1n.com` | TIM gradi, VLASNIK odobrava | NE POSTOJI (pin nije napravljen). Provereno u kodu 2026-12-23: POS gateway `parseRootKeySet` prima i goli oblik i potpisanu omotnicu (`apps/site-gateway/src/licensing/licence-manager.ts:116-143`), ali omotnicu samo dok je skup potpisan ključem koji je u njemu otvoren; posle prve rotacije najnoviji skup potpisuje stari ključ sa `active_until`, pa ga `acceptKeySet` odbija (`@platform/licensing` `keyset.ts:115-116`, pročitano, ne pokrenuto). Zato za POS uvek goli oblik. Ono što gateway PRIMA od centra (`keySet` pri aktivaciji, `keySets` iz `?since=`) mora biti potpisana omotnica, goli oblik se odbija (`keyset.ts:105`). Hotel hub i hotel API primaju i omotnicu posle rotacije. Gateway šeta lanac sa `?since=` (`licence-manager.ts:528-556`), hub isto (`apps/hotel-hub/src/licensing/central-admin.client.ts:290-301`). |

## 5. Okruženje (imena promenljivih, bez vrednosti)

Postavljena a prazna promenljiva zaustavlja start. Neiskorišćenu promenljivu izostaviti ili ostaviti zakomentarisanu. `app.env` čitaju `admin-api` i `admin-worker`, `prod.env` čita samo `docker compose`.

| Promenljiva | Vrednost u prvom restoranu | Šta radi |
| --- | --- | --- |
| `TRUST_PROXY` | iz `docker-compose.yml`, lista tačnih adresa cloudflared-a i admin-weba | Kome API veruje za adresu klijenta. Uz `TRUST_CF_CONNECTING_IP=true` broj skokova ili mreža šira od `/32` zaustavlja start. |
| `TRUST_CF_CONNECTING_IP` | `true`, iz `docker-compose.yml` | API čita pravu adresu iz `CF-Connecting-IP`, ali samo od pouzdanog sagovornika. |
| `BILLING_EUR_CASH` | nije postavljen | Samo tačna vrednost `true` dozvoljava uplatu u evrima. Čeka pitanje 1. |
| `BILLING_AUTO_INVOICE` | `false` | `true` bi izdao fakturu za svaku podobnu pretplatu odjednom, a brojevi se ne vraćaju. Vlasnik uključuje pismeno. |
| `BILLING_SEF_MODE`, `SEF_PROVIDER` | `off`, `noop` | SEF adapter ne postoji. |
| `INVOICE_PDF_PROVIDER` | `noop` | Postoji samo `noop`. |
| `MAIL_PROVIDER` | `noop` | Pravi mailer ne postoji. Mejlovi faktura i podsetnika završe `failed`, pozivnica vlasniku restorana prikazuje se na stranici pretplate. |
| `BILLING_SELLER_NAME`, `_PIB`, `_MB`, `_ADDRESS`, `_ACCOUNT` | sve pet ili nijedna | Pola kompleta zaustavlja start. Bez njih ručno izdavanje faktura vraća `422 seller_not_configured`. |
| `BILLING_SELLER_VAT_STATUS`, `BILLING_VAT_RATE_BP`, `BILLING_VAT_NOTE` | od računovođe | Neobveznik ili stopa 0 traži tekst u `BILLING_VAT_NOTE`. |
| `BILLING_PAYMENT_CODE` | podrazumevana `221` | Predlog dok računovođa ne potvrdi. |
| `ALERT_PROVIDER`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | `telegram`, tajne samo na serveru | Redovi su u `app.env.example`, vrednosti popunjava vlasnik PRE prvog starta. `noop`, nepostavljen ili drugi provajder, kao i prazan ili pogrešno oblikovan token ili chat id, zaustavljaju API i worker. Povratak nikad nije `noop`. |
| `ALERT_STALE_LICENSE_HOURS`, `ALERT_REPEAT_HOURS`, `STUCK_OUTBOX_AFTER_ATTEMPTS`, `ALERT_EXPIRY_DAYS` | podrazumevane (48, 24, 10, 7) | Prag tihe instalacije, razmak ponavljanja, prag zaglavljenog događaja i broj dana pre isteka pretplate. |
| `ALERT_RETRY_MAX_MINUTES`, `HEARTBEAT_PING_URL`, `HEARTBEAT_PING_INTERVAL_SECONDS` | podrazumevano 60; ping URL postavlja vlasnik (tajna, mod 600), interval 300 | Najveći razmak ponovnog slanja odustalog alarma (1 do 1440). Adresa za ping otkucaja workera (bez nje se ništa ne šalje) i njen interval (60 do 3600 s). Kapija ih ne proverava. |
| `DATABASE_URL`, `SIGNING_KEYS_DIR` | iz `docker-compose.yml` | Obavezne. `SIGNING_KEYS_DIR` je apsolutna putanja, ista u API-ju i workeru. |
| `POSTGRES_PASSWORD`, `IMAGE_TAG`, `APP_ENV_FILE`, `TUNNEL_TOKEN` | u `prod.env` | `POSTGRES_PASSWORD` mora biti hex, znakovi `@ / :` kvare `DATABASE_URL`. |
| `THROTTLE_MULTIPLIER`, `ADMIN_WEB_INSECURE_COOKIES` | nikad | Samo za testove i staging. Prvi olabavljuje sva ograničenja, drugi skida `Secure` sa kolačića. |
| `ADMIN_DEPLOY_ENV` | `production`, iz `docker-compose.yml` | Produkciona kapija: sa `NODE_ENV=production` `admin-api`, `admin-worker`, korak migracije i `admin-web` odbijaju start (sa svim problemima odjednom, poruka navodi samo ime promenljive) kad nađu razvojnu ili test vrednost: `DATABASE_URL` (podrazumevana ili kratka lozinka, korisnik `postgres`, lokalni domaćin baze (`localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`, unix soket; računa se stvarna vrednost kakvu daje `pg-connection-string` (poslednji parametar pobeđuje, `?database=` se ne čita, `hostaddr`, `socket:` i adresa bez `postgres://` se odbijaju), a prazan domaćin uzima `PGHOST`, pa `localhost`), baza `*_test`; isto važi za korisnika, lozinku i bazu iz upita ili iz `PGUSER`, `PGPASSWORD` i `PGDATABASE`), `SIGNING_KEYS_DIR` (putanja diska ili `keys-test`), `THROTTLE_MULTIPLIER`, `ADMIN_WEB_INSECURE_COOKIES`, `BILLING_EUR_CASH=true`, `TRUST_PROXY` i `TRUSTED_PROXY_ADDRESSES` (broj skokova ili mreža), `TRUST_CF_CONNECTING_IP` bez `TRUST_PROXY`, `ALERT_PROVIDER` koji nije `telegram` (i `noop`, i prazan, i nepostavljen), prazan ili pogrešno oblikovan `TELEGRAM_BOT_TOKEN` ili `TELEGRAM_CHAT_ID` uz `telegram`, `ADMIN_API_URL` (nedostaje ili `localhost`), `DEMO_ADMIN_TOKEN` kraći od 32 znaka. Compose ga postavlja iznad `app.env`; samo vrednost `staging` (staging compose) preskače proveru. Kod: `apps/admin-api/src/production-gate.ts`, `apps/admin-web/server.js`. |

Uslovi produkcione kapije (`apps/admin-api/src/production-gate.ts`, `apps/admin-web/server.js`). Sa `NODE_ENV=production` start se odbija, uz sve probleme odjednom i samo imena promenljivih u poruci, ako:

- `POSTGRES_PASSWORD` (lozinka u `DATABASE_URL`) ima manje od 16 znakova; kod traži najmanje 16, a uputstvo generiše 48 heksadecimalnih znakova;
- `DATABASE_URL` ima korisnika `postgres`, lokalnog domaćina baze (`localhost`, `127.0.0.1`, `[::1]`, soket, ili domaćin iz `?host=` odnosno `PGHOST`), ime baze koje se završava na `_test`, ili nije ispravan URL;
- `SIGNING_KEYS_DIR` je putanja sa oznakom diska (razvojna, kao `D:/...`) ili sadrži `keys-test`;
- `THROTTLE_MULTIPLIER` ili `ADMIN_WEB_INSECURE_COOKIES` su postavljeni (prvi samo uz vrednost različitu od `1`), ili je `BILLING_EUR_CASH` jednak `true`;
- `TRUST_PROXY` ili `TRUSTED_PROXY_ADDRESSES` nisu lista tačnih adresa (broj skokova ili mreža šira od `/32` odnosno `/128`), ili je `TRUST_CF_CONNECTING_IP` jednak `true` bez `TRUST_PROXY`;
- `ALERT_PROVIDER` nije `telegram` (`noop`, prazan, nepostavljen ili drugi provajder);
- `ALERT_PROVIDER` je `telegram`, a `TELEGRAM_BOT_TOKEN` (oblik `<cifre>:<tajna>`) ili `TELEGRAM_CHAT_ID` (ceo broj) je prazan ili pogrešno oblikovan;
- `ADMIN_API_URL` nije postavljen ili pokazuje na `localhost`; `DEMO_ADMIN_TOKEN`, ako je postavljen, ima manje od 32 znaka.

`ADMIN_DEPLOY_ENV` mora biti postavljen u compose-u: `production` u `infra/production/docker-compose.yml` (iznad `app.env`, za `admin-api`, `admin-worker` i `admin-web`), `staging` u `infra/staging/docker-compose.yml`. Samo `staging` preskače proveru, pa se u `app.env` ne postavlja. Test `production-gate-wiring.spec.ts` obara izmenu ako se poziv kapije ili ovaj pin obriše.

Stanje: primeri `app.env.example` i `prod.env.example` GOTOVO (PR #83). Popunjavanje na serveru ČEKA VLASNIKA.

## 6. Telegram alarmi

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Bot kod `@BotFather`, token i chat id upisani u `app.env` na serveru (mod 600), PRE prvog starta produkcije (bez njih API i worker ne startuju) | VLASNIK | ČEKA VLASNIKA ([runbooks/telegram-alert-bot.md](runbooks/telegram-alert-bot.md), koraci 1 do 3). |
| Probni alarm: `POST /admin/v1/alerts/test`, samo vlasnik, jednom u minuti, iz konzole admin-web stranice | VLASNIK | Endpoint GOTOVO, PR #81 i #85. Živa isporuka na Telegram nikad nije probana. |
| Alarmi workera, zaglavljenog outbox-a i tihe instalacije (`ALERT_STALE_LICENSE_HOURS`) | TIM | GOTOVO, PR #78 i raniji. |
| Alarm za pretplatu koja uskoro ističe (`ALERT_EXPIRY_DAYS`, jedna poruka po periodu) | TIM | GOTOVO u kodu, hosted CI je dokaz. Živa isporuka nije probana. |
| Pravi test: zaustaviti `admin-worker` oko 4 minuta, pa ga pokrenuti. Očekuje se jedna poruka da worker ćuti i jedno "Oporavljeno" | TIM | NE POSTOJI, čeka produkciju. Obavezno pre prvog restorana. |
| Pi-hole: `api.telegram.org` i `*.argotunnel.com` na whitelist. TIM uporedi `Resolve-DnsName <host> -Server 192.168.1.199` sa `-Server 1.1.1.1` i javi tačne domene, ništa ne menja sam | VLASNIK | ČEKA VLASNIKA. Nepotvrđeno. |
| Alarm za neuspeo backup: `backup.sh` šalje poruku ako su token i chat id u `backup.env` | TIM | GOTOVO u skripti, PR #84. Nikad probano. Prvi put se proba jednim pokretanjem sa pogrešnim `PG_CONTAINER`. |
| Alarm kad se backup uopšte ne pokrene, i spoljna provera kad NAS padne | TIM piše, VLASNIK nalog | GOTOVO u kodu: backup vidi red "Mrtvački prekidač" u odeljku 7 (PR #121), NAS pokriva otkucaj workera u odeljku 11 (PR #119). Čeka vlasnika da napravi provere na servisu. |
| Dnevnik odbijenih zahteva: 4xx odgovori ulaze u log kao jedan WARN red | TIM | GOTOVO, PR #93 i #94. |
| Produkciona kapija odbija `ALERT_PROVIDER=noop` (kao i prazan, nepostavljen ili drugi provajder) i prazan ili pogrešno oblikovan `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID`, pa zaboravljen red u `app.env` ne može da znači produkciju bez alarma. Povratak nikad nije `noop` | TIM | GOTOVO, PR #117. U produkciji (`ADMIN_DEPLOY_ENV=production`) `admin-api`, `admin-worker` i `admin-web` odbijaju start ako `ALERT_PROVIDER` nije `telegram` ili ako `TELEGRAM_BOT_TOKEN` ili `TELEGRAM_CHAT_ID` nedostaje ili je pogrešno oblikovan. Opis kapije je u odeljku 5. |

## 7. Backup

Dve šifrovane kopije (age), svaka za svog primaoca: baza i `keys` volume. Vidi [infra/production/backup/README.md](../infra/production/backup/README.md).

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Skripte `backup.sh`, `restore-test.sh`, `restore-test-keys.sh`, `lib.sh` i `test.sh` | TIM | GOTOVO, PR #84. |
| Dva age para ključeva na računaru vlasnika (`age-keygen` dva puta). Na NAS idu samo javni `age1...` redovi. Privatni ključevi idu u menadžer lozinki i nikad na NAS, Drive, repo ni u čet | VLASNIK | ČEKA VLASNIKA. |
| Binarni `age` na NAS-u (DSM ga nema), `rclone` sa `gdrive` remote-om, OAuth ekran "In production" (u "Testing" token ističe za 7 dana), `rclone` konfiguracija samo na serveru | VLASNIK | ČEKA VLASNIKA. Nepotvrđeno na DSM-u. |
| `backup.env` (mod 600): imena kontejnera iz `docker ps`, `RCLONE_REMOTE` sa dvotačkom, putanje do dva recipient fajla | VLASNIK | ČEKA VLASNIKA. Imena kontejnera nepotvrđena. |
| Skripte kopirane kao root u `/opt/admin-backup`, sudoers linija koja imenuje tačne skripte (nikad pravilo za `env`), cron ili DSM Task Scheduler u 02:30 sa `sh /opt/admin-backup/backup.sh` | VLASNIK | ČEKA VLASNIKA. Postupak (kopija u `/opt/admin-backup`, sudoers, raspored) je u README backupa u `master`-u (PR #84, #92 i #96 su spojeni). Na NAS-u nije izveden. |
| Prvi `BACKUP OK`, pa `daily/` i `keys/daily/` na Drive-u sa `.age` i `.sha256` | TIM | NE POSTOJI. Radi se odmah posle prvog ključa. |
| Dokaz u CI-ju da licenca potpisana pre backupa i skup ključeva važe i posle restora (`apps/admin-api/test/backup-restore-proof.e2e-spec.ts`): ključevi kroz tar tok u prazan folder, baza u praznu bazu, stara licenca i lanac skupa se proveravaju, vraćeni ključevi potpisuju novu licencu i novu rotaciju, a restore bez ključa, sa praznim folderom, sa tuđim ključem ili bez `key_set` pada | TIM | GOTOVO, PR #105. Radi u postojećem jobu `Typecheck and tests`. Varijanta sa `pg_dump` i `pg_restore` se glasno preskače kad nema klijenta iste glavne verzije; `REQUIRE_PG_DUMP=1` je pretvara u grešku, a `ci.yml` ga ne postavlja (nepotvrđeno: da li CI mašina ima klijent verzije 16). Ne pokriva age, Drive ni NAS. |
| `backup.sh` odbija dump bez podataka tabele `key_set` (bez nje povraćaj nema lanac ključeva), uz test i mutant u `test.sh` | TIM | GOTOVO, PR #106. |
| Mrtvački prekidač za backup: opcioni `PING_URL` u `backup.sh`, ping na kraju `BACKUP OK`, period 1 dan, grace 6 h, alarm na Telegram i mejl servisa. Nalog na servisu i URL su vlasnikovi | TIM piše, VLASNIK nalog | GOTOVO u kodu, PR #121 (zamenjuje red "Alarm kad se backup uopšte ne pokrene" iz odeljka 6). Ostaje vlasniku: napraviti proveru na servisu, upisati `PING_URL` u `backup.env` (mod 600) i potvrditi prvi pravi ping (zeleno u servisu), pa jednom pogrešan `PG_CONTAINER` da se vidi `/fail`. Nikad probano na NAS-u. |
| Probni restore baze i ključeva, jednom, sa merenjem vremena. Vlasnik pokreće sa SVOG računara, privatni ključ kroz ssh na stdin (`AGE_IDENTITY=-`), nikad kao fajl na NAS-u, u repou ni u četu. Posebno za bazu (`restore-test.sh`, identity baze) i za ključeve (`restore-test-keys.sh`, identity ključeva, `EXPECTED_KEY_ID` iz `GET /v1/keys`). `restore-test-keys.sh` proverava samo da `<key_id>.pem` postoji u arhivi, ne i sadržaj | VLASNIK | ČEKA VLASNIKA. TIM ne dobija privatne ključeve. Zapisati vreme oporavka. Gotove komande i očekivani ispis: [owner/go-live-komande-vlasnika.md](owner/go-live-komande-vlasnika.md), odeljak 1. |
| Stvarni prolazi vlasnika: provera `age` i `rclone` na NAS-u, prvi `BACKUP OK`, oba restore testa sa merenjem vremena, probna Telegram poruka, Pi-hole provera i test zaustavljenog workera (odeljci 4, 6 i 7 ove liste) | VLASNIK | ČEKA VLASNIKA. Komande i očekivani ispis: [owner/go-live-komande-vlasnika.md](owner/go-live-komande-vlasnika.md), odeljak 1. |
| Proba rotacije i opoziva na stagingu sa potrošačem (POS gateway) i merenjem vremena od opoziva do nove licence | VLASNIK | ČEKA VLASNIKA. Koraci: [owner/go-live-komande-vlasnika.md](owner/go-live-komande-vlasnika.md), odeljak 2. |
| Oznaka T-013 u POS planu licenciranja (stavka B4 u `management/LICENSING-100.md` POS repoa) znači probu opoziva i rotacije potpisnog ključa na živom gatewayu i hubu, uključujući istek bez mreže. Koraci rotacije: [runbooks/signing-key-rotation.md](runbooks/signing-key-rotation.md); vežba sa merenjem: [runbooks/rotation-revoke-drill.md](runbooks/rotation-revoke-drill.md) | VLASNIK uz TIM | ČEKA VLASNIKA. Nikad nije izvedena na živom gatewayu i hubu. |
| Backup odmah posle prvog ključa i posle svake rotacije, pa `restore-test-keys.sh` sa novim `key_id`; podsetnik za godišnju rotaciju | VLASNIK | ČEKA VLASNIKA. Komande i očekivani ispis: [owner/go-live-komande-vlasnika.md](owner/go-live-komande-vlasnika.md), odeljak 3. |
| Restore na živim podacima: privremeni API nad vraćenim podacima, `GET /v1/keys` jednak živom, prijava sa TOTP-om (plan, sekcija 7) | VLASNIK | ČEKA VLASNIKA. Testovi skripti ovo ne dokazuju. CI dokaz iznad pokriva potpisivanje i proveru, ne HTTP sloj ni prijavu. |
| CI job `backup-scripts` | VLASNIK | NE POSTOJI. TIM ne sme da menja `.github/workflows`, tekst joba je u README backupa. |

## 8. Probni krug na stagingu

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Krug: aktivacija, `GET /v1/license`, heartbeat, suspenzija sa tenantom Test KDS (POS gasi KDS rute), reaktivacija, istek van grace perioda i zaključavanje. Poredi se sa [license-state-matrix.md](license-state-matrix.md) | VLASNIK uz TIM | ČEKA VLASNIKA. Test KDS tenant se u ovom repou pominje samo u planu faze 2, a u POS repou se ne pojavljuje (pretraga "Test KDS" bez pogodaka), pa nije potvrđen. |
| Isti koraci jednom na produkciji sa test klijentom (`TEST go-live`), jer klijent se ne može obrisati | TIM | NE POSTOJI. |
| Zaključavanje po ugovoru: proizvod `pos` ima `expiry_mode` `hard_lock`. Istekla licenca van grace perioda ne daje module. Svežina licence: `GET /v1/license` ponovo potpisuje licencu stariju od sat vremena sa istim rokom | TIM | GOTOVO, PR #90 i #91. Nepotvrđeno: kako POS prikazuje zaključavanje, to je u POS repou. |

## 9. Računovođa: pitanja 1 do 13

Pitanja su u [owner/questions-for-accountant.md](owner/questions-for-accountant.md). Odgovori su prazni, pa sva stoje na ČEKA VLASNIKA. Dok ih nema, fakturisanje ostaje isključeno kako je u odeljku 5.

| Pitanja | Šta blokiraju |
| --- | --- |
| 4 (podaci prodavca), 5 (PDV), 6 (poziv na broj i šifra plaćanja) | Prvu fakturu. Bez njih `BILLING_SELLER_*` ostaje prazan i ručno izdavanje vraća `422`. |
| 2 (automatsko izdavanje) | Uključivanje `BILLING_AUTO_INVOICE`. Prva faktura se može izdati ručno. |
| 1 (gotovina u evrima) | Uključivanje `BILLING_EUR_CASH`. |
| 3 (SEF) | Slanje u SEF. Adapter ne postoji. |
| 7 (preplata), 8 (opomene) | Ništa za prvi restoran. Pitanje 8 odlučuje kad se uključuje pravi mailer. |
| 9 do 11 (hotel) | Samo hotel. |
| 12 i 13 (dva PDV modela, prodaja bez potvrđenog fiskalnog računa) | Ne blokiraju licenciranje u Centralnom adminu. Menjaju ponašanje POS-a pri fiskalizaciji, pa ih vlasnik pročita pre nego što restoran počne da prodaje. Proveriti u POS repou. |

Prva faktura ne mora da bude pre prvog restorana. Koraci 6 i 7 u [go-live.md](go-live.md) aktiviraju instalaciju na pretplati `trial`, bez izdate fakture.

## 10. Prvi restoran: povezivanje POS deteta

| Stavka | Ko | Stanje |
| --- | --- | --- |
| Proizvod `pos` na stranici Proizvodi: `hard_lock`, isporuka `hosted` i `on_prem`, podrazumevani zakup i grace | VLASNIK | ČEKA VLASNIKA. |
| Dva servisna tokena na stranici proizvoda: `hosted_service` i `product_publisher`, svaki sa svežim TOTP kodom. Token se prikazuje jednom i ide samo u okruženje POS servera. Opoziv: `DELETE /admin/v1/products/:productId/service-tokens/:tokenId` | VLASNIK | ČEKA VLASNIKA. Imena promenljivih potvrđena u POS kodu (isti kod na stagingu i produkciji): `hosted_service` token ide u `CENTRAL_ADMIN_SERVICE_TOKEN` uz `CENTRAL_ADMIN_URL` (`apps/cloud-api/src/modules/parent-link/parent-link.config.ts:4-5`), `product_publisher` token se daje samo skripti `publish:manifest` kao `CENTRAL_ADMIN_PUBLISHER_TOKEN` (`apps/cloud-api/src/scripts/publish-manifest.ts:8,32`) i ne stoji trajno u okruženju servera. Hotel: `HOTEL_PUBLISHER_TOKEN` (`scripts/publish-manifest.mjs`), hub `HUB_CENTRAL_ADMIN_TOKEN` (`apps/hotel-hub/src/licensing/central-admin.client.ts:170`). Produkcioni POS cloud-api odbija `CENTRAL_ADMIN_ALLOW_INSECURE=1` (`parent-link.config.ts:25-33`), adresa mora biti https. |
| POS objavljuje manifest sa `product_publisher` tokenom (verzija mora da raste). Plan sa modulima i limitima | TIM (proizvod), VLASNIK (plan) | ČEKA VLASNIKA. |
| Pravi klijent, pretplata, "Nova instalacija", aktivacioni kod se prikazuje jednom i predaje se lično | VLASNIK | ČEKA VLASNIKA. |
| Pozivnica za vlasnika restorana (`owner-invite`): važi 72 sata, prikazuje se na stranici pretplate, ne šalje se mejlom jer je `MAIL_PROVIDER=noop`. POS je preuzima kroz `hosted_service` token | VLASNIK | GOTOVO u kodu, ČEKA VLASNIKA za prvu pozivnicu. |
| Provera: instalacija `active`, `POST /v1/licenses/check` sa `hosted_service` tokenom i svežim `nonce`, `signed.key_id` jednak aktivnom ključu | TIM | NE POSTOJI. |
| Hotel hub | VLASNIK | Posle prvog restorana, vidi odeljak "Šta može posle". |

Ekran po ekran za ove korake (klijent, pretplata, aktivacioni kod, produženje, suspenzija, opoziv, česte greške): [owner/prva-licenca-korak-po-korak.md](owner/prva-licenca-korak-po-korak.md).

## 11. Monitoring i zdravlje

| Stavka | Ko | Stanje |
| --- | --- | --- |
| `GET /health` (baza) i `GET /health/worker` (otkucaj ne stariji od 180 s). Oba su interna, tunel ih ne izlaže | TIM | GOTOVO. Posle starta `/health/worker` je oko tri minuta 503, to je normalno. |
| Pregled posle izdanja: `/v1/keys` 200, pet kontejnera gore, `docker logs admin-worker` bez `Job ... failed` i `signing_key_unavailable`, outbox bez zaglavljenih | TIM | GOTOVO kao postupak. |
| Spoljna provera dostupnosti | VLASNIK | ČEKA VLASNIKA, otvorena odluka 4 (izbor servisa). Monitor 2 iz [runbooks/external-monitoring.md](runbooks/external-monitoring.md) je uptime proba na javnom `GET /v1/keys`, bez koda. |
| Otkucaj workera ka spoljnom servisu i spoljna provera javnog `GET /v1/keys` (200 dok je API živ). Pokriva pad API-ja, workera i NAS-a zajedno, što interni alarmi ne mogu | TIM piše, VLASNIK nalog i URL | GOTOVO u kodu, PR #119: worker šalje ping na `HEARTBEAT_PING_URL` samo dok je zdrav, a `admin-worker` je dobio mrežu `egress`, pa i Telegram alarmi iz workera mogu da izađu sa NAS-a. Ostaje vlasniku: napraviti dva monitora na servisu (otkucaj workera: period 5 min, grace 10 min; uptime proba na `GET /v1/keys`), upisati `HEARTBEAT_PING_URL` u `app.env`, dozvoliti `api.telegram.org` i domen monitora u Pi-hole-u i potvrditi da servis javlja "up". Nikad probano na NAS-u ([runbooks/external-monitoring.md](runbooks/external-monitoring.md)). |
| Alarmi koji odustaju posle 5 neuspešnih slanja ponovo se bude kad slanje opet radi | TIM | GOTOVO, PR #120. Posle 5 neuspeha upozorenje se ne napušta: novi pokušaji posle 15, 30 i 60 min, pa na svakih `ALERT_RETRY_MAX_MINUTES` (podrazumevano 60). Kad poruka konačno prođe, stiže jedna napomena "Alarm kasni" po prolazu, a odustalo "Oporavljeno" se takođe ponavlja dok ne prođe. Ručno brisanje stanja iz [alerts.md](alerts.md) više nije potrebno, samo ubrzava. |

## Licenciranje: stanje stavki A1 do A14 (2026-12-28)

Spisak je u POS repou (`management/LICENSING-100.md`); ovde je samo ono što se tiče Centralnog admina.

| Stavka | Stanje |
| --- | --- |
| A4 Opoziv ključa dugmetom | GOTOVO, PR #148 i #149. |
| A5 Oporavak TOTP-a | GOTOVO, komanda `reset-totp.js` na serveru, PR #154. Nema HTTP rute, odluka orkestratora. Nije probano na produkciji. |
| A7 Testovi matrice (clock_rollback, rotacija po stanjima, više instalacija, sweep isteka) | GOTOVO, PR #146 i #150, dopunjeno u #163, #167, #173, #176; istekla pa plaćena kroz pravu uplatu i heartbeat posle uplate u #183 (T47, T33). |
| A13 Aktivacija ponovljiva posle izgubljenog odgovora | GOTOVO, PR #152 i #153 (ponovljeni zahtev važi 72 sata). |
| A3 Provera licence preko cloud-api bez interneta | NE GRADI SE, odluka orkestratora. Vraća se ako cloud-api ikad stoji u lokalu. |
| A6 Spoljni ping kad se backup ne pokrene | ČEKA VLASNIKA (nalog na servisu i `PING_URL`). Kod je gotov, PR #119 i #121. |
| Alarm "backup stariji od 26 h" | GOTOVO u kodu, PR #158; produkcija ga nema dok se ne uradi deploy. |
| Opozvan ključ ne drži licencu do workera | GOTOVO, PR #166. Živa proba (T-013) čeka vlasnika. |
| Adresa u auditu | Prijava, TOTP zaključavanje i opoziv ključa upisuju adresu; poslednja dva dodaje PR #184. Prava adresa iza tunela proverava se u `/audit` posle prve izmene. |

Šta čeka vlasnika: nalog za ping servis (A6), TOTP kodovi za probu rotacije, drugi uređaj ili drugi owner nalog, potpis za Setup.exe, Sandbox test, računovođa (pitanja 1 do 13), DSM raspored za staging backup, Pi-hole whitelist.

Šta traži novi deploy u odnosu na staging iz 2026-12-17 (`a184614`, migracije do 0018): migracije 0019 `credit_note_sef_retry`, 0020 `worker_heartbeat`, 0021 `alert_state`, 0022 `api_key`, 0023 `subscription_discount`, 0024 `totp_lockout`, 0025 `api_key_totp_failures`, 0026 `api_key_permissions`. Zato pre deploya backup baze i ključeva, pa tek onda `IMAGE_TAG`. Trenutni sha na stagingu i na produkciji nije u repou, pa tačan spisak "na stagingu, ne u produkciji" daje onaj ko je radio deploy (chat 13).

## Bez čega prvi restoran ne sme

1. Slika izgrađena iz `git archive` stabla i prvi uspešan start na NAS-u (TIM, uz odluku vlasnika gde se gradi).
2. Tunel sa pravilom `^/v1/` (bez Cloudflare Access-a, odluka vlasnika), proveren sa tri `curl` provere (VLASNIK, TIM).
3. Prvi operater sa TOTP-om u Google Authenticator-u i drugi uređaj ili drugi vlasnik-operater (VLASNIK).
4. Prvi potpisni ključ koji rotira vlasnik sa TOTP-om (VLASNIK).
5. Prvi `BACKUP OK`, oba restore testa i vreme oporavka. Vlasnik mora da napravi dva age para i podesi `rclone` (VLASNIK, TIM).
6. Telegram proba: probni alarm, pa pravi test sa zaustavljenim workerom (VLASNIK, TIM).
7. Pin korena u POS gateway i produkciona adresa u POS build-u (TIM, VLASNIK odobrava).
8. Probni krug na stagingu i jednom na produkciji sa test klijentom (VLASNIK, TIM).
9. Fakturisanje isključeno kako piše u odeljku 5. Svaka vrednost iz tog odeljka mora da se poklapa sa `app.env` red po red (TIM).

## Šta može posle

Prva faktura i računovođini odgovori na pitanja 1 do 8. Fakturu za prvi restoran izdaje vlasnik ručno kad `BILLING_SELLER_*` bude konačan.

`BILLING_AUTO_INVOICE`, `BILLING_EUR_CASH`, SEF, pravi mailer i PDF računa.

Hotel hub i pitanja 9 do 11 ([go-live.md, korak 9](go-live.md#step-9-hotel-hub); aktivacija i produženje: [owner/prva-licenca-korak-po-korak.md](owner/prva-licenca-korak-po-korak.md)).

Ponovno izdavanje aktivacionog koda, zamena opozvane instalacije i prikaz revizije koju gateway drži: predlozi i odluke u [proposals/ekran-nalazi-1-6-9.md](proposals/ekran-nalazi-1-6-9.md).

Alarm za tihe instalacije već radi kroz aplikaciju. Alarm kad se backup ne pokrene (PR #121) i otkucaj workera (PR #119) su u kodu; ostaje vlasnikov nalog na servisu i spoljna provera dostupnosti.

HSTS na 31536000 posle sedam mirnih dana. CI job za skripte backupa.

Druga replika `admin-api` nikad, brojači ograničenja su u memoriji.

Polje `reason` (`cancelled` ili `never_subscribed`) uz nepromenjen `status` u odgovoru provere licence. Danas hosted provera vraća `none` i za otkazanu i za nikad pretplaćenu, pa POS cloud-api otkazanom kupcu pokaže `no_entitlement`. Korist je samo tekst poruke. Polje mora u potpisani payload, jer deca ignorišu nepotpisana polja, pa traži izmenu kita `@platform/licensing` pre izmene u Centralnom adminu. Odluka orkestratora: ne sada. Detalji su u F6 u [license-state-matrix.md](license-state-matrix.md).

## Šta ova lista nije mogla da potvrdi

Sve što zavisi od Cloudflare-a (nazivi menija, regularni izraz u putanji tunela, `Host` zaglavlje, `X-Forwarded-For`, WAF pragovi), rad skripti na DSM-u (`age`, `rclone`, `sudo`, imena kontejnera), stvarna isporuka Telegram poruka kroz Pi-hole, prikaz zaključavanja na kasi i postojanje tenanta Test KDS (reč "Test KDS" se ne pojavljuje u POS repou). Omotnica skupa, `?since=` i imena promenljivih tokena su sada pročitana u kodu POS-a i hotela (vidi red "Pin korena" u odeljku 4 i odeljak 10), ali nisu pokrenuta: čitani su `master` POS repoa i `origin/master` hotel repoa, a paket `@platform/licensing` je pročitan iz Platform Kit `master`-a, dok gateway pinuje 0.3.0 (razlika nije proverena). PR #84, #92 i #96 su spojeni u `master` (proveri `git log origin/master`).
