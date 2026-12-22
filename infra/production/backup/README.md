# Backup baze Centralnog admina (produkcija, NAS)

Skripte u ovom folderu prave sifrovanu kopiju baze, cuvaju je na NAS-u i salju na Google Drive. Probni restore proverava da se kopija zaista moze vratiti.

Nista ovde nije pokretano na pravom serveru. Imena kontejnera, putanje i rad na DSM-u su nepotvrdjeni dok vlasnik ne pokrene prvi backup i prvi restore-test.

Ovo pokriva samo bazu. Potpisni kljucevi (`keys` volume) nisu u ovoj skripti; za njih postoji `infra/backup/` (age, pisano za staging) i taj deo treba odluciti odvojeno.

## Fajlovi

- `backup.sh`: pg_dump u custom formatu, sifrovanje, sha256, retencija, rclone na Drive.
- `restore-test.sh`: preuzme poslednju kopiju, proveri sha256, vrati u privremenu bazu, uporedi brojeve, obrise sve.
- `lib.sh`: zajednicke funkcije (log, Telegram alarm, brisanje).
- `backup.env.example`: primer konfiguracije.
- `test.sh`: test bez Dockera i bez mreze.

## Sta vlasnik radi jednom

1. Napravi fajl sa lozinkom za sifrovanje na NAS-u, na mestu van repoa, i zakljuca ga:
   `openssl rand -base64 48 > <putanja>` pa `chmod 600 <putanja>`. Putanju upisuje u `BACKUP_KEY_FILE`.
2. Odmah sacuva kopiju tog fajla u menadzer lozinki. Bez kljuca kopije na Drive-u se ne mogu otvoriti, a kljuc koji stoji samo na NAS-u nestaje sa NAS-om.
3. Podesi rclone remote za Google Drive (`rclone config`, ime npr. `gdrive`). Token ostaje u rclone konfiguraciji na serveru. Skripta ga ne sadrzi i ne cita.
4. Kopira `backup.env.example` u `backup.env` na serveru (`chmod 600`), upise imena iz `docker ps` i `docker-compose.yml`: `PG_CONTAINER`, `PG_USER`, `PG_DB`, `RCLONE_REMOTE`, `BACKUP_DIR`. Ako zeli Telegram alarm: `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID`.

Kljuc se nikad ne kopira na Drive, ne ide u repo, ne ide u chat i ne ide u log. Skripte ga samo citaju (`openssl -pass file:`). To proverava `test.sh`.

Potrebno na DSM-u: `openssl` (ima ga DSM; proveriti `openssl version`), `sha256sum`, `curl`, `docker` i `rclone` (nije u DSM-u, instalira se po rclone uputstvu). Ako `openssl` ne podrzava `-pbkdf2`, backup stane sa greskom na prvom pokretanju.

## Raspored (DSM Task Scheduler)

Control Panel, Task Scheduler, Create, Scheduled Task, User-defined script. Korisnik koji sme da pokrece docker. Svaki dan u 02:30.

```
BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /putanja/do/repoa/infra/production/backup/backup.sh >> /volume1/docker/admin-prod/backup.log 2>&1
```

Isto kao cron: `30 2 * * * BACKUP_ENV=... sh .../backup.sh >> ... 2>&1`.

## Sta se pravi

U `BACKUP_DIR/daily/` nastaju dva fajla po noci: `admin-central-YYYYMMDDTHHMMSSZ.dump.enc` i isti naziv sa `.sha256`. Vreme u imenu je UTC. Nedeljom ista dva fajla idu i u `weekly/`. Isti folderi (`daily`, `weekly`) postoje i na Drive-u.

Retencija je 14 dnevnih i 8 nedeljnih, i lokalno i na Drive-u (`KEEP_DAILY`, `KEEP_WEEKLY`). Brise se tek posle potvrdjenog uploada (`rclone check`). Neuspelo brisanje je upozorenje, ne pad.

Plaintext dump ne stoji na disku: `pg_dump` ide pravo u `openssl`. Posle toga se kopija dekriptuje u cev i procita se sa `pg_restore -l`, a lista mora da sadrzi `schema_migrations`, `installation`, `subscription` i `license`.

## Kako se proverava da backup radi

- Poslednja linija loga je `BACKUP OK <vreme>`, izlazni kod 0.
- `ls -l <BACKUP_DIR>/daily` ima novi par fajlova, a ime nosi danasnji UTC datum.
- Na Drive-u u `daily/` je isti par.
- Na gresku skripta izlazi sa kodom razlicitim od 0, upise `BACKUP FAILED` u log i, ako su `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID` postavljeni, posalje poruku. Bez tokena nema poruke, samo izlazni kod i log. Za "backup se uopste nije pokrenuo" treba spoljna provera (npr. dead-man ping); ova skripta to ne radi.

## Probni restore

Mesecno, i posle svake promene sifrovanja ili Drive-a:

```
BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /putanja/do/repoa/infra/production/backup/restore-test.sh
```

Podrazumevano preuzima poslednju kopiju sa Drive-a, pa proverava i sam upload. `... restore-test.sh local` koristi lokalnu kopiju.

Skripta proveri sha256, dekriptuje u privremeni folder, napravi bazu `<PG_DB>_restoretest` u istom Postgres kontejneru, vrati dump, ispise broj redova za `schema_migrations`, `installation`, `subscription` i `license` uz broj u zivoj bazi, pa obrise privremenu bazu i folder. Zivoj bazi samo cita brojeve. Odbija ciljnu bazu koja je `PG_DB` ili nema `_restoretest` u imenu.

Pada ako: sha256 ne odgovara, kljuc ne otvara kopiju, `schema_migrations` je prazna ili ima vise migracija nego zivo, ili su `installation`, `subscription` i `license` sve prazne (pre prve licence: `RESTORE_ALLOW_EMPTY=1`). Razlika u brojevima redova prema zivoj bazi je normalna, jer se zivoj baza menja posle backupa.

Restore opterecuje isti Postgres kontejner kratko. Pustiti ga van radnog vremena.

## Kako se vraca produkcija

Skripta to ne radi sama, namerno.

1. Zaustaviti `admin-api` i `admin-worker`.
2. Nabaviti kopiju (Drive ili `BACKUP_DIR`), proveriti `sha256sum -c <ime>.sha256`.
3. Dekriptovati: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:<kljuc> -in <ime>.dump.enc -out db.dump`.
4. Napraviti novu bazu: `docker exec <PG_CONTAINER> createdb -U <PG_USER> admin_panel_new`.
5. Vratiti: `docker exec -i <PG_CONTAINER> pg_restore -U <PG_USER> -d admin_panel_new --no-owner --exit-on-error < db.dump`.
6. Proveriti brojeve redova (isto kao restore-test).
7. Zameniti bazu: preimenovati staru u `admin_panel_old`, novu u `admin_panel` (`ALTER DATABASE ... RENAME TO ...`, bez aktivnih veza), pa pokrenuti servise.
8. Obrisati `db.dump` (`shred -u` gde postoji). Staru bazu ostaviti dok se ne potvrdi da sve radi.

Potpisni kljucevi se vracaju odvojeno, iz kopije `infra/backup/` ili iz menadzera lozinki; dump baze ih ne sadrzi.

## Test skripti

```
sh infra/production/backup/test.sh
```

Radi bez Dockera i bez mreze. Pokrece `shellcheck` ako postoji, inace `sh -n`. Proverava da `restore-test.sh` odbija produkcionu bazu, da fajl kljuca ne stoji ni u jednoj rclone, cp, curl ili scp komandi i da token ne dospeva u argumente ni u log. Tok `backup.sh` ide kroz lazne `docker`, `rclone` i `curl`, uz pravi `openssl`, pa dokazuje logiku (sifrovanje, sha256, retencija, izlazni kodovi), a ne rad pravog Postgresa ni Drive-a.
