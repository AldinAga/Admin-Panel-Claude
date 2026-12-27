# Šifrovana rezervna kopija i vežba oporavka

> **Samo staging.** Ovaj dokument i skripte u `infra/backup/` (age) opisuju staging. Za produkciju važi
> [infra/production/backup/README.md](../infra/production/backup/README.md): `age` sa dva odvojena primaoca (baza i potpisni ključevi; privatni ključevi samo kod vlasnika)
> i `restore-test.sh` / `restore-test-keys.sh`.
>
> Postupak vežbe ispod (privatni ključ kucan u `/tmp/id.txt` na serveru) važi samo za staging. Na produkciji se privatni
> ključ nikad ne upisuje u fajl na NAS-u.

## Produkcija: šta je urađeno, a šta radi samo vlasnik

Šta je tim već uradio:

- Dve odvojene šifrovane kopije (baza i potpisni ključevi), svaka za svog primaoca; `backup.sh` odbija zajedničkog primaoca i privatni ključ u recipient fajlu. Čuva se 14 dnevnih i 8 nedeljnih, i na NAS-u i na Drive-u.
- Alarm pri neuspehu (Telegram, kad su token i chat id upisani). Noć u kojoj se backup uopšte ne pokrene hvata mrtvački prekidač: `backup.sh` zove `PING_URL` (healthchecks.io ili sličan; `/start`, posle proverenog uploada, `/fail` pri grešci), a servis javlja kad ping izostane. Vlasnik pravi nalog i proveru (period 1 dan, grace 6 sati) i upisuje URL u `backup.env` (`chmod 600`, URL je tajna i nikad se ne ispisuje); tim ništa ne pravi. Bez `PING_URL` backup radi uz upozorenje, a ping koji ne stigne ne obara backup nego se javlja kao `ping failed`. Detalji u README backupa. Prvu isporuku alarma i prvi ping proverava vlasnik.
- Fake-tools testovi skripti (`infra/production/backup/test.sh`), uz job `backup-scripts` koji vlasnik dodaje (tekst u README backupa).
- Dokaz u CI-ju (`apps/admin-api/test/backup-restore-proof.e2e-spec.ts`): ključevi se kopiraju kroz tar tok u raspored `keys/<key_id>.pem`, baza se vraća u praznu bazu (SQL-nivo uvek, `pg_dump`/`pg_restore` kad alati rade), pa se proverava da licenca potpisana pre backupa i lanac skupa ključeva važe, da vraćeni ključevi potpisuju novu licencu i novu rotaciju, i da restore bez aktivnog `.pem`, sa praznim folderom, sa tuđim ključem ili bez `key_set` pada. Ne koristi age, Drive ni NAS.

Šta radi samo vlasnik, jer tim ne sme da vidi privatne ključeve:

1. Na svom računaru, van mreže, napraviti dva age para (`age-keygen`), jedan za bazu i jedan za ključeve. Privatne ključeve čuvati u menadžeru lozinki. Nikad na NAS, Drive, repo ni u čet.
2. Na NAS staviti samo fajlove sa javnim `age1...` redom (po jedan za svaku kopiju).
3. Restore pokretati samo sa svog računara, privatni ključ kroz ssh na stdin: `ssh <nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < baza-identity.txt`, isto za ključeve sa `restore-test-keys.sh`, `EXPECTED_KEY_ID` i `kljucevi-identity.txt` (tačne komande u README backupa).
4. Jednom odmah posle prvog `BACKUP OK`, pa posle svake rotacije ključa, pokrenuti oba restore testa i zapisati koliko traju. To je stvarno vreme oporavka.
5. `restore-test-keys.sh` proverava samo da `<key_id>.pem` postoji u arhivi. Da je ključ ispravan dokazuje CI test iznad nad generisanim ključevima, a nad stvarnom kopijom tek stvaran oporavak (README backupa, "Kako se vraća produkcija", korak 7c).

Noću se u 02:30 prave tri šifrovana fajla i šalju na Google Drive: baza `admin_panel` (`pg_dump -Fc`), folder sa privatnim
potpisnim ključevima (`/var/lib/admin-panel/keys`, fajlovi `<key_id>.pem`) i manifest sa brojem redova svake ključne tabele,
izbrojanim iz samog dump-a. Uvek idu zajedno, jer baza bez ključeva ne može da izdaje licence (vidi `docs/staging-runbook.md`,
"Backup and restore"). Skripte su u `infra/backup/`.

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

Mora da piše `BACKUP OK`, izlaz `0`, a u Drive-u folderi `daily/` (a nedeljom i `weekly/`) sa tri `.age` fajla.

**Alarmi (obavezno).** `PING_URL` u `backup.env` je obavezan; bez njega skript ne kreće, a vrednost sa `CHANGE_ME`, `example` ili `REPLACE` odbija
kao neizmenjen primer. URL se šalje kroz `curl -K -` (stdin), pa ne stoji u `ps`. Napravite proveru na servisu u stilu
healthchecks.io: period 1 dan, grace 3 sata, pa njen ping-URL upišite kao `PING_URL`. Skript ga zove samo posle potpuno
proverenog backupa, pa noć bez poziva (skript nije ni krenuo, NAS je ugašen, cron ne radi) podiže alarm sama. Za brzo javljanje
neuspeha upišite `FAIL_URL` (servis `/fail` adresa) ili `FAIL_CMD` (skript kome se kao argument daje izlazni kod; ovde ide
kasniji Telegram). Oba se zovu pri svakom izlazu različitom od `0`, i pri Ctrl-C ili prekidu procesa, a isto ih poziva i vežba
oporavka kad padne. `kill -9` i nestanak struje ne mogu da jave ništa: njih hvata samo dead-man ping.

**4. Raspored.** Jedna od tri varijante, sve zovu isti skript:

- Synology: DSM, Control Panel, Task Scheduler, Create, User-defined script, korisnik koji sme `docker`, dnevno u 02:30, komanda
  `BACKUP_ENV=/volume1/ci/admin-panel/backup.env /volume1/ci/admin-panel/src/infra/backup/backup.sh >> /volume1/ci/admin-panel/backup.log 2>&1`.
  Uključite "Send run details by email only when the script terminates abnormally": to je alarm dok nema Telegrama.
- Linux sa systemd-om: `infra/backup/systemd/admin-backup.service` i `.timer` u `/etc/systemd/system/`, pa `systemctl enable --now admin-backup.timer`.
- Cron: `30 2 * * * BACKUP_ENV=/opt/admin-panel/backup.env /opt/admin-panel/repo/infra/backup/backup.sh >> /var/log/admin-backup.log 2>&1`.

Skript koristi `docker exec` i `docker cp` na već pokrenutim kontejnerima, pa ne pokreće nove i ne izaziva Synology mejl "stopped unexpectedly".

## Kako skript radi i šta znači izlazni kod

Izlaz `0` znači: dump je bar `MIN_DB_BYTES` velik (to samo hvata prazan fajl; dump prazne baze je mnogo veći, pa ga hvataju brojevi
redova: `operator`, `license`, `signing_key` i `key_set` moraju imati redove, a `signing_key` mora izlistati bar jedan `key_id`;
samo na sveže podignutom stagingu bez licenci to se privremeno isključuje sa `BACKUP_ALLOW_EMPTY=1` u `backup.env`, nikad podrazumevano), `pg_restore -l` u njemu vidi podatke svake ključne tabele (`operator`, `client`,
`license`, `signing_key`, `key_set`, `invoice`, `outbox_event`, `schema_migrations`); za svaki `key_id` iz tabele `signing_key`
arhiva ključeva ima svoj `<key_id>.pem` (poređenje po imenu, ne po broju); sva tri fajla su šifrovana, otpremljena i `rclone check`
potvrđuje da se kopija na Drive-u poklapa. Bilo šta drugo je izlaz različit od `0` i poruka `BACKUP FAILED` u logu.

Čuva se 14 dnevnih i 8 nedeljnih kompleta (komplet su sva tri fajla istog vremena; nedelja ide u oba skupa), plus 3 poslednja na NAS-u.
Brisanje ide po broju kompleta, ne po starosti, i tek posle uspešnog otpremanja, pa dugi prekid ne briše poslednje dobre kopije.
Minimum je 1 komplet (`KEEP_DAILY=0` znači 1), pa se upravo otpremljeni komplet nikad ne briše. Prekid usred brisanja (tri fajla,
jedan po jedan) može ostaviti star komplet nepotpun; `restore.sh` i vežba takve komplete preskaču, a naredno noćno brisanje ih
dovrši. Neuspelo brisanje posle proverenog otpremanja ne obara backup: upozorenje u logu, uspešan dead-man ping i poseban signal
`PRUNE_FAIL_URL` (ako je upisan). Fajlovi bez vremenske oznake u imenu se ne diraju. Ostaci prekinutih pokretanja (`.work.*`,
`.drill.*` starije od jednog dana) brišu se na početku sledećeg pokretanja. Nešifrovan dump i tar postoje samo u
privremenom folderu tokom rada skripta (na kraju se prepišu i obrišu `shred`-om, ako ga NAS ima), na istom NAS-u koji i inače drži te podatke.

## Status backupa u dashboardu

Dashboard pokazuje "Poslednji backup: pre X h" i javlja Telegram upozorenje kad je poslednji proveren backup Centralnog admina stariji od 26 h. Ovo dopunjuje mrtvački prekidač (`PING_URL`), ne zamenjuje ga: prekidač radi spolja i javlja i kad cela mašina stoji, a ovaj status javlja samo dok API radi.

- `backup.sh` (produkcija i staging) posle proverenog uploada i brisanja upiše `last-success.json` (`{"lastSuccessAt":"<UTC>"}`) u `BACKUP_STATUS_DIR`. Bez te linije u `backup.env` status se ne piše. Greška pri pisanju je upozorenje u logu, backup ostaje uspešan.
- `docker-compose.yml` montira SAMO taj folder u `admin-api`, samo za čitanje (`/run/backup-status`), i postavlja `BACKUP_STATUS_FILE`. `BACKUP_DIR` sa šifrovanim kopijama se ne montira. Ništa od ovoga nije tajna, pa nema novog tokena ni ključa.
- Redosled pri prvom uključivanju: upiši `BACKUP_STATUS_DIR` u `backup.env` (i isti folder u `prod.env`), pokreni `backup.sh` jednom, pa tek onda deploy. Ako se redosled obrne, dashboard i alarm javljaju "nema podatka" do prvog backupa.
- Fajl može da slaže samo ko već ima upis na NAS-u kao root; zato mrtvački prekidač ostaje glavna zaštita.

## Vežba oporavka

Prvi put odmah posle prvog uspešnog backupa, zatim jednom u kvartalu i posle svake izmene backupa. Kopija koju niko nije vratio je nagađanje.

Privatni ključ na server dolazi samo na vreme vežbe: kuca se sa papira u privremeni fajl i briše odmah posle.

1. Uzmite papir i prekucajte tajni red bez ispisa na ekranu: `umask 077; read -rs k; printf '%s\n' "$k" > /tmp/id.txt; unset k`
   (nalepite red, Enter). Prekucavanje je i provera da je papir čitljiv.
2. Pokrenite, a fajl obrišite bez obzira na ishod:

```
AGE_IDENTITY=/tmp/id.txt BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/restore-drill.sh; echo "izlaz: $?"
shred -u /tmp/id.txt 2>/dev/null || rm -f /tmp/id.txt
```

Skripta skida najnoviji komplet sa Drive-a (ne lokalni, da se proveri i kopija), dešifruje, puni praznu probnu bazu
`admin_panel_restorecheck` i ne čita živu bazu. Proverava:

- `schema_migrations` ima redove, a njena poslednja migracija je fajl koji postoji u repou (prazna tabela ne prolazi);
- broj redova svake tabele iz manifesta je jednak onome što je restorovano (kopija sa 1 od 10.000 licenci pada), a `operator`,
  `license`, `signing_key` i `key_set` ne smeju biti prazne (lista se menja sa `REQUIRE_NONEMPTY`; na svežem stagingu bez licenci
  vežba će namerno pasti dok se lista ne skrati);
- postoji bar jedan aktivan potpisni ključ, a za svaki aktivan i povlačeći ključ `<key_id>.pem` postoji, njegov javni ključ
  izveden `openssl`-om (Ed25519, 32 bajta, base64url) jednak je `signing_key.public_key` i zapisu istog `key_id` u najnovijem
  `key_set`-u.

Na kraju se probna baza i svi dešifrovani fajlovi brišu (i pri Ctrl-C ili prekidu). Kraj je `DRILL OK` i izlaz `0`, ili
`DRILL FAILED` sa spiskom svega što nije prošlo i izlaz `1`. Ispisano vreme trajanja zapišite: to je stvarno vreme oporavka.
Pretpostavka koja nije proverena: da je `public_key` u bazi baš base64url od 32 sirova bajta (izvor funkcije `derivePublicKey` nije
u ovom repou). Ako nije, vežba pada na prvoj proveri i to se vidi odmah, a ne prolazi lažno.

Drill ne dokazuje da API sa vraćenim podacima izdaje licence. Taj korak (probni API na vraćenoj bazi i poređenje `/v1/keys`) je u
`docs/production-deploy-plan.md`, odeljak 7, "Restore drill", koraci 5 i 6; radi se barem jednom pre produkcije.

Stvaran oporavak preko žive baze nije automatizovan. `infra/backup/restore.sh WORKDIR --db IME_restorecheck` skida i dešifruje komplet i puni novu bazu;
prihvata samo imena koja se završavaju sa `_restorecheck`, sve ostalo (živa baza, `postgres`, tuđe baze) odbija pre ikakvog brisanja.
Dešifrovane fajlove u `WORKDIR` obrišite sami (`shred -u`); redosled gašenja i vraćanja servisa je u `docs/production-deploy-plan.md`, odeljak 7, poslednji pasus.

## Provera samih skripti

`bash infra/backup/selftest.sh` pokreće sve tri skripte sa lažnim `docker`, `age`, `rclone` i `curl` (izlazni kodovi, alarmi pri neuspehu,
pad otpremanja, stvarno neslaganje jednog bajta koje `rclone check` mora da uoči poređenjem, prazna baza, neuspelo brisanje,
retencija po kompletima, provera ključeva, presude vežbe, čišćenje) i četiri mutaciona testa, svaki za jednu zaštitu posebno
(provera `rclone check`, otpremanje, neprazne tabele, lista dozvoljenih imena baze): kad se zaštita ukloni u kopiji skripte,
odgovarajući scenario mora da prođe, što dokazuje da test radi. Skripte su pisane bez `find -printf` i GNU-only opcija, ali rad na Synology DSM busybox-u nije proveren. To ne zamenjuje
pravu vežbu sa pravim `age` i Drive-om.

## Posle rotacije potpisnog ključa

Nova rotacija pravi novi `.pem`. Pokrenite `backup.sh` ručno odmah posle nje (noćni bi ga ionako uhvatio, ali ne čekajte).
