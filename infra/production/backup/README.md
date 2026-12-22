# Backup Centralnog admina (produkcija, NAS)

Skripte u ovom folderu prave dve odvojene sifrovane kopije, cuvaju ih na NAS-u i salju na Google Drive. Dva probna restora proveravaju da se kopije zaista mogu otvoriti.

Nista ovde nije pokretano na pravom serveru. Imena kontejnera, putanje i rad na DSM-u su nepotvrdjeni dok vlasnik ne pokrene prvi backup i prva dva restore testa. Skripte u `infra/backup/` (age) su samo za staging.

## Sta cuvamo, kako i ko drzi kljuc

| Kopija | Sta je | Sifrovanje | Fajl kljuca (env) | Ko drzi kljuc | Gde je kopija |
| --- | --- | --- | --- | --- | --- |
| Baza | `pg_dump -Fc` baze Centralnog admina (klijenti, pretplate, licence, javni deo kljuceva) | openssl aes-256-cbc, pbkdf2 | `BACKUP_KEY_FILE` | Vlasnik. Fajl je i na NAS-u, jer ga noc cita. Kopija u menadzeru lozinki. | NAS `BACKUP_DIR/{daily,weekly}`, Drive `RCLONE_REMOTE/{daily,weekly}` |
| Potpisni kljucevi | `keys` volume (SIGNING_KEYS_DIR): privatni `<key_id>.pem` | isto, ali ZASEBNI kljuc | `KEYS_BACKUP_KEY_FILE` | Vlasnik, isto. Kopija u menadzeru lozinki, odvojena od prve. | NAS `BACKUP_DIR/keys/{daily,weekly}`, Drive `RCLONE_REMOTE/keys/{daily,weekly}` |

Pravila za oba kljuca:

- Dva kljuca moraju biti razlicita. `backup.sh` odbija da radi ako su isti fajl ili ista vrednost.
- Skripte fajl samo citaju (`openssl -pass file:`). Ne kopiraju ga, ne salju na Drive ni u Telegram, ne ispisuju u log. `test.sh` to proverava grep-om.
- Ne ide u repo, ne ide u chat. Nastaje na NAS-u (`openssl rand -base64 48 > <putanja>`, `chmod 600`), a vlasnik odmah sacuva kopiju u menadzer lozinki.
- Bez kljuca se kopija ne moze otvoriti. Kljuc koji postoji samo na NAS-u nestaje sa NAS-om.

Ogranicenje, bez uljepsavanja: noc cita fajl kljuca na NAS-u, pa ko dobije NAS dobija i kljuc i lokalne kopije. Drive-u kljuc ne treba i tamo ga nema, pa sama Drive kopija ostaje zasticena. Jaca varijanta (javni kljuc na NAS-u, privatni samo kod vlasnika) nije napravljena.

## Gubitak kljuceva potpisivanja

Sta kod i dokumentacija stvarno kazu (potvrdjeno iz `apps/admin-api/src/keys/keys.service.ts`, `keys.service.spec.ts`, `docs/runbooks/signing-key-rotation.md` i `docs/installation-api.md`):

- Kad `<key_id>.pem` aktivnog kljuca nedostaje ili ne odgovara javnom kljucu u bazi, API vraca `503 signing_key_unavailable`: nove licence se ne izdaju.
- Rotacija tada ne pomaze. Nova rotacija potpisuje novi skup STARIM aktivnim kljucem, pa i ona vraca `503 signing_key_unavailable` i nista ne menja.
- Zamenski kljuc se ne generise (runbook: "vratiti ga iz poslednje arhive kljuceva, ne praviti zamenu").
- Javni delovi su u bazi i u skupu koji klijenti vec veruju. Vec izdate licence se i dalje proveravaju, dok ne isteknu, ali se ne mogu obnoviti ni ponovo izdati.

Dakle gubitak kljuceva potpisivanja ne znaci "nova rotacija i ponovna aktivacija klijenata". Znaci da bez ove kopije nema obnove licenci. Postupak za potpuno novi koren poverenja (novi pocetni skup, novi pin u POS gateway-u i hotel hub-u, nova aktivacija instalacija) u repou nije opisan i nije proveren: NEPOTVRDJENO. Zato je kopija kljuceva vazna koliko i baza, a `restore-test-keys.sh` se radi mesecno i posle svake rotacije.

## Sta vlasnik radi jednom

1. Napravi dva fajla kljuca na NAS-u (komanda gore), na mestu van repoa, `chmod 600`. Upise putanje u `BACKUP_KEY_FILE` i `KEYS_BACKUP_KEY_FILE`.
2. Kopije oba kljuca u menadzer lozinki, pod razlicitim imenima. Nikad na Drive.
3. Podesi rclone remote za Google Drive (`rclone config`, ime npr. `gdrive`). Token ostaje u rclone konfiguraciji na serveru. Skripte ga ne sadrze i ne citaju.
4. Kopira `backup.env.example` u `backup.env` na serveru (`chmod 600`) i upise imena iz `docker ps` i `docker-compose.yml`: `PG_CONTAINER`, `PG_USER`, `PG_DB`, `KEYS_CONTAINER`, `RCLONE_REMOTE`, `BACKUP_DIR`. Podfolder za kljuceve na Drive-u je `KEYS_REMOTE_SUBDIR` (podrazumevano `keys`). Ako zeli Telegram alarm: `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID`.

Potrebno na DSM-u: `openssl` (proveriti `openssl version` i da zna `-pbkdf2`), `sha256sum`, `tar`, `curl`, `docker` i `rclone` (nije u DSM-u, instalira se po rclone uputstvu). Ako nesto fali, backup staje sa greskom na prvom pokretanju.

## Raspored (DSM Task Scheduler)

Control Panel, Task Scheduler, Create, Scheduled Task, User-defined script. Korisnik koji sme da pokrece docker. Svaki dan u 02:30.

```
BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /putanja/do/repoa/infra/production/backup/backup.sh >> /volume1/docker/admin-prod/backup.log 2>&1
```

Isto kao cron: `30 2 * * * BACKUP_ENV=... sh .../backup.sh >> ... 2>&1`.

## Sta se pravi

Po noci nastaju dva para fajlova (kopija i `.sha256`): `admin-central-<UTC>.dump.enc` i `admin-central-keys-<UTC>.tar.enc`. Vreme u imenu je UTC. Nedeljom isti parovi idu i u `weekly/`.

Plaintext ne stoji na disku: dump i tar idu kroz cev pravo u `openssl`. Obe kopije se odmah dekriptuju u cev i proveravaju: dump cita `pg_restore -l` (mora imati `schema_migrations`, `installation`, `subscription`, `license`), a u arhivi kljuceva mora postojati `<key_id>.pem` za svaki red u `signing_key` (po imenu, ne po broju). Prazan `signing_key` je greska (`BACKUP_ALLOW_EMPTY_KEYS=1` samo pre prvog kljuca).

Retencija je 14 dnevnih i 8 nedeljnih, i lokalno i na Drive-u, posebno za bazu i posebno za kljuceve. Brise se tek posle potvrdjenog uploada obe kopije (`rclone check`). Najnovija kopija svakog nivoa se nikad ne brise (najmanje 1 se cuva uvek), a brisanje na Drive-u se preskace ako najnovija kopija nije vidljiva tamo. Neuspelo brisanje je upozorenje, ne pad.

## Kako se proverava da backup radi

- Poslednja linija loga je `BACKUP OK <vreme>`, izlazni kod 0.
- `ls -l <BACKUP_DIR>/daily` i `<BACKUP_DIR>/keys/daily` imaju novi par fajlova sa danasnjim UTC datumom. Isto na Drive-u.
- Na gresku skripta izlazi sa kodom razlicitim od 0, upise `BACKUP FAILED` u log i, ako su token i chat id postavljeni, posalje Telegram poruku. Bez tokena samo izlazni kod i log. "Backup se uopste nije pokrenuo" ova skripta ne hvata; za to treba spoljna provera (otvorena odluka).

## Probni restore (mesecno, i posle svake rotacije kljuca)

Baza:

```
BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /putanja/do/repoa/infra/production/backup/restore-test.sh
```

Preuzme poslednju kopiju sa Drive-a (`... restore-test.sh local` uzima lokalnu), proveri sha256, dekriptuje u privremeni folder, napravi bazu `<PG_DB>_restoretest` u istom Postgres kontejneru, vrati dump, ispise broj redova za `schema_migrations`, `installation`, `subscription` i `license` uz broj u zivoj bazi, pa sve obrise. Odbija ciljnu bazu koja je `PG_DB` ili nema `_restoretest` u imenu. Zivoj bazi samo cita brojeve. Pada ako `schema_migrations` ima 0 redova ili vise nego zivo, ili su sve tri tabele prazne (pre prve licence `RESTORE_ALLOW_EMPTY=1`). Razlika u redovima prema zivoj bazi je normalna.

Kljucevi:

```
EXPECTED_KEY_ID=<aktivni key_id> BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /putanja/do/repoa/infra/production/backup/restore-test-keys.sh
```

Aktivni `key_id` je kljuc sa `"active_until": null` u javnom `GET https://admin.ald1n.com/v1/keys` (`payload.keys`; oblik odgovora potvrdjen iz `docs/runbooks/signing-key-rotation.md` i `keys.service.ts`). Moze i `EXPECTED_KEY_ID_FILE=<fajl, jedan key_id po redu>`. Skripta proveri sha256, dekriptuje KLJUCEM ZA KLJUCEVE u cev, izlista sadrzaj (`tar -t`) i proveri da `<key_id>.pem` postoji. Nista se ne raspakuje na disk i ne ispisuje se nijedan kljuc, samo imena fajlova. Ne proverava da je sadrzaj PEM-a ispravan.

Restore baze opterecuje isti Postgres kontejner kratko. Pustiti ga van radnog vremena.

## Kako se vraca produkcija

Skripte to ne rade same, namerno.

1. Zaustaviti `admin-api` i `admin-worker`.
2. Nabaviti kopije (Drive ili `BACKUP_DIR`), proveriti `sha256sum -c <ime>.sha256`.
3. Baza: `openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass file:<kljuc baze> -in <ime>.dump.enc -out db.dump`.
4. Napraviti novu bazu: `docker exec <PG_CONTAINER> createdb -U <PG_USER> admin_panel_new`, pa `docker exec -i <PG_CONTAINER> pg_restore -U <PG_USER> -d admin_panel_new --no-owner --exit-on-error < db.dump`.
5. Proveriti brojeve redova (isto kao restore-test).
6. Zameniti bazu: stara u `admin_panel_old`, nova u `admin_panel` (`ALTER DATABASE ... RENAME TO ...`, bez aktivnih veza).
7. Kljucevi, samo ako `keys` volume nedostaje ili je ostecen: `openssl enc -d ... -pass file:<kljuc za kljuceve> -in <ime>.tar.enc | tar -xf - -C <odrediste>`, pa `<key_id>.pem` u `SIGNING_KEYS_DIR` sa pravima 600. Nikad ne generisati zamenu.
8. Pokrenuti servise, obrisati `db.dump` (`shred -u` gde postoji), staru bazu ostaviti dok se ne potvrdi da sve radi.

## Test skripti

```
sh infra/production/backup/test.sh
```

Radi bez Dockera i bez mreze. Pokrece `shellcheck` ako postoji, inace `sh -n`. Proverava: odbijanje produkcione baze; odbijanje istog kljuca za bazu i potpisne kljuceve (i da test stvarno pada kad se ta zastita ukloni); da fajlovi kljuceva ne stoje ni u jednoj rclone, cp, mv, curl ili scp komandi; da kljuc ne stize na Drive i da sadrzaj kljuca nije u logu; retenciju i da se najnovija kopija ne brise; restore-test-keys. Tok ide kroz lazne `docker`, `rclone` i `curl`, uz pravi `openssl`, `tar` i `sha256sum`, pa dokazuje logiku, a ne rad pravog Postgresa ni Drive-a.
