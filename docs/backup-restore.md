# Šifrovana rezervna kopija i vežba oporavka

Noću se u 02:30 prave dva šifrovana fajla i šalju na Google Drive: baza `admin_panel` (`pg_dump -Fc`) i folder sa privatnim
potpisnim ključevima (`/var/lib/admin-panel/keys`, fajlovi `<key_id>.pem`). Uvek idu u paru, jer baza bez ključeva ne
može da izdaje licence (vidi `docs/staging-runbook.md`, "Backup and restore"). Skripte su u `infra/backup/`.

CA kao poseban servis ne postoji. Njeno stanje su signing ključevi u `keys` volumenu i redovi `signing_key` i `key_set` u bazi,
pa je ovo sve što treba čuvati.

## Izbor alata: age

1. `age` šifruje samo javnim ključem (recipient), pa server nikad ne drži ono čime se dešifruje; rclone crypt traži lozinku na samom serveru.
2. Privatni ključ je jedna linija teksta koja staje na papir i može da se prekuca; `docs/production-deploy-plan.md` (odeljak 7) već računa na `age`.
3. `rclone` ostaje samo prevoznik (upload, provera, brisanje), bez šifrovanja.

## Šta ne sme nikad na Drive ni u repo

Privatni age ključ, rclone konfiguracija (`rclone.conf` sa OAuth tokenom) i `backup.env`. U repou je samo `backup.env.example`
sa javnim `age1...` redom kao mestom za upis.

## Jednokratno podešavanje (vlasnik)

**1. Ključ za šifrovanje, na vašem računaru, ne na serveru.**

```
age-keygen -o admin-backup-key.txt
```

Fajl ima red `# public key: age1...` i red koji počinje sa `AGE-SECRET-KEY-1`. Odštampajte ceo fajl na lokalnom štampaču
(ne preko oblaka), u dva primerka, i čuvajte ih odvojeno na zatvorenom mestu. Zatim prekucajte tajni red sa papira u probni
fajl i proverite da radi (`age-keygen -y probni.txt` mora da ispiše isti `age1...`), pa obrišite i `admin-backup-key.txt`
i probni fajl. Ako ključ ostane samo na papiru, to je u redu; ako ga stavljate i u menadžer lozinki, to je vaša odluka, ali ne na Drive.
Bez ovog ključa kopije se ne mogu otvoriti, ni vi ni mi.

Na server ide samo javni red:

```
age-keygen -y admin-backup-key.txt > backup-recipients.txt     # na vašem računaru, pa prenesite fajl
```

Drugi primalac (druga osoba ili drugi papir) se dodaje kao novi red u isti fajl.

**2. Google Drive za rclone, na serveru.** Na NAS-u, kao korisnik koji pokreće posao:

```
rclone config --config /volume1/ci/admin-panel/rclone.conf
```

Novi remote `gdrive`, tip `drive`. Birajte `scope = drive.file` (rclone vidi samo fajlove koje je sam napravio), svoj `client_id`
i `client_secret` iz Google Cloud konzole, a OAuth ekran prebacite na **"In production"**: u režimu "Testing" token ističe za 7 dana
i kopije tiho staju. Na kraju `chmod 600 /volume1/ci/admin-panel/rclone.conf`. Token ostaje samo u tom fajlu.

**3. Podešavanje i prvi test.**

```
cp infra/backup/backup.env.example /volume1/ci/admin-panel/backup.env && chmod 600 /volume1/ci/admin-panel/backup.env
# upišite putanje; backup-recipients.txt stavite pored
BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/backup.sh; echo "izlaz: $?"
```

Mora da piše `BACKUP OK`, izlaz `0`, a u Drive-u folderi `daily/` (a nedeljom i `weekly/`) sa dva `.age` fajla.

**4. Raspored.** Jedna od tri varijante, sve zovu isti skript:

- Synology: DSM, Control Panel, Task Scheduler, Create, User-defined script, korisnik koji sme `docker`, dnevno u 02:30, komanda
  `BACKUP_ENV=/volume1/ci/admin-panel/backup.env /volume1/ci/admin-panel/src/infra/backup/backup.sh >> /volume1/ci/admin-panel/backup.log 2>&1`.
  Uključite "Send run details by email only when the script terminates abnormally": to je alarm dok nema Telegrama.
- Linux sa systemd-om: `infra/backup/systemd/admin-backup.service` i `.timer` u `/etc/systemd/system/`, pa `systemctl enable --now admin-backup.timer`.
- Cron: `30 2 * * * BACKUP_ENV=/opt/admin-panel/backup.env /opt/admin-panel/repo/infra/backup/backup.sh >> /var/log/admin-backup.log 2>&1`.

Skript koristi `docker exec` i `docker cp` na već pokrenutim kontejnerima, pa ne pokreće nove i ne izaziva Synology mejl "stopped unexpectedly".

## Kako skript radi i šta znači izlazni kod

Izlaz `0` znači: dump je bar `MIN_DB_BYTES` velik i `pg_restore -l` u njemu vidi podatke tabela; folder sa ključevima ima toliko `.pem`
fajlova koliko `signing_key` ima redova; oba fajla su šifrovana, otpremljena i `rclone check` potvrđuje da se kopija na Drive-u
poklapa. Bilo šta drugo je izlaz različit od `0` i poruka `BACKUP FAILED` u logu. Taj izlazni kod je ono što će kasnije Telegram alarm hvatati.

Čuva se 14 dnevnih i 8 nedeljnih parova (nedelja ide u oba skupa), plus 3 poslednja na NAS-u. Brisanje ide po broju, ne po starosti, i
tek posle uspešnog otpremanja, pa dugi prekid ne briše poslednje dobre kopije. Nešifrovan dump i tar postoje samo u privremenom
folderu tokom rada skripta, na istom NAS-u koji i inače drži te podatke.

## Vežba oporavka

Prvi put odmah posle prvog uspešnog backupa, zatim jednom u kvartalu i posle svake izmene backupa. Kopija koju niko nije vratio je nagađanje.

1. Uzmite papir i prekucajte tajni red u privremeni fajl na serveru: `umask 077; read -r k; echo "$k" > /tmp/id.txt`
   (nalepite red, Enter). Prekucavanje je i provera da je papir čitljiv.
2. Pokrenite:

```
AGE_IDENTITY=/tmp/id.txt BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/restore-drill.sh; echo "izlaz: $?"
rm -f /tmp/id.txt
```

Skripta skida najnoviji par sa Drive-a (ne lokalni, da se proveri i kopija), dešifruje, puni praznu probnu bazu
`admin_panel_restorecheck`, pa proverava: `schema_migrations` nije prazna i njen najnoviji fajl postoji u repou; broj redova u
`operator`, `client`, `license`, `signing_key`, `key_set`, `invoice`, `outbox_event` uz poređenje sa živom bazom (prazna tabela u
kopiji, a puna uživo, je greška); za svaki aktivan ili povlačeći ključ postoji `<key_id>.pem`. Na kraju briše probnu bazu i
privremene fajlove. Kraj je `DRILL OK` i izlaz `0`, ili `DRILL FAILED` sa spiskom svega što nije prošlo i izlaz `1`.
Ispisano vreme trajanja zapišite: to je stvarno vreme oporavka.

Drill ne dokazuje da API sa vraćenim podacima izdaje licence. Taj korak (probni API na vraćenoj bazi i poređenje `/v1/keys`) je u
`docs/production-deploy-plan.md`, odeljak 7, "Restore drill", koraci 5 i 6; radi se barem jednom pre produkcije.

Stvaran oporavak preko žive baze nije automatizovan. `infra/backup/restore.sh WORKDIR --db IME` skida i dešifruje par i puni novu bazu
(živu `admin_panel` odbija); redosled gašenja i vraćanja servisa je u `docs/production-deploy-plan.md`, odeljak 7, poslednji pasus.

## Provera samih skripti

`bash infra/backup/selftest.sh` pokreće sve tri skripte sa lažnim `docker`, `age` i `rclone` (izlazni kodovi, odbijanje praznog dump-a,
retencija, provera ključeva, presude vežbe). To ne zamenjuje pravu vežbu sa pravim `age` i Drive-om.

## Posle rotacije potpisnog ključa

Nova rotacija pravi novi `.pem`. Pokrenite `backup.sh` ručno odmah posle nje (noćni bi ga ionako uhvatio, ali ne čekajte).
