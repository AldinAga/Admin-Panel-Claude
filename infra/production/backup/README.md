# Backup Centralnog admina (produkcija, NAS)

Skripte u ovom folderu prave dve odvojene kopije sifrovane age-om, cuvaju ih na NAS-u i salju na Google Drive. Dva probna restora proveravaju da se kopije zaista mogu otvoriti.

NAS drzi samo javne kljuceve (primaoce). Privatni kljucevi (identity) su kod vlasnika, van servera i van Drive-a. Backup skripta ih nikad ne cita.

Nista ovde nije pokretano na pravom serveru. Imena kontejnera, putanje, instalacija `age` i rad na DSM-u su nepotvrdjeni dok vlasnik ne pokrene prvi backup i prva dva restore testa. Skripte u `infra/backup/` (isto age, ali za staging) se na produkciji ne koriste.

## Sta cuvamo i ko drzi kljuc

| Kopija | Sta je | Primalac (na NAS-u, javno) | Privatni kljuc | Ko ga drzi | Gde je kopija |
| --- | --- | --- | --- | --- | --- |
| Baza | `pg_dump -Fc` baze Centralnog admina (klijenti, pretplate, licence, javni deo kljuceva) | `AGE_RECIPIENTS_FILE` | prvi par, `baza-identity` | Vlasnik, u menadzeru lozinki | NAS `BACKUP_DIR/{daily,weekly}`, Drive `RCLONE_REMOTE/{daily,weekly}` |
| Potpisni kljucevi | `keys` volume (SIGNING_KEYS_DIR): privatni `<key_id>.pem` | `KEYS_AGE_RECIPIENTS_FILE` | drugi, drugaciji par, `kljucevi-identity` | Vlasnik, odvojeno od prvog | NAS `BACKUP_DIR/keys/{daily,weekly}`, Drive `RCLONE_REMOTE/keys/{daily,weekly}` |

Pravila:

- Dva primaoca, dva para kljuceva. `backup.sh` odbija da radi ako dva recipient fajla dele ijednog primaoca ili su isti fajl.
- Privatni kljuc (`AGE-SECRET-KEY-...`) nikad nije na NAS-u, na Drive-u, u repou ni u chatu. `backup.sh` odbija recipient fajl u kom nadje privatni kljuc.
- Backup skripte privatni kljuc ne citaju. Restore testovi ga prime samo kroz stdin (`AGE_IDENTITY=-`, putanja do fajla se odbija) i prosledjuju age-u; ne kopiraju ga, ne ispisuju, a dekriptovan sadrzaj ide kroz cev, ne na disk. `test.sh` to proverava na lazno okruzenju: posle dekripcije i posle potrosaca toka (`tar`, `pg_restore`) trazi plaintext i privatni age kljuc u `BACKUP_DIR`, `TMPDIR`, radnom folderu i (na kraju) u `/tmp`, `/dev/shm` i `~/.cache`, a svaka od tih provera ima mutaciju koja je mora uhvatiti. To nije dokaz za pravi `age` i `docker`, nego za logiku skripti.
- Bez privatnog kljuca se kopija ne moze otvoriti, ni od koga. Kopije oba privatna kljuca u menadzeru lozinki su zato isto vazne kao sama baza.

Jedna posledica: backup ne moze da dekriptuje sopstvenu kopiju, pa pre sifrovanja proverava citljivost (`pg_restore -l`, `tar -t`, svaki `key_id` iz baze ima svoj `.pem` sa zaglavljem PRIVATE KEY). Plaintext nikad ne stoji na disku: `pg_dump` i `docker cp` se pokrecu dva puta kroz cev, jednom za proveru, jednom pravo u `age`. Da se kopije zaista otvaraju dokazuje tek restore test.

## Gubitak kljuceva potpisivanja

Sta kod i dokumentacija stvarno kazu (iz `apps/admin-api/src/keys/keys.service.ts`, `keys.service.spec.ts`, `docs/runbooks/signing-key-rotation.md` i `docs/installation-api.md`):

- Kad `<key_id>.pem` aktivnog kljuca nedostaje ili ne odgovara javnom kljucu u bazi, API vraca `503 signing_key_unavailable`: nove licence se ne izdaju.
- Rotacija tada ne pomaze. Nova rotacija potpisuje novi skup STARIM aktivnim kljucem, pa i ona vraca `503 signing_key_unavailable` i nista ne menja.
- Zamenski kljuc se ne generise (runbook: "vratiti ga iz poslednje arhive kljuceva, ne praviti zamenu").
- Javni delovi su u bazi i u skupu koji klijenti vec veruju. Vec izdate licence se i dalje proveravaju, dok ne isteknu, ali se ne mogu obnoviti ni ponovo izdati.

Dakle gubitak kljuceva potpisivanja ne znaci "nova rotacija i ponovna aktivacija klijenata". Znaci da bez ove kopije nema obnove licenci. Potpuno nov koren poverenja (novi pocetni skup, novi pin u POS gateway-u i hotel hub-u, nova aktivacija instalacija) NIJE opisan ni proveren. To je odluka vlasnika i pokrece se samo kad vlasnik zatrazi.

## Sta vlasnik radi jednom

1. Na svom racunaru (ne na NAS-u) napravi dva para kljuceva, jedan za bazu i jedan za potpisne kljuceve:
   `age-keygen -o baza-identity.txt` i `age-keygen -o kljucevi-identity.txt`. Svaka komanda ispise `Public key: age1...`.
2. Svaki fajl `*-identity.txt` (sadrzi `AGE-SECRET-KEY-...`) cuva u menadzeru lozinki, pod razlicitim imenima, i brise sa racunara. Nikad na Drive.
3. Na NAS-u napravi dva recipient fajla (obican tekst, samo javni red): jedan sa `age1...` iz prvog para, drugi iz drugog. Putanje upise u `AGE_RECIPIENTS_FILE` i `KEYS_AGE_RECIPIENTS_FILE`.
4. Instalira `age` na NAS-u. DSM ga nema u paketima: skine se zvanicni binarni fajl sa https://github.com/FiloSottile/age/releases za procesor NAS-a (linux-amd64 ili linux-arm64), proveri kontrolni zbir, kopira u `/usr/local/bin` i proveri sa `age --version`. NEPOTVRDJENO: tacan paket i putanja za konkretan NAS. Samo `age` treba NAS-u; `age-keygen` se koristi na vlasnikovom racunaru.
5. Podesi rclone remote za Google Drive kao root: `sudo rclone config` (ime npr. `gdrive`). Konfiguracija je tada u `/root/.config/rclone/rclone.conf`, pripada rootu i mora da je `600` (`sudo chmod 600 /root/.config/rclone/rclone.conf`). U `backup.env` postavi `RCLONE_CONFIG=/root/.config/rclone/rclone.conf`. Kao root skripte odbijaju rad ako ta konfiguracija ne pripada rootu, upisiva je grupi ili svetu, ili je citljiva drugima (u njoj je token, a `sftp` remote sa `ssh=` bi pokrenuo komandu kao root). Token ostaje u rclone konfiguraciji na serveru. Skripte ga ne sadrze i ne citaju.
6. Kopira `backup.env.example` u `backup.env` na serveru (`chmod 600`) i upise imena iz `docker ps` i `docker-compose.yml`: `PG_CONTAINER`, `PG_USER`, `PG_DB`, `KEYS_CONTAINER`, `RCLONE_REMOTE`, `BACKUP_DIR`. `RCLONE_REMOTE` mora imati dvotacku (`gdrive:admin-prod-backup`); bez nje rclone upisuje u lokalni folder, pa skripte takvu vrednost odbijaju. Podfolder za kljuceve na Drive-u je `KEYS_REMOTE_SUBDIR` (podrazumevano `keys`). Ako zeli Telegram alarm: `TELEGRAM_BOT_TOKEN` i `TELEGRAM_CHAT_ID`. Token je tajna: kad je u `backup.env`, fajl mora da bude `chmod 600` (skripte odbijaju fajl koji grupa ili svet mogu da citaju). `PING_URL` (mrtvacki prekidac, vidi dole) upisuje vlasnik posle pravljenja provere; i on je tajna, pa vazi isti `chmod 600`. Pi-hole na lokalnoj mrezi moze da blokira `api.telegram.org` i domen servisa za ping; isporuka se proverava jednom rucno (vidi dole).

Potrebno na DSM-u: `age`, `sha256sum`, `tar`, `curl`, `docker` i `rclone` (nije u DSM-u, instalira se po rclone uputstvu). Ako nesto fali, backup staje sa greskom na prvom pokretanju.

## Kopija skripti u folderu koji pripada rootu (pre prve upotrebe)

Raspored i OBA restore testa se pokrecu ISKLJUCIVO iz kopije skripti u `/opt/admin-backup`, ne iz klona repoa. Klon repoa menja obican korisnik (`git pull`), a skripta koja radi kao root i koju korisnik moze da izmeni znaci root za tog korisnika. Kao root skripte same odbijaju da rade ako folder skripte, `lib.sh` ili sama skripta ne pripadaju rootu ili su upisivi grupi ili svetu.

Iz klona repoa (u kome je `infra/production/backup/`), jednom i posle svake izmene skripti:

```
sudo install -o root -g root -m 0755 -d /opt/admin-backup
sudo install -o root -g root -m 0755 infra/production/backup/backup.sh infra/production/backup/restore-test.sh infra/production/backup/restore-test-keys.sh infra/production/backup/lib.sh /opt/admin-backup/
ls -l /opt/admin-backup
```

Ocekivano: cetiri fajla sa vlasnikom `root root` i pravima `-rwxr-xr-x`, folder `drwxr-xr-x root root`. Ako DSM nema `install` (NEPOTVRDJENO): `sudo mkdir -p /opt/admin-backup`, `sudo cp` ista cetiri fajla, pa `sudo chown -R root:root /opt/admin-backup` i `sudo chmod 0755 /opt/admin-backup /opt/admin-backup/*`. `/opt` mora da pripada rootu i da nije upisiv drugima (roditeljski folderi se ne proveravaju skriptom). Kad se skripte u repou promene, kopija se NE menja sama: komande iznad se ponove, a `sha256sum infra/production/backup/*.sh /opt/admin-backup/*.sh` pokazuje da li su iste.

## Raspored (DSM Task Scheduler)

Control Panel, Task Scheduler, Create, Scheduled Task, User-defined script, korisnik `root` (alternativa: korisnik koji sme da pokrece docker, vidi dole). Svaki dan u 02:30.

```
BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /opt/admin-backup/backup.sh >> /volume1/docker/admin-prod/backup.log 2>&1
```

Isto kao cron (root crontab): `30 2 * * * BACKUP_ENV=... sh /opt/admin-backup/backup.sh >> ... 2>&1`.

## Sta se pravi

Po noci nastaju dva para fajlova (kopija i `.sha256`): `admin-central-<UTC>.dump.age` i `admin-central-keys-<UTC>.tar.age`. Vreme u imenu je UTC. Nedeljom isti parovi idu i u `weekly/`.

Retencija je 14 dnevnih i 8 nedeljnih, i lokalno i na Drive-u, posebno za bazu i posebno za kljuceve. Brise se tek posle potvrdjenog uploada obe kopije (`rclone check`). Najnovija kopija svakog nivoa se nikad ne brise (najmanje 1 se cuva uvek), a brisanje na Drive-u se preskace ako najnovija kopija nije vidljiva tamo. Neuspelo brisanje je upozorenje, ne pad. Prazan `signing_key` je greska (`BACKUP_ALLOW_EMPTY_KEYS=1` samo pre prvog kljuca).

## Kako se proverava da backup radi

- Poslednja linija loga je `BACKUP OK <vreme>`, izlazni kod 0.
- `ls -l <BACKUP_DIR>/daily` i `<BACKUP_DIR>/keys/daily` imaju novi par fajlova sa danasnjim UTC datumom. Isto na Drive-u.
- Na gresku skripta izlazi sa kodom razlicitim od 0, upise `BACKUP FAILED` u log i, ako su token i chat id postavljeni, posalje Telegram poruku. Bez tokena samo izlazni kod i log.
- Izuzetak: kad `backup.env` odbije kao nebezbedan (token ili `PING_URL` koje grupa ili svet mogu da citaju, ili fajl koji nije vas), skripta pre izlaza brise `TELEGRAM_BOT_TOKEN` i `PING_URL` iz okruzenja, pa ta jedna greska NE salje Telegram poruku ni ping; ostaje samo izlazni kod i `BACKUP FAILED` u logu. Takav pad vidi alarm Centralnog admina: `backup.sh` u tom slucaju ne upise `last-success.json`, pa admin-api posle 26 sati (`BACKUP_STALE_AFTER_HOURS`) javi "backup stariji od 26 h" (i spoljni mrtvacki prekidac, jer ping `/ok` izostane). Zato `BACKUP_STATUS_DIR` mora biti podesen u `backup.env` i montiran u admin-api.
- Prva isporuka alarma se proverava rucno, jednom: pokrenuti `backup.sh` sa pogresnim `PG_CONTAINER` u kopiji `backup.env` i videti da poruka stize na Telegram (posle toga obrisati kopiju). Bez toga nije potvrdjeno da `api.telegram.org` prolazi kroz Pi-hole.
- Mrtvacki prekidac (`PING_URL`): alarm koji salje sama skripta ne pomaze u noci kad se skripta uopste ne pokrene (NAS ugasen, Task Scheduler iskljucen, skripta se ne ucita). Zato `backup.sh` javlja spoljnoj proveri: GET na `PING_URL` na pocetku (`/start`), posle proverenog uploada obe kopije (bez sufiksa) i pri gresci (`/fail`). Servis (healthchecks.io ili slican) sam posalje obavestenje kad ping izostane.
  - Vlasnik pravi nalog i proveru; tim nista ne pravi. Podesavanje provere: period 1 dan, grace 6 sati (backup ide u 02:30, pa alarm stize oko 08:30), obavestenje na Telegram ili e-postu. Ping-URL (`https://.../<uuid>`) vlasnik upisuje u `backup.env` kao `PING_URL=`.
  - `PING_URL` je tajna (ko ga zna, moze da javi lazno "OK"): `backup.env` mora biti `chmod 600` (skripte odbijaju fajl koji grupa ili svet mogu da citaju), a URL se nikad ne ispisuje: ni u logu, ni u Telegram poruci, ni u argumentima `curl`-a (ide kroz stdin). Mora biti `http(s)://` bez razmaka, navodnika, `?` i `#`; drugacija vrednost se odbija na startu.
  - Bez `PING_URL` backup radi, ali na svakom pokretanju upise `WARNING: PING_URL is not set: dead man switch disabled`. Za produkciju se smatra obaveznim.
  - Ping koji ne stigne (curl: 10 s, 2 ponavljanja) ne obara backup. U logu je `warning: ping failed`, a Telegram poruka kaze `ping failed` (uspesan backup: "backup OK ... but ping failed"; neuspeo: "FAILED ..., ping failed").
  - Provera: pokrenuti `backup.sh` sa `PING_URL` i videti u servisu zeleni ping; pa jednom sa pogresnim `PG_CONTAINER` i videti `/fail`. NEPOTVRDJENO dok vlasnik to ne uradi: test.sh koristi lazni `curl`.
  - Alternativa bez servisa: dnevna Telegram poruka "backup OK" sa drugog uredjaja.

## Probni restore (mesecno, i posle svake rotacije kljuca)

Privatni kljuc daje vlasnik privremeno, samo za ovaj test, i on nikad ne postaje fajl na NAS-u. Vlasnik ga sa SVOG racunara salje kroz SSH na stdin (`AGE_IDENTITY=-`); fajl `baza-identity.txt` stoji samo na njegovom racunaru (ili ga iz menadzera lozinki ubaci u cev):

```
ssh <nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < baza-identity.txt
```

To je identity baze. Za kljuceve isto, sa identity-jem za kljuceve:

```
ssh <nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=<aktivni key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh' < kljucevi-identity.txt
```

Skripte kljuc samo prosledjuju age-u (`-i -`), ne kopiraju ga i ne ispisuju. Prihvata se SAMO `AGE_IDENTITY=-`; putanja do fajla se odbija.

Obe komande iznad koriste `sudo -n` (bez lozinke: ssh nema terminal pa `sudo` ne bi mogao da pita; bez NOPASSWD pravila dobija se greska "a password is required", ne visi) iz drugog dela ovog odeljka (`env_keep` za `AGE_IDENTITY` i `EXPECTED_KEY_ID`, `BACKUP_ENV` se ne prosledjuje, koristi se podrazumevana putanja). Na DSM-u `docker` obicno traži root. Dve mogucnosti, obe NEPOTVRDJENE na DSM-u, a obe znace da korisnik koji pokrece skriptu ima root-ekvivalentna prava:

- Korisnik u grupi `docker`: grupa `docker` je ekvivalentna rootu (kontejner sa montiranim `/` daje root nad NAS-om). Daje se samo nalogu kome se veruje kao rootu.
- `sudo` bez lozinke (NOPASSWD). NE `sudo env ... sh`: pravilo za `env` bi znacilo "bilo koja komanda kao root". Pravilo mora da navede tacnu komandu i skriptu, a skripta, folder `/opt/admin-backup/` i `/bin/sh` moraju da pripadaju rootu i da nisu upisivi korisniku (inace je NOPASSWD na skripti koju korisnik moze da menja isto sto i root). Primer za `visudo -f /etc/sudoers.d/admin-backup` (`backupop` je nalog koji se prijavljuje kroz ssh; putanje su primer):

```
Defaults:backupop env_keep += "AGE_IDENTITY EXPECTED_KEY_ID EXPECTED_KEY_ID_FILE"
backupop ALL=(root) NOPASSWD: /bin/sh /opt/admin-backup/restore-test.sh, /bin/sh /opt/admin-backup/restore-test-keys.sh
```

  Poziv je onda `ssh <nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < baza-identity.txt` (sudo prosledjuje `AGE_IDENTITY` kroz `env_keep`; `BACKUP_ENV` se ne prosledjuje, koristi se podrazumevana putanja `/volume1/docker/admin-prod/backup.env`). Skripte se pokrecu samo iz kopije u `/opt/admin-backup` (vidi gore), nikad iz klona repoa.

Kad skripta radi kao root, prvi izvrsni red svake skripte fiksira `PATH` i proverava (pre ucitavanja `lib.sh`, bez ijednog spoljnog programa osim `/usr/bin/id`, `ls` i `cut` sa fiksnog PATH-a) da folder skripte, `lib.sh` i sama skripta pripadaju rootu i nisu upisivi grupi ni svetu. Dalje ona NE uzima `DOCKER`, `AGE` iz okruzenja procesa (`PATH` je `/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`); vrednosti mogu da stoje samo u `backup.env`. Takodje odbija da pokrene `docker`, `age` ili `rclone` koji ne pripada rootu ili je upisiv grupi ili svetu. Za `backup.env` vazi isto: mora da pripada korisniku koji pokrece skriptu (kao `sudo`, root) i ne sme biti upisiv grupi ni svetu; ako sadrzi token, ni citljiv (`chmod 600`). Stdin sa kljucem prolazi kroz `sudo` nepromenjen (NEPOTVRDJENO). Dok traje backup ili drugi restore test, pokretanje se odbija (lock folder `.lock.d` u `BACKUP_DIR`, samo mkdir, bez `flock`; zastareo lock mrtvog procesa se preuzima, proces drugog korisnika se racuna kao ziv). Prekinut raniji test ostavlja radni folder `.restore.*` ili bazu `<PG_DB>_restoretest`: oba se brisu na pocetku sledeceg pokretanja.

`restore-test.sh` preuzme poslednju kopiju sa Drive-a (`... restore-test.sh local` uzima lokalnu), proveri sha256, dekriptuje u cev, vrati u privremenu bazu `<PG_DB>_restoretest` u istom Postgres kontejneru, ispise broj redova za `schema_migrations`, `installation`, `subscription` i `license` uz broj u zivoj bazi, pa obrise privremenu bazu. Odbija ciljnu bazu koja je `PG_DB` ili nema `_restoretest` u imenu. Zivoj bazi samo cita brojeve. Pada ako `schema_migrations` ima 0 redova ili vise nego zivo, ili su sve tri tabele prazne (pre prve licence `RESTORE_ALLOW_EMPTY=1`). Razlika u redovima prema zivoj bazi je normalna. Oba restore testa upozore (`WARN: newest copy ... is N hours old`, izlazni kod se ne menja) kad je najnovija kopija starija od `RESTORE_WARN_AGE_HOURS` (podrazumevano 48): znak da nocni backup ne radi, a test ipak prolazi nad starom kopijom. Opterecuje isti Postgres kratko, pa van radnog vremena.

`restore-test-keys.sh`: aktivni `key_id` je kljuc sa `"active_until": null` u javnom `GET https://admin.ald1n.com/v1/keys` (`payload.keys`; oblik potvrdjen iz `docs/runbooks/signing-key-rotation.md` i `keys.service.ts`). Moze i `EXPECTED_KEY_ID_FILE=<fajl, jedan key_id po redu>`. Skripta proveri sha256, dekriptuje u cev, izlista sadrzaj (`tar -t`) i proveri da `<key_id>.pem` postoji. Nista se ne raspakuje na disk i ne ispisuje se nijedan kljuc, samo imena fajlova. Ne proverava da je sadrzaj PEM-a ispravan.

## Kako se vraca produkcija

Skripte to ne rade same, namerno. Treba privatni kljuc iz menadzera lozinki, privremeno.

Sve komande ispod se pokrecu u root shell-u na NAS-u: `ssh -t <nas>`, pa `sudo -i` (sudo trazi lozinku, pa je potreban terminal, zato `-t`). Kopije su `600` i pripadaju rootu (umask skripti), pa ih obican korisnik ne moze da procita. Privatni kljuc se ne cuva u fajlu: `age -d -i -` ga cita sa terminala, vlasnik ga nalepi iz menadzera lozinki i pritisne Ctrl-D. (Ako sudo za tvog korisnika radi bez lozinke, moze i `ssh <nas> 'sudo -n ...' < identity.txt` kao kod restore testova, ali ovde je jednostavnije nalepiti.) Promenljive `$IMG`, `$d`, `$rc` postavlja i koristi root shell na NAS-u, nista se ne siri na vlasnikov racunar.

1. Zaustaviti `admin-api` i `admin-worker`.
2. Nabaviti kopije i proveriti zbir PRE `age -d`. Baza je u `daily/`, kljucevi u `keys/daily/` (`KEYS_REMOTE_SUBDIR`, podrazumevano `keys`), obe sa fajlom `.sha256` pored. Lokalno: `<BACKUP_DIR>/daily/` i `<BACKUP_DIR>/keys/daily/`. Sa Drive-a, u privremeni folder samo za root (`<UTC>` je vreme iz imena kopije; kljucevi samo ako treba korak 7):

   ```
   d=$(mktemp -d /volume1/docker/admin-prod/restore.XXXXXX); cd "$d"
   export RCLONE_CONFIG=<putanja iz backup.env>
   rclone copy <RCLONE_REMOTE>/daily "$d" --include "admin-central-<UTC>.dump.age*"
   rclone copy <RCLONE_REMOTE>/keys/daily "$d" --include "admin-central-keys-<UTC>.tar.age*"
   sha256sum -c admin-central-<UTC>.dump.age.sha256
   sha256sum -c admin-central-keys-<UTC>.tar.age.sha256
   ```

   Svaka `sha256sum -c` mora da ispise `OK`; ako ne, kopija je ostecena i ne ide dalje. U koracima 4 i 7 `<ime>` je ime fajla iz ovog foldera (`admin-central-<UTC>.dump.age`, odnosno `admin-central-keys-<UTC>.tar.age`). Posle oporavka `cd /; rm -rf "$d"` (u folderu su samo sifrovane kopije).3. Napraviti novu bazu: `docker exec <PG_CONTAINER> createdb -U <PG_USER> admin_panel_new`.
4. Baza, iz foldera `$d` (korak 2) tek posle `sha256sum -c ... OK`, bez plaintext fajla na disku: `age -d -i - <ime>.dump.age | docker exec -i <PG_CONTAINER> pg_restore -U <PG_USER> -d admin_panel_new --no-owner --exit-on-error`. Lepi se identity baze (ne kljuceva), pa Ctrl-D. Posle komande `echo $?` mora da ispise `0` (to je izlazni kod `pg_restore`; ako je `age` odbio identity, `pg_restore` dobija prazan ulaz i javlja gresku).
5. Proveriti brojeve redova (isto kao restore-test, tabele `schema_migrations`, `installation`, `subscription`, `license`).
6. Zameniti bazu, bez aktivnih veza (servisi su zaustavljeni): `docker exec <PG_CONTAINER> psql -U <PG_USER> -d postgres -c 'ALTER DATABASE <PG_DB> RENAME TO admin_panel_old' -c 'ALTER DATABASE admin_panel_new RENAME TO <PG_DB>'`.
7. Kljucevi, samo ako `keys` volume nedostaje ili je ostecen. Plaintext `.pem` ne sme da postane fajl na hostu (NAS), pa arhiva ide kroz cev pravo u kontejner. Arhiva sadrzi folder `keys/`, pa je odrediste roditelj od `KEYS_PATH` (podrazumevano `/var/lib/admin-panel/keys`, roditelj `/var/lib/admin-panel/`). `docker exec` ovde ne vazi: kontejner je zaustavljen (korak 1), a `chown` ne radi ni u pokrenutom kontejneru sa `cap_drop: ALL`. Pomocne komande rade u privremenom kontejneru nad istim volume-om, kao root, iz iste slike (`--entrypoint sh`, da slika ne pokrene svoj program):

   ```
   IMG=$(docker inspect -f '{{.Config.Image}}' <KEYS_CONTAINER>)
   ```

   a) Stare `.pem` fajlove ne brisati nego sklonuti, da se vidi sta je novo (folder se pravi u volume-u, nikad na NAS-u):

   ```
   docker run --rm -u 0 --entrypoint sh --volumes-from <KEYS_CONTAINER> "$IMG" -c 'd=/var/lib/admin-panel/keys/old-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$d" && ls /var/lib/admin-panel/keys/*.pem > /dev/null 2>&1 && mv /var/lib/admin-panel/keys/*.pem "$d"/; ls /var/lib/admin-panel/keys/*.pem 2>/dev/null | wc -l'
   ```

   Ocekivano: ispisano `0` (u `keys/` vise nema nijednog `.pem`). Ako je volume prazan, nema sta da se premesti i to je u redu.

   b) Oporavak, iz foldera `$d` iz koraka 2, tek posle `sha256sum -c ... OK` za kljuceve. Cev nema `pipefail` na DSM-u, a pogresan identity moze da vrati izlazni kod 0 pa stari fajlovi izgledaju kao novi. Zato se izlazni kod `age` cuva u pomocnom fajlu (bez tajni) i proverava se posebno. Lepi se identity kljuceva, pa Ctrl-D:

   ```
   rc=$(mktemp); ( age -d -i - <ime>.tar.age || echo 1 > "$rc" ) | docker cp - <KEYS_CONTAINER>:/var/lib/admin-panel/; cprc=$?; [ ! -s "$rc" ] && echo "age OK" || echo "age FAILED"; echo "docker cp exit: $cprc"; rm -f "$rc"
   ```

   Ocekivano: `age OK` i `docker cp exit: 0`. Bilo sta drugo znaci da oporavak nije uspeo (stari fajlovi su sacuvani u `old-<UTC>`; vratiti ih sa `mv`).

   c) Provera da su fajlovi stvarno novi i ispravni, bez plaintext fajla na hostu (samo imena, vlasnik, prava, ne sadrzaj):

   ```
   docker run --rm -u 0 --entrypoint sh --volumes-from <KEYS_CONTAINER> "$IMG" -c 'ls -l /var/lib/admin-panel/keys; stat -c "%U %a %n" /var/lib/admin-panel/keys/*.pem'
   ```

   Ocekivano: za svaki `key_id` iz `signing_key` postoji `<key_id>.pem` (pored foldera `old-<UTC>`), vlasnik je korisnik pod kojim radi `admin-api`, prava `600`. Broj `.pem` fajlova mora da bude jednak broju iz linije `archive holds N .pem files` u izlazu `restore-test-keys.sh` nad istom kopijom (pokrenuti ga posle, kao u delu Probni restore). Ako vlasnik ili prava nisu ispravni: `docker run --rm -u 0 --entrypoint sh --volumes-from <KEYS_CONTAINER> "$IMG" -c 'chown <korisnik> /var/lib/admin-panel/keys/*.pem; chmod 600 /var/lib/admin-panel/keys/*.pem'`. Pa `GET /v1/keys`. NEPOTVRDJENO: da `docker run --volumes-from` nad zaustavljenim kontejnerom vidi isti volume, da slika ima `sh`, `date`, `stat -c` (distroless nema), da je `keys/` poseban volume ili podfolder volume-a (od toga zavisi gde `old-<UTC>` ostaje), da `docker cp -` cuva vlasnika i prava iz arhive i da odrediste `/var/lib/admin-panel/` postoji u zaustavljenom kontejneru. Nikad ne generisati zamenu.
8. Pokrenuti servise. Staru bazu ostaviti dok se ne potvrdi da sve radi. Na NAS-u ne ostaje nijedan identity ni plaintext fajl. Izaci iz root shell-a (`exit`).
## Test skripti

```
sh infra/production/backup/test.sh        # ili iz korena repoa: pnpm run test:backup
```

CI trenutno NE pokrece ove testove (`pnpm test` ne zove `test:backup`, a `.github/workflows` ovaj PR ne dira). Tacan korak za vlasnika, kao novi job u workflow fajlu (ubuntu ima `shellcheck`, `sh` je dash; ne treba `pnpm install`):

```yaml
  backup-scripts:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Backup scripts (tests and shellcheck)
        run: |
          sh infra/production/backup/test.sh
          shellcheck -s sh -S warning infra/production/backup/*.sh
```

Korak radi sa `CI=true` (GitHub Actions to postavlja): tada `shellcheck` mora da postoji, a preskakanje odeljaka testa (nema `tar` ili `sha256sum`, `chmod` ne postavlja bitove) je greska, ne preskok. Lokalno bez `CI` se to samo prijavljuje. Nivo `-S warning` je izabran da stilske primedbe ne obore korak; `shellcheck` nikad nije pokrenut nad ovim skriptama (nije bio dostupan), pa prvi CI prolaz moze da trazi ispravke.

NEPOTVRDJENO: test.sh je na Linuxu/dash-u pokretan samo kroz Git sh na Windowsu; prvi CI prolaz moze da otkrije razlike.

Radi bez Dockera i bez mreze. Pokrece `shellcheck` ako postoji, inace `sh -n`. Plaintext dump i privatni kljucevi ne stoje na disku (idu kroz cevi), pa ih prekid (KILL, restart, nestanak struje) ne moze ostaviti; u radnom folderu ostaju samo sifrovane kopije, prazne oznake i dva popisa imena (`toc.txt` sa imenima tabela i `keys.lst` sa imenima fajlova iz arhive, bez sadrzaja). Test to proverava usred rada i posle HUP-a, za backup i za oba restore testa. Backup i restore testovi dele lock, a zaostali radni folderi se brisu na pocetku. Proverava: da u skriptama nema openssl-a ni simetricnog kljuca; da `backup.sh` ne pominje privatni kljuc; da se privatni kljuc samo prosledjuje age-u (`-i`), nikad rclone-u, cp, mv ni curl-u; odbijanje produkcione baze; odbijanje istog i zajednickog primaoca (i da test pada kad se ta zastita ukloni); retenciju i da se najnovija kopija ne brise; oba restore testa, ukljucujuci da pogresan privatni kljuc ne otvara kopiju, nula migracija, vise migracija nego u zivoj bazi, sve prazne tabele, pad `pg_restore`-a posle uspesne dekripcije i ostecenu kopiju baze (sha256); HUP usred oba restore testa; da skripta kao root ignorise `DOCKER`, `AGE`, `RCLONE` iz okruzenja; token u `backup.env` (stdin curl-a, dozvole fajla). Svaka od tih zastita ima mutaciju koja je uklanja i mora da padne. Koristi LAZNI `age` (ROT13 sa zaglavljem i proverom para primalac/identity), lazne `docker`, `rclone` i `curl`, uz pravi `tar` i `sha256sum`. Dokazuje logiku skripti, ne rad pravog age-a, Postgresa ni Drive-a.
