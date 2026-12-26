# Komande za vlasnika pred prvog klijenta

Ovo su gotove komande i ispis koji treba da vidiš za stavke koje radiš samo ti. Redosled stavki i stanje svake je u [go-live-checklist.md](../go-live-checklist.md), a objašnjenja u [infra/production/backup/README.md](../../infra/production/backup/README.md), [runbooks/telegram-alert-bot.md](../runbooks/telegram-alert-bot.md) i [runbooks/signing-key-rotation.md](../runbooks/signing-key-rotation.md).

Ništa ovde nije pokrenuto na pravom NAS-u. Sve u uglastim zagradama (`<nas>`, `<korisnik>`, `<port>`) menjaš svojom vrednošću. Privatni age ključ (`AGE-SECRET-KEY-...`), token bota i TOTP kod ne lepi u čet, repo ni beleške. Gde piše "nepotvrđeno", repo to ne može da dokaže i to proveravaš na prvom pokretanju.

Ispis skripti ima vreme u UTC na početku svakog reda, na primer `2026-12-23T02:30:41Z BACKUP OK 20261223T023000Z`. Ovde je vreme izostavljeno gde nije važno.

## 1. Backup, restore i Telegram (stavka 4)

### 1.1 Provera alata na NAS-u

Prijavi se na NAS (`ssh -p <port> <korisnik>@<nas>`), pa:

```
age --version
rclone version
sha256sum --version | head -1
docker ps --format '{{.Names}}'
```

Očekuješ broj verzije za `age` i `rclone`, i u spisku kontejnera ime baze i ime kontejnera sa `keys` volume-om (to ide u `PG_CONTAINER` i `KEYS_CONTAINER` u `backup.env`). `age-keygen` se na NAS-u ne pokreće i ne instalira. Nepotvrđeno: tačan paket `age` za tvoj DSM.

Provera Google Drive-a (zameni ime remote-a iz `RCLONE_REMOTE`):

```
sudo rclone --config /root/.config/rclone/rclone.conf lsd gdrive:
```

Očekuješ spisak foldera, bez greške. Greška `invalid_grant` posle nekoliko dana znači da je OAuth ekran još u "Testing" (token ističe za 7 dana); prebaci ga na "In production".

### 1.2 Ključevi, na tvom računaru

Na svom računaru, ne na NAS-u:

```
age-keygen -o baza-identity.txt
age-keygen -o kljucevi-identity.txt
```

Svaka komanda ispiše `Public key: age1...`. Javni red ide u recipient fajl na NAS-u, ceo fajl `*-identity.txt` ide u menadžer lozinki, pa se briše sa računara. Dva različita para, jer `backup.sh` odbija isti ili zajednički primalac.

### 1.3 Prvi backup

Kopiraj skripte u `/opt/admin-backup` kako piše u README-u backupa, pa na NAS-u (nepotvrđeno: da `sudo` propušta `BACKUP_ENV=` ispred komande; ako ne, pokreni kroz DSM Task Scheduler kao root ili iz root shell-a posle `sudo -i`):

```
sudo BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /opt/admin-backup/backup.sh
```

Očekuješ redove po ovom redosledu, a poslednji je `BACKUP OK`:

```
dump <PG_DB> from <PG_CONTAINER>
archive signing keys from <KEYS_CONTAINER>:<KEYS_PATH>
upload ... to <RCLONE_REMOTE>/...
BACKUP OK <UTC vreme>
```

Izlazni kod je 0. Proveri fajlove:

```
ls -l <BACKUP_DIR>/daily <BACKUP_DIR>/keys/daily
sudo rclone --config /root/.config/rclone/rclone.conf ls gdrive:admin-prod-backup/daily
```

U svakom folderu treba par fajlova sa današnjim UTC datumom: `admin-central-<UTC>.dump.age` i `.sha256`, odnosno `admin-central-keys-<UTC>.tar.age` i `.sha256`.

Pre prvog ključa potpisivanja `signing_key` je prazan i backup staje sa greškom. Do tada postavi `BACKUP_ALLOW_EMPTY_KEYS=1` samo za taj prvi pokušaj. Posle prvog ključa se to ne koristi.

### 1.4 Namerni neuspeh (proba Telegram alarma backupa)

Napravi kopiju `backup.env` sa pogrešnim `PG_CONTAINER` (na primer `PG_CONTAINER=nema-takvog`), pokreni skriptu sa tom kopijom, pa kopiju obriši:

```
sudo BACKUP_ENV=/volume1/docker/admin-prod/backup.env.proba sh /opt/admin-backup/backup.sh
```

Očekuješ `ERROR: ...`, pa `BACKUP FAILED (exit 1)`, izlazni kod različit od 0 i jednu poruku u Telegramu: `Admin Central backup FAILED on <ime NAS-a>, exit 1`. Ako poruka ne stigne, a log kaže `warning`, pređi na Pi-hole proveru u 1.7.

### 1.5 Restore testovi, sa tvog računara

Privatni ključ ide kroz ssh na stdin i nikad ne postaje fajl na NAS-u. Fajlovi `baza-identity.txt` i `kljucevi-identity.txt` su na tvom računaru (izvadi ih iz menadžera lozinki, pa obriši posle).

Baza:

```
ssh -p <port> <korisnik>@<nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < baza-identity.txt
```

Očekuješ:

```
using admin-central-<UTC>.dump.age (<izvor>)
restore into temporary database <PG_DB>_restoretest
table                restored      live
schema_migrations          21        21
installation                1         1
subscription                1         1
license                     1         1
RESTORE TEST OK (admin-central-<UTC>.dump.age)
```

Brojevi su primer. `schema_migrations` mora biti veći od 0 i ne veći nego u živoj bazi. Razlika u ostalim tabelama prema živoj bazi je normalna. Pre prve licence dodaš `RESTORE_ALLOW_EMPTY=1` u komandu (`'AGE_IDENTITY=- RESTORE_ALLOW_EMPTY=1 sudo -n ...'`; nepotvrđeno: da sudoers `env_keep` pušta tu promenljivu, README navodi samo `AGE_IDENTITY`, `EXPECTED_KEY_ID` i `EXPECTED_KEY_ID_FILE`).

Ključevi, sa aktivnim `key_id` iz javnog `GET /v1/keys` (ključ sa `"active_until": null`):

```
curl -s https://admin.ald1n.com/v1/keys
ssh -p <port> <korisnik>@<nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=<aktivni key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh' < kljucevi-identity.txt
```

Očekuješ:

```
using admin-central-keys-<UTC>.tar.age (<izvor>)
archive holds 1 .pem files
found <aktivni key_id>.pem
KEYS RESTORE TEST OK (admin-central-keys-<UTC>.tar.age)
```

Broj `.pem` fajlova jednak je broju ključeva u `signing_key`. Skripta proverava samo da `<key_id>.pem` postoji u arhivi, ne i da je sadržaj ispravan. Redovi `WARN: newest copy ... is N hours old` znače da je najnovija kopija starija od 48 sati, pa nočni backup verovatno ne radi.

Ako sudo traži lozinku, dobijaš grešku "a password is required" (ne visi). Tada nedostaje NOPASSWD pravilo iz README-a backupa. Nepotvrđeno na DSM-u: da stdin sa ključem prolazi kroz `sudo` nepromenjen.

### 1.6 Merenje vremena oporavka

Merenje se radi na tvom računaru oko cele ssh komande. U PowerShell-u:

```
$sw = [Diagnostics.Stopwatch]::StartNew()
cmd /c "ssh -p <port> <korisnik>@<nas> ""AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh"" < baza-identity.txt"
$sw.Elapsed.ToString()
```

Isto za `restore-test-keys.sh` sa `kljucevi-identity.txt`. `cmd /c` služi da stdin stigne bajt po bajt iz fajla (nepotvrđeno: da navodnici prežive sloj `cmd` na tvojoj verziji Windowsa; ako ne, pokreni komandu iz Git Bash-a sa `time ssh ... < baza-identity.txt`).

Zapiši u tabelu, na primer u svoje beleške:

- datum i UTC vreme pokretanja;
- veličinu `.dump.age` i `.tar.age` kopije;
- trajanje oba testa (minuti i sekunde);
- da li je bilo `WARN`;
- ko je pokrenuo.

Ciljno vreme (RTO) u repou ne postoji. Predlog iz revizije je 60 minuta za ceo oporavak, to je predlog, ne odluka. Vreme restore testa je donja granica: pravi oporavak (README, "Kako se vraća produkcija") ima dodatne korake.

### 1.7 Telegram: probna poruka i Pi-hole

Probna poruka (admin-web, prijavljen kao vlasnik, F12, Console):

```
fetch('/api/admin/alerts/test', { method: 'POST', headers: { 'X-Admin-Web': '1' } }).then((r) => r.json()).then(console.log)
```

Očekuješ odgovor `{"sent":true,"provider":"telegram",...}` i u četu jednu poruku `Probni alarm Centralni admin <UTC vreme>`. Odgovor `"provider":"noop"` znači da API nije ponovo pokrenut posle izmene `app.env`. Sve šifre grešaka su u runbooku bota, korak 6.

Pi-hole provera, na računaru (orijentaciono):

```
Resolve-DnsName api.telegram.org -Server 192.168.1.199
Resolve-DnsName api.telegram.org -Server 1.1.1.1
```

Ako prvi vrati `0.0.0.0` ili `::`, a drugi pravu adresu, Pi-hole blokira. Provera mora i sa NAS-a: `docker exec <kontejner admin-api> nslookup api.telegram.org` (nepotvrđeno da slika ima `nslookup`; alternative su u runbooku bota, korak 6). Administratoru DNS-a daješ domene za whitelist:

- `api.telegram.org`
- `*.argotunnel.com` (Cloudflare tunel)

DNS i mrežna podešavanja sam ne menjaš ni ti kroz ove komande.

### 1.8 Test zaustavljenog workera

Na NAS-u, `$C` je compose komanda iz [go-live.md](../go-live.md):

```
$C stop admin-worker
```

Čekaj oko 4 minuta (alarm se javlja kad je poslednji otkucaj stariji od 180 sekundi, a API proverava jednom u minuti). U četu očekuješ jednu poruku oblika:

```
Upozorenje: worker ne javlja signal 3 min. Fakture i istek licenci se ne obrađuju.
```

Broj minuta u poruci je nepotvrđen (očekuj 3 do 5). Ponavljanje iste poruke ide po `ALERT_REPEAT_HOURS` (24), pa tokom testa treba da stigne jedna. Zatim:

```
$C start admin-worker
```

Očekuješ jednu poruku `Oporavljeno: worker ponovo javlja signal.` i u logu API-ja red `Worker heartbeat alert: 1 sent`. Posle starta `/health/worker` je oko tri minuta 503, to je normalno. Ako nijedna poruka ne stigne, vidi 1.7. Ako je prvi token bio pogrešan, alarm se ponovo šalje posle 15, 30 i 60 minuta, pa na svakih `ALERT_RETRY_MAX_MINUTES`, i ispravan token ga isporuči sam uz napomenu "Alarm kasni". Za odmah obriši stanje kako piše u [alerts.md](../alerts.md), "Rucno brisanje stanja".

## 2. Proba rotacije i opoziva na stagingu (stavka 6)

Radiš ti, sa TOTP-om iz svog Google Authenticator-a. Tim posmatra i beleži, ne rotira i ne opoziva. Staging i produkcija ne dele ključeve ni bazu. Potrošač je staging POS gateway ili hotel hub koji već drži pin na staging koren.

Priprema:

1. Na stagingu postoji jedan ključ (prva rotacija) i jedna instalacija sa `active` licencom, koju gateway već koristi.
2. Zapiši pre rotacije: `curl -s http://192.168.1.199:4100/v1/keys` (staging je običan HTTP, API je na portu 4100; javno, bez prijave). Očekuješ jedan ključ sa `"active_until": null`. Ovo je `KEY_A`.
3. Zapiši `key_id` licence instalacije na stranici instalacije (to je `KEY_A`).

Rotacija:

1. Admin-web, Ključevi, "Rotiraj ključ", "Nastavi", svež TOTP kod koji nije onaj iz prijave. Ili API: `POST /admin/v1/keys/rotate` sa zaglavljima `Authorization: Bearer <TOKEN>` i `X-TOTP: <KOD>`. Očekuješ `201 { "newKeyId": "sig-..." }` (to je `KEY_B`).
2. `curl -s http://192.168.1.199:4100/v1/keys`: sada dva ključa. `KEY_B` ima `active_until: null`, `KEY_A` ima datum.
3. Odmah napravi backup i `restore-test-keys.sh` sa `EXPECTED_KEY_ID=<KEY_B>` (odeljak 3).

Opoziv starog ključa, sa drugim svežim kodom (sačekaj sledeći kod od 30 sekundi):

1. Zabeleži sat: to je `T0`.
2. `POST /admin/v1/keys/<KEY_A>/revoke` sa istim zaglavljima. Očekuješ `200 { "keyId": "<KEY_A>", "status": "retired", "alreadyRetired": false }`. Ponovljen poziv vraća `alreadyRetired: true`. Opoziv aktivnog ključa vraća `409 key_is_current`, pa se prvo rotira.
3. `curl -s http://192.168.1.199:4100/v1/keys`: `KEY_A` više nije u skupu, ostaje samo `KEY_B`.

Šta se meri:

- Vreme od `T0` do trenutka kad gateway drži novu licencu sa `key_id` jednakim `KEY_B`. Gde se to vidi: stranica instalacije u admin-webu (licenca nosi `key_id`) i log gateway-a. Da POS gateway i hotel hub šetaju lanac sa `?since=` je pročitano u njihovom kodu (`licence-manager.ts:528-556`, `central-admin.client.ts:290-301`), ali nije pokrenuto: to meri ova proba.
- Da li je potrošač u međuvremenu dobio `unknown_key` i koliko dugo. To je cena opoziva: licence sa opozvanim `key_id` ne prolaze dok worker ne izda novu (runbook rotacije, odeljak "Opoziv").
- Da li je outbox prazan: `GET /admin/v1/dashboard`, `outbox.stuck` jednako 0.

`GET /v1/keys` pre i posle, ukratko: pre rotacije jedan ključ (`KEY_A`, `active_until: null`). Posle rotacije dva (`KEY_A` sa datumom, `KEY_B` aktivan). Posle opoziva jedan (`KEY_B`). Server ne beleži koji potrošač je primio koji skup (nije nađeno u `apps/admin-api/src`), pa se prijem potvrđuje samo `key_id` u novoj licenci.

Pin korena (`CENTRAL_ADMIN_ROOT_KEYSET`) gateway prima kao goli `{issued_at, keys}` i kao potpisanu omotnicu (`licence-manager.ts:116-143`), ali omotnicu posle rotacije odbija, pa pinuj goli oblik. Ono što od centra PRIMA (`/v1/keys` sa `{keySets:[...]}` i `keySet` u odgovoru pri aktivaciji) mora biti potpisana omotnica; goli oblik se odbija (`keyset.ts:105`). Pročitano u kodu, nije pokrenuto.

Prijava operatera i TOTP kod su samo tvoji. Tačan oblik poziva za token: `POST /admin/v1/auth/login` sa telom `{"email","password","totp"}` (`apps/admin-api/src/operators/auth.controller.ts:17-23`); odgovor nosi `token`. Ruta je iza admin-weba, pa se u pregledaču koristi samo prijava kroz stranicu. Opoziv na produkciji radi se samo kad postoji sumnja na curenje.

## 3. Backup posle prvog ključa i posle svake rotacije (stavka 7)

Dok se backup ne završi, novi privatni ključ postoji samo na NAS-u. Odmah posle prvog ključa i posle svake rotacije:

```
sudo BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /opt/admin-backup/backup.sh
```

Očekuješ `BACKUP OK <UTC vreme>`. Ako baza ima ključ bez `.pem` fajla u arhivi, backup staje (svaki `key_id` iz `signing_key` mora imati `<key_id>.pem`).

Zatim sa računara, sa `key_id` novog aktivnog ključa (`curl -s https://admin.ald1n.com/v1/keys`, ključ sa `active_until: null`):

```
ssh -p <port> <korisnik>@<nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=<novi key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh' < kljucevi-identity.txt
```

Očekuješ `found <novi key_id>.pem` i `KEYS RESTORE TEST OK (...)`, a broj iz reda `archive holds N .pem files` jednak je broju redova u `signing_key` (posle prve rotacije 1, posle druge 2, dok stari ključ nije `retired` i izbačen).

Redovna rotacija je jednom godišnje. Repo nema podsetnik ni alarm za to, pa upiši datum u kalendar: 12 meseci posle prvog ključa, pa svakog sledećeg. Kontrolna tabla ima polje `keys.lastRotationAt`, ali ga ništa ne prati. Rotacija van reda radi se odmah kad postoji sumnja na curenje.

Mesečno, i posle svake rotacije, ponovi oba restore testa iz 1.5.
