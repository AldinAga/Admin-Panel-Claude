# Adresa Centralnog admina: gde se upisuje i kako se menja

Spisak svih mesta gde se pominje adresa Centralnog admina (produkcija `https://admin.ald1n.com`, staging `http://192.168.1.199:3100` za UI i `http://192.168.1.199:4100` za API) i šta treba uraditi kad se adresa promeni.

Stanje: spisak je sastavljen pretragom celog repoa (`apps/`, `infra/`, `docs/`, `scripts/`, `.github/`, `.env*`, `openapi`, `README.md`) po izrazima `admin.ald1n.com`, `ald1n.com`, `4100`, `3100`, `192.168.1.`, `CENTRAL_ADMIN`, `PUBLIC_`, `BASE_URL`, `API_URL`, `ORIGIN`, `CORS`, `COOKIE`, `issuer`, `audience`, `HUB_`. Brojevi redova važe za `origin/master` na dan pisanja (22.12.2026) i pomeraju se kad se fajlovi menjaju.

Oznaka "provera: nepotvrđeno" znači da se tvrdnja ne može potvrditi iz ovog repoa. Takva mesta su sabrana na kraju.

## Kratak odgovor

Adresa se ne upisuje ni u jednu aplikaciju u ovom repou. Pretraga nije našla promenljivu za javnu adresu, `CORS` podešavanje, `issuer` ni `audience` u kodu `admin-api`, `admin-web` i `admin-worker`.

- Javno ime `admin.ald1n.com` postoji na dva mesta van koda: Cloudflare Tunnel (public hostname) i DNS (CNAME koji pravi tunel). Cloudflare Access ne postoji (odluka vlasnika 2026-12-23).
- Licenca ne nosi adresu. Polja licence koja ovaj repo kopira u potpis su `type`, `client_id`, `product`, `installation_id`, `subscription_status`, `modules`, `limits`, `expiry_mode`, `claims` (`apps/admin-api/src/licenses/license-issuer.ts:24`), uz datume. Adrese nema.
- Adresu moraju da znaju klijenti: POS gateway, hotelski hub i hotelski API. Njihov kod nije u ovom repou. Ta mesta su navedena kao "spoljno".

## 1. Mesta u ovom repou

Kolona "Menja se" kaže da li se to mesto dira kad se adresa promeni. "Ne" znači da vrednost ostaje ista ili da je to samo primer.

### 1.1 Mesta koja nose pravu adresu ili je biraju

| # | Fajl:linija | Šta tu znači | Tajna | Menja se |
|---|---|---|---|---|
| 1 | `infra/production/docker-compose.yml:109-111` | Komentar o pravilima tunela: `^/v1/` na `http://admin-api:4100`, ostalo na `http://admin-web:3100`. Pravila žive u Cloudflare nalogu, ne u fajlu. | ne | Samo komentar, i to ako se menjaju portovi. Hostname se menja u Cloudflare-u (tačka 4.1). |
| 2 | `infra/production/prod.env.example:10`, `docker-compose.yml:119` | `TUNNEL_TOKEN`: token tunela `admin-prod`. Tunel je vezan za nalog, ne za ime. | **da** | Ne, ako se menja samo ime. Menja se samo ako se pravi novi tunel. |
| 3 | `infra/staging/docker-compose.yml:63`, `:88` | Staging objavljuje portove `4100:4100` i `3100:3100` na NAS-u. Adresa staginga je adresa NAS-a plus port. | ne | Samo ako se menjaju portovi. Promena IP-a NAS-a ne dira ovaj fajl. |
| 4 | `infra/staging/deploy.sh:23` | `NAS="claude-ci@192.168.1.199"`: SSH cilj deploya. To je adresa NAS-a, ne Centralnog admina. | ne | Samo ako se menja IP NAS-a. |
| 5 | `infra/staging/deploy.sh:95` | Završna poruka deploya ispisuje `API http://192.168.1.199:4100, web http://192.168.1.199:3100`. Samo ispis. | ne | Samo ako se menja IP NAS-a ili port (rebuild nije potreban, skripta se ne pakuje u sliku). |
| 6 | `scripts/staging-seed-licenses.mjs:55-58` | Zaštita seed skripte: odbija svaki host koji se završava na `ald1n.com` ili sadrži `prod`, i prihvata samo `192.168.1.199` ili jedan host iz `STAGING_ALLOWED_HOST`. | ne | **Da**, ako se menja IP staginga: ili se postavi `STAGING_ALLOWED_HOST` (bez izmene koda), ili se menja linija 58 i probe na linijama 66-111 istog fajla. Zaštita od `ald1n.com` ostaje. |
| 7 | `docs/staging-license-seed.md:27`, `:30` | Opis `STAGING_API_URL` (primer `http://192.168.1.199:4100`) i `STAGING_ALLOWED_HOST`. | ne | Primer u dokumentu, ako se menja IP staginga. |
| 8 | `apps/admin-web/lib/bff.ts:13` | `ADMIN_API_URL` sa podrazumevanom vrednošću `http://localhost:4100`. To je interna adresa admin-api za BFF, ne javna. | ne | Ne. U kompozu je `http://admin-api:4100` (produkcija, `docker-compose.yml:87`) i `http://admin-api-claude:4100` (staging, `docker-compose.yml:78`). Menja se samo ako se menja ime servisa ili port. |
| 9 | `apps/admin-web/lib/bff.ts:125-127` | CSRF provera upoređuje host iz `Origin` zaglavlja sa `Host` zaglavljem zahteva. Nijedan host nije upisan u kod. | ne | Ne. Radi sa bilo kojim imenom, ako proksi prosleđuje originalni `Host`. Provera: nepotvrđeno da Cloudflare Tunnel šalje javno ime u `Host`. Ako ne šalje, svaka izmena u UI-ju vraća `403 csrf_rejected`; proba je prijava i jedna izmena na novom imenu. |
| 10 | `apps/admin-web/lib/bff.ts:79` | Kolačić sesije: `Path=/; HttpOnly; SameSite=Strict` i `Secure` u produkciji, bez atributa `Domain`. | ne (sadrži sesiju) | Ne u kodu. Posledica: kolačić važi samo za host koji ga je postavio, pa se posle promene imena svi operateri prijavljuju ponovo. |
| 11 | `apps/admin-web/lib/bff.ts:56-65` i `staging/docker-compose.yml:79` | `ADMIN_WEB_INSECURE_COOKIES=1` samo na stagingu (običan HTTP). U produkciji se ne postavlja. | ne | Ne. Ako staging pređe na HTTPS, ukloniti promenljivu iz `infra/staging/docker-compose.yml`. |
| 12 | `apps/admin-web/server.js:74`, `admin-api/src/config.ts:188`, `.env.example:4`, `README.md:64` | Portovi: `PORT` (podrazumevano `3100`) i `ADMIN_API_PORT` (podrazumevano `4100`). | ne | Ne. Port nije deo javne adrese u produkciji (Cloudflare sluša na 443). |
| 13 | `infra/production/docker-compose.yml:65`, `:89`, `infra/staging/docker-compose.yml:61` | `TRUST_PROXY`, `TRUSTED_PROXY_ADDRESSES`: interne adrese kontejnera `172.30.98.x` (produkcija) i `172.30.99.10` (staging), ne javna adresa. | ne | Ne. Ne dirati zbog promene imena. Pogrešna vrednost spaja sve klijente u jednu korpu ograničenja. |
| 14 | `docs/openapi/v1.json:8` | `"servers": [{ "url": "/" }]`: relativna adresa, bez hosta. | ne | Ne. |

### 1.2 Mesta koja samo opisuju adresu (dokumenti, primeri naredbi)

Posle promene adrese treba ih pročitati i ispraviti, ali ne utiču na rad sistema.

| # | Fajl:linija | Šta tu znači | Menja se |
|---|---|---|---|
| 15 | `docs/go-live.md:7-8`, `:59-61`, `:87-89`, `:105`, `:120-123`, `:139-142`, `:191`, `:200`, `:254` | Odluke o hostnameu, pravila tunela, probe `curl` i primeri aktivacije sa `https://admin.ald1n.com`. | Da (tekst, primeri naredbi). |
| 16 | `docs/go-live.md:151`, `:261` | Produkcioni build POS-a i hotela mora da nosi `https://admin.ald1n.com`. Hub: `HUB_CENTRAL_ADMIN_URL=https://admin.ald1n.com`. | Da (tekst). Stvarna promena je u hub-u (tačka 3.2). |
| 17 | `docs/production-deploy-plan.md:1`, `:20`, `:88-124`, `:139`, `:295`, `:325`, `:332-334`, `:376-378`, `:422-423`, `:506`, `:526` | Plan produkcije: tunel (Access je izbačen odlukom vlasnika), tabela staging naspram produkcije (`:139`), potrebe gatewaya (`:325`), probe. | Da (tekst). |
| 18 | `docs/runbooks/go-live-central-admin.md:35`, `:39`, `:55`, `:99` | Isti koraci u obliku liste za vlasnika. | Da (tekst). |
| 19 | `docs/runbooks/key-rotation.md:45`, `:93`, `:102` | Primeri `curl` ka `https://admin.ald1n.com`. Red 93: klijenti moraju moći da izađu na `admin.ald1n.com:443`, inače hodanje po lancu ključeva ne uspeva. | Da (tekst). Važno: stara adresa mora da radi dok svi klijenti ne pređu (tačka 4.3). |
| 20 | `docs/runbooks/hotel-license-renewal.md:43`, `:47`, `:70`, `:91` | Hotel na stagingu: `http://192.168.1.199:4100` i `:3100`; `HUB_CENTRAL_ADMIN_URL`, `HUB_CENTRAL_ADMIN_TOKEN` hub-a. | Da, ako se menja staging. |
| 21 | `docs/staging-runbook.md:1`, `:15`, `:59-61` | Staging adrese i probe `curl`. | Da, ako se menja staging. |
| 22 | `README.md:33`, `:116`, `:121`, `:141-145`, `:153-154`, `:263-273` | Primeri naredbi (`localhost:4100`), staging adrese, povezivanje POS-a (`/volume1/ci/pos/staging.env`). | Da, ako se menja staging. |
| 23 | `.npmrc:4`, `README.md:50`, `:161`, `docs/ci.md:42` | `http://192.168.1.199:4873` je lokalni npm registar na NAS-u, `:13001` je POS staging. To nije adresa Centralnog admina. | Samo ako se menja IP NAS-a. |

### 1.3 Testovi i E2E (ne menjaju se)

| # | Fajl:linija | Šta tu znači | Menja se |
|---|---|---|---|
| 24 | `apps/admin-web/e2e/ports.ts:16-21` | E2E koristi `3199`, `4199`, `4198`, namerno van `3100` i `4100`. | Ne. |
| 25 | `apps/admin-web/e2e/setup.ts:182-184` | E2E postavlja `ADMIN_API_URL=http://127.0.0.1:<port>` i `DEMO_API_URL`. Samo lokalno. | Ne. |
| 26 | `apps/admin-web/__tests__/middleware.test.ts:8-19`, `apps/admin-web/app/api/__tests__/bff-routes.test.ts:11`, `:59`, `:167`, `:272-304`, `demo-routes.test.ts:9` | Probni zahtevi sa `localhost:3100`, `localhost:4100` i `192.168.1.199:3100` (provera `Host` iza prilagođenog servera). | Ne. To je ispitna vrednost, ne konfiguracija. |
| 27 | `apps/admin-api/src/config.spec.ts:12` | Test podrazumevanog porta `4100`. | Ne. |
| 28 | `.github/workflows/*` | Pretraga nije našla ni adresu ni port. Radne tokove ovaj dokument ne menja. | Ne. |

### 1.4 Promenljive koje liče na adresu, a nisu

| Promenljiva | Gde | Šta je |
|---|---|---|
| `DEMO_API_URL` | `.env.example:18`, `infra/production/docker-compose.yml:91`, `prod.env.example:13`, `apps/admin-web/lib/demo-bff.ts:66` | Interna adresa POS `cloud-api` za demo restorane. Spoljno za ovaj repo. Nikad javna adresa (`docs/staging-runbook.md:74`). Menja se samo ako se menja adresa POS cloud-api-ja. |
| `DEMO_ADMIN_TOKEN` | isti fajlovi | **Tajna.** Ista vrednost kao u POS cloud-api-ju. Ne dira se zbog promene adrese Centralnog admina. |
| `CENTRAL_ADMIN_SERVICE_TOKEN`, `CENTRAL_ADMIN_PUBLISHER_TOKEN` | `README.md:153-154` | Imena tokena u POS okruženju, potvrđena u POS kodu (`apps/cloud-api/src/modules/parent-link/parent-link.config.ts:4-5`, `apps/cloud-api/src/scripts/publish-manifest.ts:8`). **Tajne.** Da li je token vezan za ime hosta: u ovom repou nije, a POS kod ga samo šalje kao bearer na `CENTRAL_ADMIN_URL`. |
| `CENTRAL_ADMIN_ROOT_KEYSET`, `HOTEL_ROOT_KEYSET`, `HUB_ROOT_KEYSET` | `docs/go-live.md:147-149`, `docs/installation-api.md:50-53` | Pinovani skup javnih ključeva, ne adresa. Javni podaci. |

## 2. Spoljna mesta (klijenti Centralnog admina)

Ovi sistemi nisu u ovom repou. Podaci su iz dokumenata navedenih u koloni "Izvor".

| # | Sistem | Šta se upisuje | Izvor u ovom repou | Tajna | Provera |
|---|---|---|---|---|---|
| E1 | Hotelski hub | `HUB_CENTRAL_ADMIN_URL=https://admin.ald1n.com` (osnovna adresa Centralnog admina). Uz njega `HUB_CENTRAL_ADMIN_TOKEN` (token `hosted_service`). | `docs/go-live.md:261`, `docs/runbooks/hotel-license-renewal.md:42`, `:91`, `:105` | URL ne, token **da** | POTVRĐENO u hotelskom repou (`origin/master`, 2026-12-23): hub čita `HUB_CENTRAL_ADMIN_URL` i `HUB_CENTRAL_ADMIN_TOKEN` iz okruženja pri svakom pozivu, bez keša (`apps/hotel-hub/src/licensing/central-admin.client.ts:169-171`); produkcioni čuvar traži tačno `https://admin.ald1n.com` (`apps/hotel-hub/src/production-guard.ts:137-170`), pa promena imena traži izmenu u hotel repou. |
| E2 | Hotelski API | `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_ALLOW_HTTP`, pin `HOTEL_ROOT_KEYSET`, `HOTEL_SECRET_KEY` (hotel repo, `apps/hotel-api/src/licensing/licensing.config.ts:64-77`, potvrđeno). | `docs/installation-api.md:50`, `docs/go-live.md:147` | Pin ne (javni ključevi) | POTVRĐENO: hotelski API ima adresu u okruženju. |
| E3 | POS gateway (restoran, na lokaciji) | `CENTRAL_ADMIN_URL` i pin `CENTRAL_ADMIN_ROOT_KEYSET`. | `docs/go-live.md:149`, `:151`; `docs/production-deploy-plan.md:325` ("centralnu adresu, odlazni HTTPS ka `admin.ald1n.com:443`") | pin ne | POTVRĐENO u POS repou: oba se čitaju iz okruženja (`apps/site-gateway/src/config/index.ts:35-36`), a instalater ih upisuje kao podrazumevane vrednosti iz `UGPOS_CENTRAL_ADMIN_URL` i `UGPOS_CENTRAL_ADMIN_ROOT_KEYSET` (`apps/site-gateway/installer/build.mjs:91-94`). |
| E4 | POS cloud-api | `CENTRAL_ADMIN_URL`, `CENTRAL_ADMIN_SERVICE_TOKEN`, `CENTRAL_ADMIN_PUBLISHER_TOKEN` (samo skripta `publish:manifest`). | `README.md:153-157` | tokeni **da** | POTVRĐENO u POS repou (`parent-link.config.ts:4-6`, `publish-manifest.ts:8`). |
| E5 | POS admin-web (`pos.ald1n.com`) | Ako zove Centralni admin, adresa je u njegovoj konfiguraciji. Ne pominje se nigde u ovom repou. | `docs/go-live.md:8` pominje samo ime `pos.ald1n.com` | nepoznato | Spoljno: potvrditi u POS repou. Provera: nepotvrđeno. |
| E6 | Produkcioni buildovi POS-a i hotela | Adresa ugrađena u build ("produkcioni build nosi adresu `https://admin.ald1n.com` i ne sme da dosegne staging adresu"). | `docs/go-live.md:151`, `docs/production-deploy-plan.md:145`, `docs/runbooks/go-live-central-admin.md:99` | ne | Delimično potvrđeno: POS gateway čita adresu iz okruženja, a instalater je samo upisuje kao podrazumevanu vrednost (`installer/build.mjs:91-92`), pa se menja i bez novog builda ako vlasnik ima svoju vrednost. Hotelski API i hub čitaju adresu iz okruženja, a produkcioni čuvar huba traži tačno `https://admin.ald1n.com`. Da gateway build ne može da dosegne staging adresu: nepotvrđeno. |
| E7 | Cloudflare (nalog vlasnika) | Tunel `admin-prod`: public hostname `admin.ald1n.com`, putanja `^/v1/` na `http://admin-api:4100`, ostalo na `http://admin-web:3100`. DNS zona `ald1n.com`, CNAME `admin` pravi sam tunel. Access aplikacije nema (odluka vlasnika 2026-12-23). Tunel `admin-prod` je drugi tunel na istom NAS-u, odvojen od tunela za POS. | `docs/go-live.md:59-61`, `docs/production-deploy-plan.md:94-124` | `TUNNEL_TOKEN` **da** | Deo je potvrđen dokumentima. To da polje putanje prima regularni izraz: provera: nepotvrđeno (`go-live.md:60`). |
| E8 | Backup i alarmi | Pretraga u `infra/backup/` i `apps/admin-api/src/alerts/` nije našla adresu Centralnog admina (Telegram šalje na `api.telegram.org`, `PING_URL` je spoljna provera). | `infra/backup/backup.env.example:28`, `apps/admin-api/src/alerts/telegram.ts:95` | `PING_URL`, token **da** | Ne menja se. |

## 3. Adresa i licence

Ovo je potvrđeno iz koda ovog repoa, osim tamo gde piše drugačije.

1. **Adresa nije u potpisanoj licenci.** `issueLicense` pravi payload iz polja `COPY_FIELDS` (`license-issuer.ts:24`) i potpisuje ga sa `signLicense` iz `@platform/licensing`. Pretraga `admin-api/src` po `issuer`, `audience`, `https://` nije našla polje sa adresom. `docs/production-deploy-plan.md:142` kaže isto: licenca nema polje `issuer` u ovom repou, a razdvajanje staginga i produkcije radi ključ. Potpuna šema payloada je u paketu `@platform/licensing` (Platform-Kit), koji nije u ovom repou. Provera: nepotvrđeno da kit ne dodaje polje sa adresom.
2. **Potpisani odgovor `POST /v1/licenses/check` nema adresu.** U `apps/admin-api/src/hosted-api/` nema upisane adrese. Odgovor veže `nonce` i `installationId` (`docs/contracts/signed-license-check.md`).
3. **Potpis zahteva klijenta ne sadrži host.** Kanonski niz je `METHOD`, `pathWithQuery`, `timestamp`, `nonce`, `sha256(body)`, bez šeme i hosta (`docs/installation-api.md:75-101`). Zato promena imena sama po sebi ne kvari potpise zahteva. Proksi ne sme da menja putanju ni redosled upita.
4. **Klijent ne pinuje adresu u ovom repou, pinuje ključeve.** Pin je skup javnih ključeva (`docs/installation-api.md:40-57`), proveren ključem, ne imenom hosta. Da li POS, hotelski hub ili hotelski API dodatno pinuju adresu ili sertifikat: provera: nepotvrđeno (spoljno, tačke E1 do E3).
5. **Ponovna aktivacija nije potrebna zbog adrese.** Aktivacija vezuje javni ključ instalacije (`POST /v1/installations/activate`, `docs/installation-api.md:61`). Posle toga se zahtevi potpisuju privatnim ključem instalacije, bez sesije i tokena. Ništa u tom postupku ne zavisi od hosta. Potrebna je samo ako klijent izgubi ključ. Provera: nepotvrđeno u klijentskom kodu da klijent ne vezuje aktivaciju za adresu.
6. **Već izdate licence ostaju važeće do isteka.** Izdate su potpisom, a klijent ih proverava pinovanim ključevima. Dok klijent ne dobije novu adresu, ne može da obnovi licencu ni da pošalje heartbeat, pa licenca teče do `valid_until` i `grace_until`. Posle toga važi `expiry_mode` proizvoda (`hard_lock` za POS). Provera: nepotvrđeno u klijentu (kad tačno proverava i kešira).
7. **Hodanje po lancu ključeva traži javnu adresu.** Klijent posle rotacije uzima nove skupove sa `GET /v1/keys` (`docs/runbooks/key-rotation.md:93`: izlaz na `admin.ald1n.com:443` mora da radi). Posle promene imena klijenti sa starom adresom hodaju lanac samo dok stara adresa odgovara.

## 4. Kako se menja

### 4.1 Produkcija: novo javno ime (npr. `centralni.ald1n.com` umesto `admin.ald1n.com`)

Redosled je bitan: novo ime se podiže pre nego što se staro gasi.

1. **Cloudflare, DNS i tunel (vlasnik).** U tunelu `admin-prod` dodati public hostname novog imena sa ista dva pravila (`^/v1/` na `http://admin-api:4100`, ostalo na `http://admin-web:3100`). Cloudflare sam pravi CNAME za novo ime.
2. **Cloudflare Access.** Ne postoji, pa nema šta da se pravi (odluka vlasnika 2026-12-23).
3. **Server, `prod.env` i `app.env`.** Ne menjati ništa zbog imena: u njima nema javne adrese. `TUNNEL_TOKEN` ostaje isti ako se koristi isti tunel.
4. **Rebuild slike.** Nije potreban. U sliku se ne upisuje javna adresa.
5. **Probe.** `curl -si https://<novo>/v1/keys` mora da vrati 200 ili `503 no_key_set`. `curl -si https://<novo>/admin/v1/dashboard` mora da vrati 404 sa Next-a. `curl -si https://<novo>/` mora da vrati stranicu admin-weba (nikad prijavu Cloudflare Access-a).
6. **Klijenti.** Redom, posle uspešnih proba: hub (`HUB_CENTRAL_ADMIN_URL`), POS gateway, POS cloud-api, hotelski API, POS admin-web (spoljno, tačke E1 do E6). Posle svakog restart i provera da je status licence `active`, ne `no_trusted_keys` ni `unknown_key`.
7. **Operateri.** Prijavljuju se ponovo na novom imenu (kolačić nema `Domain`, tačka 1.1 red 10).
8. **Staro ime.** Ostaje uključeno dok svi klijenti ne pređu i dok Cloudflare analitika tunela ne pokaže da zahteva sa starog imena nema. Tek onda se uklanja iz tunela i DNS-a.

### 4.2 Staging: nov IP NAS-a ili nov port

1. Izmeniti `infra/staging/docker-compose.yml` samo ako se menja port (`:63`, `:88`). IP NAS-a se tu ne upisuje.
2. Pokrenuti seed skriptu sa `STAGING_ALLOWED_HOST=<ime>` ili izmeniti `scripts/staging-seed-licenses.mjs:58` i njene probe (tačka 1.1 red 6). Skripta bez toga odbija novi IP.
3. Ispraviti `infra/staging/deploy.sh:23` i `:95` (adresa NAS-a i ispis).
4. Ispraviti dokumente iz tačke 1.2 (redovi 20, 21, 22, 23).
5. U POS stagingu i hotelskom stagingu ažurirati adresu Centralnog admina (spoljno, E1, E3, E4).
6. Ako staging pređe na HTTPS, ukloniti `ADMIN_WEB_INSECURE_COOKIES: '1'` iz `infra/staging/docker-compose.yml:79`.

### 4.3 Dok traje prelaz

Stara i nova adresa moraju da rade istovremeno. Razlog: klijenti u polju ne prelaze u istom trenutku, a klijent koji nema pristup `GET /v1/keys` ne može da prati rotaciju ključeva (`docs/runbooks/key-rotation.md:93`). Rotaciju ključa ne raditi u toku prelaza.

## Kontrolna lista pri promeni adrese

1. Odlučiti ime i datum. Zapisati staro i novo ime i spisak klijenata iz tačke 2 koji ih koriste (E1 do E6).
2. Potvrditi u POS i hotelskom repou gde je adresa upisana (okruženje ili build) i kako se zove promenljiva. Dok to nije potvrđeno, ne gasiti staro ime. Provera: nepotvrđeno.
3. Uraditi snimak stanja: backup baze i direktorijuma ključeva po `docs/backup-restore.md`. Adresa ne menja podatke, ali prelaz se ne radi bez povratka.
4. Cloudflare: dodati public hostname novog imena u tunel `admin-prod` (isti servisi i pravila). Proveriti DNS zapis.
5. Cloudflare Access: ne postoji, preskočiti.
6. Probe sa spoljne mreže: `GET /v1/keys` (200 ili 503 `no_key_set`), `/admin/v1/dashboard` (404 sa Next-a), `/` (stranica admin-weba, ne Access). Proveriti `Host` i CSRF: prijava operatera i jedna izmena u UI-ju moraju da prođu.
7. Proveriti u audit zapisu prve izmene posle prijave (na primer `operator.update` ili `key.rotate`) da je `ip` javna adresa vlasnika, ne `172.30.98.x`. Prijava se ne upisuje u audit (`docs/go-live.md`, korak 2).
8. Redom prebaciti klijente (hub, POS gateway, POS cloud-api, hotelski API, POS admin-web). Posle svakog: restart, status licence `active`, jedan uspešan `heartbeat` ili `licenses/check`.
9. Proveriti da klijentima ostaje isti pin ključeva (skup iz `GET /v1/keys`, goli oblik `{issued_at, keys}`), bez ponovnog pinovanja.
10. Ispraviti dokumente iz tačke 1.2 (redovi 15 do 23) i primere `curl`.
11. Sačekati dok Cloudflare analitika tunela ne pokaže da na starom imenu nema saobraćaja klijenata.
12. Ukloniti staro ime iz tunela i DNS-a. Ne brisati tunel ni `TUNNEL_TOKEN`.
13. Za staging dodatno: `STAGING_ALLOWED_HOST` ili izmena `scripts/staging-seed-licenses.mjs:58`, pa pokrenuti `node scripts/staging-seed-licenses.mjs --dry-run` (ne šalje mrežne pozive, ali pokreće proveru hosta).

## Šta se NE menja

1. **Ključevi potpisivanja.** Direktorijum `keys` i skup iz `GET /v1/keys` ostaju isti. Promena adrese nije razlog za rotaciju. Ključ se nikad ne kopira između staginga i produkcije (`docs/production-deploy-plan.md:144`).
2. **Pin klijenata.** `CENTRAL_ADMIN_ROOT_KEYSET`, `HOTEL_ROOT_KEYSET`, `HUB_ROOT_KEYSET` ostaju isti (javni podaci, goli oblik).
3. **Licence i instalacije.** Izdate licence se ne opozivaju i ne izdaju ponovo. Aktivacije ostaju (tačka 3.5).
4. **Tajne.** `POSTGRES_PASSWORD`, `TUNNEL_TOKEN`, `DEMO_ADMIN_TOKEN`, servisni tokeni, TOTP tajne operatera. Nijedna nije vezana za ime hosta.
5. **Baza.** Šema (`apps/admin-api/src/db/schema.ts`) nema kolonu sa adresom (pretraga po `url` je prazna). Migracije se ne pišu zbog adrese.
6. **Interne adrese kontejnera.** `admin-api:4100`, `admin-web:3100`, `172.30.98.x`, `172.30.99.x`, `TRUST_PROXY`, `TRUSTED_PROXY_ADDRESSES`.
7. **Portovi i ime proizvoda.** `3100` i `4100` ostaju. E2E portovi `3199`, `4199`, `4198` ostaju.
8. **Radni tokovi.** `.github/workflows/*` nisu dirani i ne sadrže adresu.
9. **Putanje API-ja.** `/v1/*` ostaje javno, `/admin/v1/*` ostaje iza `admin-web` (tunel ga ne šalje na API). Proksi ne sme da prepisuje putanju (potpis zahteva je vezan za nju, `docs/installation-api.md:90-92`).

## Provera: nepotvrđeno (sažetak)

Ovo se ne može potvrditi iz ovog repoa.

1. Da Cloudflare Tunnel prosleđuje javno ime u `Host` zaglavlju koje CSRF provera (`apps/admin-web/lib/bff.ts:125`) poredi sa `Origin`. Proba je prijava i jedna izmena u UI-ju.
2. Da polje putanje u public hostname-u tunela prima regularni izraz `^/v1/` (`docs/go-live.md:60`).
3. Da li POS admin-web (`pos.ald1n.com`) zove Centralni admin: `CENTRAL_ADMIN` se u njegovom kodu ne pojavljuje u pretrazi POS repoa (nije pregledan do kraja). Gateway i cloud-api: potvrđeno, promenljiva je `CENTRAL_ADMIN_URL`.
4. Da li su adresa (i pinovani sertifikat) ugrađeni u produkcioni build POS-a ili su u okruženju: adresa je u okruženju (instalater je upisuje kao podrazumevanu), pinovanje sertifikata nije nađeno.
5. Hotelski API: da li ima adresu Centralnog admina, i da li hub pamti adresu (`HUB_CENTRAL_ADMIN_URL`) između restarta.
6. Da `@platform/licensing` ne dodaje u licencu polje sa adresom (šema kita nije u repou).
7. Ponašanje klijenta kad stara adresa prestane da odgovara: kad tačno proverava licencu, koliko drži keš, kada prelazi u grace i `hard_lock`.
8. Da li klijent vezuje aktivaciju ili licencu za adresu, i da li je ponovna aktivacija potrebna. Iz ovog repoa sledi da nije (tačka 3.5).
9. Ponašanje POS gatewaya prema omotnici skupa ključeva (`CENTRAL_ADMIN_ROOT_KEYSET`): `docs/installation-api.md:53`.
10. Da li staging adresa `192.168.1.199` ostaje ista posle moguće zamene NAS-a (zavisi od mreže, nije u repou).
