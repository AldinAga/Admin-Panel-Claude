# Go-live Centralnog admina do prvog restorana

Aktuelna lista je [docs/go-live-checklist.md](../go-live-checklist.md).

Ovo je lista za vlasnika i za Claude-a, od praznog NAS-a do prvog restorana na `pos.ald1n.com`. Ništa ovde nije pokrenuto. Svaki korak ima vlasnika, uslov "gotovo kad" i proveru.

Ne ponavljamo detalje koji već postoje. Komande, tabele i povratak po koraku su u [go-live.md](../go-live.md) (engleski), plan i obrazloženja u [production-deploy-plan.md](../production-deploy-plan.md). Rotacija ključa: [signing-key-rotation.md](signing-key-rotation.md). Ovde je redosled i kapija pre produkcije.

Ono što ne možemo da potvrdimo iz repoa piše "provera: nepotvrđeno". Tajne, tokeni i stvarne vrednosti ne ulaze u ovaj dokument. Uglaste zagrade su mesta za vrednosti.

## Pravila koja važe u svakom koraku

Tokeni žive samo na serveru. To su `hosted_service` i `product_publisher` servisni tokeni, token Telegram bota (`TELEGRAM_BOT_TOKEN`) i token Cloudflare tunela (`TUNNEL_TOKEN`). Ne idu u repo (repo je javan), u čet ni u beleške izdanja. Datoteke `prod.env` i `app.env` imaju mod 600.

Vrednosti za fakturisanje ostaju kao u [app.env.example](../../infra/production/app.env.example): `BILLING_AUTO_INVOICE=false`, `BILLING_SEF_MODE=off`, `SEF_PROVIDER=noop`, `INVOICE_PDF_PROVIDER=noop`, `MAIL_PROVIDER=noop`, a `BILLING_EUR_CASH` se ne postavlja. Računovođa nije odgovorio na pitanja iz [billing.md](../billing.md). `BILLING_EUR_CASH` uključuje samo tačna vrednost `true` (`apps/admin-api/src/billing/eur-cash.ts`).

## Koraci

### 1. Slika, NAS i vreme

Vlasnik (NAS), Claude (slika). Napraviti `/volume1/docker/admin-prod`, uključiti NTP u DSM-u, pripremiti sliku `admin-panel:<sha>`. Vlasnik pre prvog starta pravi i Telegram bota i upisuje `ALERT_PROVIDER=telegram`, `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID` u `app.env` (postupak: [telegram-alert-bot.md](telegram-alert-bot.md), koraci 1 do 3). Produkciona kapija odbija start API-ja i workera bez ta tri reda ili sa `noop`, pa prvi `up` iz koraka 2 ne prolazi ako se ovo preskoči. Korak 8 kasnije samo proverava da poruka stiže.

Gotovo kad: slika postoji na NAS-u, `docker network ls` ne pokazuje zauzetu podmrežu `172.30.98.0/24`, sat odstupa manje od 1 s, a u `app.env` su sva tri Telegram reda popunjena.

Provera: `docker images admin-panel`, `docker network ls`. Provera: nepotvrđeno. `infra/production/Dockerfile` postoji (uputstvo: `infra/production/README.md`), ali još nije građen ni pokrenut; mesto gradnje je otvorena odluka 2 u planu.

### 2. Baza i migracije

Claude. Pre prvog starta (i pre svakog kasnijeg izdanja) ručni backup baze. `admin-api` migrira sam pri startu, pod advisory lock-om. Na `master` postoje migracije od `0001_init.sql` do `0021_alert_state.sql`, ne do 0018: 0019 (`credit_note_sef_retry`), 0020 (`worker_heartbeat`) i 0021 (`alert_state`) su dodate posle. Na praznoj bazi prolaze sve.

Gotovo kad: `admin-api` je `healthy`, a `select count(*) from schema_migrations` jednako broju fajlova u `apps/admin-api/src/db/migrations` (21 na dan pisanja).

Provera: poslednja migracija u tabeli je `0021_alert_state`. Povratak: nema down migracija, vraća se dump (plan, sekcija 10).

### 3. Tunel (bez Cloudflare Access-a, bez portova na ruteru)

Vlasnik. Drugi tunel na istom NAS-u, `admin-prod` tipa Cloudflared (odluka 8: "Isti NAS, drugi tunel"), `admin.ald1n.com`: putanja `^/v1/` na `http://admin-api:4100`, ostalo na `http://admin-web:3100`. Cloudflare Access ne postoji (odluka vlasnika 2026-12-23: "Ne, samo prijava sa TOTP kodom"), pa nema ni Bypass pravila: `/v1/*` stiže do API-ja kroz tunel, a operaterski web je javan i štite ga prijava, TOTP i ograničenja u aplikaciji ([go-live-checklist.md](../go-live-checklist.md), odeljak 2). Na ruteru se ne otvara nijedan port. `TUNNEL_TOKEN` se upisuje samo u `prod.env` na NAS-u.

Gotovo kad: tri provere ispod daju očekivano, a na ruteru nema prosleđenih portova.

Provera: `curl -si https://admin.ald1n.com/v1/keys` vraća `503 no_key_set` (pre prvog ključa), `/admin/v1/dashboard` vraća 404 sa Next-a, `/` vraća stranicu admin-weba (nikad Cloudflare Access). Provera: nepotvrđeno za nazive menija u Cloudflare-u i da polje putanje prima `^/v1/`. Izvršava se u probi. Detalji: [go-live.md, korak 1](../go-live.md#step-1-deploy-stack-and-tunnel).

### 4. Prvi operater sa TOTP-om

Vlasnik, tek posle koraka 3. Bez Access-a je prijava jedina zaštita, pa lozinka ima 12 ili više znakova. Komanda `bootstrap-owner.js` u kontejneru, lozinka se unosi na TTY-u. `otpauth://` URI ide odmah u Google Authenticator, prikazuje se jednom.

Gotovo kad: prijava radi (lozinka, šestocifreni kod), a drugi uređaj ili drugi vlasnik-operater postoji, jer put oporavka TOTP-a ne postoji (otvorena odluka 5).

Provera: prijava se upisuje u audit kao `operator.login` (sa adresom klijenta). Adresa klijenta se proverava i u koraku 5: audit `key.rotate` mora da pokaže javnu adresu vlasnika, ne `172.30.98.x`. Ako pokazuje adresu kontejnera, stati i popraviti lanac adrese (plan, sekcija 4).

### 5. Prvi potpisni ključ

Vlasnik sa TOTP-om, Claude posmatra. Ključ rotira samo vlasnik, postupak je u [signing-key-rotation.md](signing-key-rotation.md). Prva rotacija na praznoj bazi nema prethodnika, novi ključ potpisuje sopstveni skup. Taj skup je koren koji proizvodi pinuju.

Gotovo kad: `GET /v1/keys` vraća 200, jedan skup, jedan ključ sa `active_until: null`.

Provera: `curl -s https://admin.ald1n.com/v1/keys`, a na kontrolnoj tabli `keys.activeKeyId` jednak `newKeyId`. Na stranici audita red `key.rotate` ima `ip` sa javnom adresom vlasnika.

### 6. Backup na Google Drive i probni restore

Vlasnik (dva age para ključeva na svom računaru, Drive, pokreće probni restore), Claude (pokreće samo backup). Off-site kopija baze i zasebna kopija ključeva potpisivanja, obe šifrovane age-om pre odlaska sa NAS-a, svaka za svog primaoca. NAS drži samo javne ključeve, privatni su u menadžeru lozinki vlasnika. Probni restore traži privatni ključ privremeno, od vlasnika. Drive je jedina kopija van kuće, backup na istom NAS-u to nije. Posle koraka 5 postoji privatni ključ, a on do prvog backupa živi samo na NAS-u.

Gotovo kad: `BACKUP OK`, par `.age` i `.sha256` fajlova za bazu u `daily/` i za ključeve u `keys/daily/` na Drive-u, pa `RESTORE TEST OK` (sa zapisanim vremenom oporavka) i `KEYS RESTORE TEST OK`.

Provera: [infra/production/backup/README.md](../../infra/production/backup/README.md) i [go-live.md, korak 10](../go-live.md#step-10-backup-and-restore-drill). Backup traži bar jedan red u `signing_key` sa njegovim `.pem`, pa može odmah posle koraka 3; probni restore baze traži podatke u `installation`, `subscription` ili `license`, pa pre probne aktivacije (korak 9) samo uz `RESTORE_ALLOW_EMPTY=1`, što je odluka vlasnika. Provera: nepotvrđeno za imena produkcionih kontejnera u `backup.env` , za instalaciju `age` binarnog fajla na NAS-u (DSM ga nema) i za rad skripti na DSM busybox-u. Skripte u `infra/backup/` su samo za staging.

### 7. Proizvod, tokeni i plan

Vlasnik (tokeni, plan), proizvod (objavljuje manifest). Proizvod `pos`, dva servisna tokena (`hosted_service` i `product_publisher`), svaki sa svežim TOTP kodom. Token se prikazuje jednom i ide u okruženje POS servera.

Gotovo kad: stranica proizvoda pokazuje module i limite (nestaje "Manifest još nije objavljen"), plan postoji.

Provera: stranica proizvoda, "Servisni tokeni". Imena promenljivih su pročitana u POS kodu (isti kod za staging i produkciju): `CENTRAL_ADMIN_SERVICE_TOKEN` uz `CENTRAL_ADMIN_URL` u okruženju cloud-api (`apps/cloud-api/src/modules/parent-link/parent-link.config.ts:4-5`), a `CENTRAL_ADMIN_PUBLISHER_TOKEN` samo za izvršavanje skripte `publish:manifest` (`apps/cloud-api/src/scripts/publish-manifest.ts:8`). Hotel: `HOTEL_PUBLISHER_TOKEN` (`scripts/publish-manifest.mjs`), hub `HUB_CENTRAL_ADMIN_TOKEN`.

### 8. Telegram test alarma (OBAVEZNO pre produkcije)

Vlasnik (bot, token na serveru), Claude (okida). Sa `ALERT_PROVIDER=noop` nikom ne stiže poruka kad događaj u outbox-u stalno pada. Pretplata bi mogla da ostane sa važećom licencom a da niko ne zna. Zato produkcija sa `noop` ne startuje, i zato se bez ovog koraka u produkciju ne ide.

Podešavanje se ne radi ovde nego u koraku 1, pre prvog starta. U `app.env` na serveru moraju da stoje `ALERT_PROVIDER=telegram`, `TELEGRAM_BOT_TOKEN` (oblika `<cifre>:<tajna>`) i `TELEGRAM_CHAT_ID` (ceo broj). Bez njih, ili sa `noop`, nepostavljenim ili pogrešno oblikovanim vrednostima, API i worker ne startuju (`production-gate.ts`, `alert-config.ts`). Ovaj korak proverava da poruka zaista stiže. Prag zaglavljenog događaja je `STUCK_OUTBOX_AFTER_ATTEMPTS` (podrazumevano 10). Povratak nije isključivanje alarma: vrati prethodni token i chat id, ili izdaj novi token kod `@BotFather` (vidi [go-live.md, korak 8](../go-live.md#step-8-telegram-test)).

Bot, chat id, rotacija tokena i probni alarm jednim pozivom (`POST /admin/v1/alerts/test`, samo vlasnik): [telegram-alert-bot.md](telegram-alert-bot.md). Probni alarm prvo, jer odmah pokazuje da poruka stiže.

Gotovo kad: stigao je probni alarm, zatim poruka da worker ne javlja signal, pa "Oporavljeno" posle ponovnog starta workera.

Provera: zaustaviti `admin-worker` oko 4 minuta, pa ga pokrenuti. U logu `admin-api` stoji `Worker heartbeat alert: 1 sent`. Postupak i brisanje stanja: [alerts.md](../alerts.md) i [go-live.md, korak 8](../go-live.md#step-8-telegram-test). Provera: nepotvrđeno, stvarna isporuka na Telegram nikad nije probana iz ovog repoa. Pi-hole može da blokira `api.telegram.org`. Alarm za neuspeo backup preko Telegrama ne postoji, ostaje samo dead-man ping.

### 9. Probni krug na stagingu: aktivacija, licenca, heartbeat, suspend, zaključavanje

Claude, uz vlasnika za odluke. Ceo krug ide na stagingu, ne na produkciji, a tek kad prođe, isti koraci se jednom ponavljaju na produkciji sa test klijentom.

1. Aktivacija: `POST /v1/installations/activate` sa kodom i javnim ključem.
2. Licenca: `GET /v1/license` vraća potpisanu licencu sa `key_id` aktivnog ključa.
3. Heartbeat: `POST /v1/heartbeat` iz aktivirane instalacije.
4. Suspend: pretplata na `suspended`, worker ponovo izdaje licencu iz outbox-a.
5. Zaključavanje: istekla licenca van grace perioda, POS prelazi u hard lock.

Gotovo kad: svih pet stanja je viđeno i poklapa se sa [license-state-matrix.md](../license-state-matrix.md).

Provera: stanja i alati su u [license-state-matrix.md](../license-state-matrix.md), [staging-license-seed.md](../staging-license-seed.md) (`scripts/staging-seed-licenses.mjs`, komanda `flip`) i [installation-api.md](../installation-api.md). Provera: nepotvrđeno kako POS gateway tačno prikazuje hard lock na ekranu, to je u POS repou.

### 10. Pinovanje korena u POS build

Claude gradi, vlasnik odobrava. Pinuje se goli oblik `{issued_at, keys}` iz tekućeg skupa, ne potpisana omotnica. Produkcioni build nosi adresu `https://admin.ald1n.com` i ne sme da dosegne staging adresu.

Gotovo kad: gateway se diže, status licence nije `no_trusted_keys`.

Provera: [go-live.md, korak 4](../go-live.md#step-4-pin-the-root-key-set). Pročitano u POS kodu 2026-12-23 (nije pokrenuto): gateway šeta lanac sa `?since=` (`apps/site-gateway/src/licensing/licence-manager.ts:528-556`), a `CENTRAL_ADMIN_ROOT_KEYSET` prima i goli oblik i omotnicu (`:116-143`), s tim da omotnicu posle rotacije odbija. Zato goli oblik, kako je gore.

### 11. Prvi restoran na pos.ald1n.com

Vlasnik. Test klijent je već prošao, sad pravi klijent: "Novi klijent", pretplata, "Nova instalacija", aktivacioni kod se prikazuje jednom i predaje se lično. Pozivnica za vlasnika restorana važi 72 sata i prikazuje se na stranici pretplate, ne šalje se mejlom (`MAIL_PROVIDER=noop`).

Gotovo kad: instalacija je `active`, a restoran radi na `pos.ald1n.com` sa licencom koju je potpisao produkcioni ključ.

Provera: stranica instalacije, `POST /v1/licenses/check` sa tokenom `hosted_service` i svežim `nonce`. Mesto produkcionog POS cloud-api-ja je odlučeno 2026-12-23 (odluka 8, "Isti NAS, drugi tunel"): isti NAS, svoj tunel za `pos.ald1n.com`. Provera: nepotvrđeno kako se `pos.ald1n.com` objavljuje, to postavlja tim koji diže POS stek.

### 12. Završna lista i prvi dani

Vlasnik i Claude. Prođe se [Final checklist](../go-live.md#final-checklist). HSTS se posle sedam mirnih dana diže sa 3600 na 31536000, bez `includeSubDomains` i bez `preload`. Prvih dana se prati `docker logs admin-worker` (`Job ... failed`, `signing_key_unavailable`) i Telegram.

Gotovo kad: svaka stavka je datirana, a `BACKUP OK` postoji posle poslednje rotacije ili izdanja.

## Šta NIJE deo prvog restorana

- Fakturisanje: `BILLING_AUTO_INVOICE` ostaje `false` dok vlasnik ne odobri pismeno. Prvi krug bi izdao fakturu za svaku podobnu pretplatu odjednom, a brojevi faktura se ne vraćaju.
- SEF i slanje mejlova: `BILLING_SEF_MODE=off`, `MAIL_PROVIDER=noop`. Adapter za SEF i pravi mailer ne postoje u kodu.
- Gotovina u EUR: `BILLING_EUR_CASH` nije postavljen do odgovora računovođe ([plans/2026-12-10-rsd-only-and-eur-cash.md](../plans/2026-12-10-rsd-only-and-eur-cash.md)).
- Podaci za fakture (`BILLING_SELLER_*`, svih pet ili nijedna) i `BILLING_PAYMENT_CODE`: dok nisu konačni, ručno izdavanje vraća `422 seller_not_configured`.
- Hotelski hub: koraci su u [go-live.md, korak 9](../go-live.md#step-9-hotel-hub), posle prvog restorana.
- Alarm za tihe instalacije preko Telegrama (R8 u planu) i spoljna provera dostupnosti koja javlja kad NAS padne (otvorena odluka 4).
- Druga replika `admin-api`: nikad, brojači ograničenja su u memoriji.
- `THROTTLE_MULTIPLIER` i `ADMIN_WEB_INSECURE_COOKIES`: nikad u produkciji.

## Spisak "provera: nepotvrđeno"

- Produkciona slika i mesto gradnje (korak 1).
- Nazivi menija u Cloudflare-u i `^/v1/` u polju putanje tunela (korak 3).
- Imena produkcionih kontejnera za backup i rad skripti na DSM-u (korak 6).
- Stvarna isporuka Telegram poruka i da Pi-hole propušta `api.telegram.org` i `*.argotunnel.com` (korak 8).
- Prikaz hard lock-a u POS-u (korak 9).
- POS gateway: omotnica skupa i šetnja lanca sa `?since=` su pročitani u kodu, ali nisu pokrenuti (korak 10).
- Objavljivanje `pos.ald1n.com` (korak 11).
- Da Cloudflare dopisuje adresu posetioca u `X-Forwarded-For` (proverava se u koraku 4).
