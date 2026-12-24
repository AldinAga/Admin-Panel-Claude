# Telegram bot za upozorenja: postavljanje i probni alarm

Za vlasnika. Cilj: Centralni admin šalje upozorenja u tvoj Telegram, a ti jednim pozivom proveriš da poruka stvarno stiže. Ovo je korak 8 liste [go-live-central-admin.md](go-live-central-admin.md) i obavezan je pre produkcije. Koraci 1 do 3 ovde (bot, chat id, tri reda u `app.env`) rade se PRE prvog starta produkcije, jer API i worker u produkciji ne startuju bez njih. Koraci 4 i dalje (probni alarm) rade se kad stek radi. Šta se prijavljuje i kako rade ponavljanja: [alerts.md](../alerts.md).

Pravilo koje važi u svakom koraku: token bota je lozinka. Ne šalje se nikome, ne ide u repo, u čet sa Claude-om, u mejl ni na snimak ekrana. Živi samo u `app.env` na serveru (mod 600).

## 1. Napravi bota

1. U Telegramu otvori `@BotFather` (potvrđen plavom kvačicom).
2. Pošalji `/newbot`.
3. Upiši ime koje ćeš videti u četu, na primer `Centralni admin upozorenja`.
4. Upiši korisničko ime. Mora da se završava na `bot`, na primer `ald1n_centralni_admin_bot`.
5. BotFather odgovara porukom sa tokenom (oblik `123456789:AA...`). Ne kopiraj ga u čet ni u beleške. Otvori `app.env` na serveru i nalepi ga direktno tamo (korak 3).

## 2. Nađi chat id

Poruke idu u jedan čet. Biraš privatni čet sa botom ili grupu.

Privatni čet: otvori svog bota, pritisni Start i pošalji bilo koju poruku. Tvoj chat id je tvoj Telegram broj (pozitivan broj). Možeš ga dobiti od bota `@userinfobot`: njemu ništa osim poruke ne šalješ i token mu ne treba.

Grupa: napravi grupu, dodaj svog bota, pošalji poruku u grupu. Chat id grupe je negativan broj (kod supergrupa počinje sa `-100`).

Za grupu je najlakše dodati u grupu i `@userinfobot` ili sličnog bota za chat id, pa ga posle izbaciti. Token se ne lepi u adresu pregledača: adresa ostaje u istoriji pregledača i u logovima.

Ako ipak čitaš `getUpdates` iz svog bota, radi to na serveru, u terminalu, bez istorije komandi (token iz `app.env`, ne ukucan):

```
set +o history
T=$(grep '^TELEGRAM_BOT_TOKEN=' app.env | cut -d= -f2-)
printf 'url = "https://api.telegram.org/bot%s/getUpdates"\n' "$T" | curl -s -K - | grep -o '"chat":{"id":-\?[0-9]*'
unset T
set -o history
```

`app.env` se ovde samo čita (`grep`), ne izvršava, jer vrednosti mogu sadržati znakove koje shell tumači. Adresa sa tokenom ide curl-u kroz stdin (`-K -`), pa token ne stoji u argumentima procesa i ne vidi se u `ps`. Promenljiva se čita iz imena `TELEGRAM_BOT_TOKEN`, kako piše u `alert-config.ts`.

Prvo pošalji botu (ili u grupu) poruku, pa pokreni. Ako je token ikad ostao vidljiv van `app.env`, rotiraj ga (korak 8).

Chat id nije tajna kao token, ali ga ne objavljuj.

## 3. Podesi server

U `app.env` na serveru (isti fajl koji koriste API i worker) dodaj tri reda. Nazivi su iz `apps/admin-api/src/alerts/alert-config.ts`:

```
ALERT_PROVIDER=telegram
TELEGRAM_BOT_TOKEN=<token iz koraka 1>
TELEGRAM_CHAT_ID=<chat id iz koraka 2>
```

`infra/production/app.env.example` već ima ova tri reda, samo ih popuni. Pri prvom puštanju produkcije to uradi pre prvog `$C up -d`. Ako stek već radi, ponovo pokreni API i worker (`$C up -d`, vidi [go-live.md, korak 8](../go-live.md#step-8-telegram-test)).

U produkciji (`NODE_ENV=production`) API i worker ne startuju ako `ALERT_PROVIDER` nije tačno `telegram` (`noop`, prazna ili nepostavljena vrednost se odbijaju), ako je `TELEGRAM_BOT_TOKEN` prazan ili nije oblika `<cifre>:<slova, cifre, _ ili ->`, ili ako `TELEGRAM_CHAT_ID` nije ceo broj. Poruka imenuje promenljivu, nikad njenu vrednost. Podrazumevani `ALERT_PROVIDER=noop` (razvoj, staging) ništa ne šalje i u produkciji nije dozvoljen. Ne vraćaj se na `noop` ni da bi "isključio" alarme: popravi token ili chat id.

## 4. Okini probni alarm

Prijavi se u admin-web kao vlasnik. Otvori alate za razvoj u pregledaču (F12), karticu Console, pa nalepi:

```
fetch('/api/admin/alerts/test', { method: 'POST', headers: { 'X-Admin-Web': '1' } }).then((r) => r.json()).then(console.log)
```

Poziv ide na `POST /admin/v1/alerts/test` i traži dozvolu `outbox.manage` (samo vlasnik). Admin-web proxy za svaki POST traži zaglavlje `X-Admin-Web: 1` i da se zaglavlje `Origin` poklapa sa adresom (host) na kojoj je stranica otvorena (`rejectCsrf` u `apps/admin-web/lib/bff.ts`). Zato poziv mora da se pokrene iz konzole stranice admin-weba, ne sa druge stranice ni iz alata van pregledača. Najviše jednom u minutu. Svaki poziv se upisuje u audit kao `alerts.test` (ko, kad, da li je poslato; nikad token).

Odgovor:

- `{"sent":true,"provider":"telegram",...}`: poruka je predata Telegramu.
- `{"sent":false,"provider":"noop",...}`: provajder je `noop`. Probni alarm NIJE poslat. U produkciji ovo ne može da se vidi (start bi bio odbijen), pa znači da ovaj API nije produkcioni ili da `ADMIN_DEPLOY_ENV` nije `production`. Na stagingu je to očekivano. Inače proveri korak 3 i da li je API ponovo pokrenut posle izmene `app.env`.
- `{"sent":false,"provider":"telegram","message":"... (telegram_http_401)"}`: Telegram je odbio poruku. U poruci stoji samo kod greške.
- `429 rate_limited`: sačekaj minut.
- `403 csrf_rejected`: proxy je odbio zahtev. Nedostaje zaglavlje `X-Admin-Web: 1` (nalepi komandu iz ovog koraka tačno) ili je konzola otvorena na drugoj stranici od admin-weba.
- `401 session_superseded`: sesija je upravo obnovljena u pozadini. Ponovi poziv jednom, obično prođe.
- `401 session_invalid`: sesija je istekla, prijavi se ponovo.
- `403` bez `csrf_rejected` (`forbidden`): nalog nije vlasnik, nema dozvolu `outbox.manage`.

Probni alarm ide kroz isto podešavanje (iste tri promenljive, ista funkcija `alertChannelFromEnv`) kao alarmi workera i API-ja, ali kroz sopstvenu instancu kanala u API procesu: worker ima svoju instancu u svom procesu. Isto je podešavanje, nije ista instanca, pa uspeh probnog alarma ne dokazuje da je worker učitao iste vrednosti.

Cooldown od jednog minuta broji `Date.now()` u jednom procesu API-ja, pa važi po procesu. Worker i API čitaju `app.env` svaki za sebe: ako se razlikuju, probni alarm može da prođe (API), a worker ima drugu vrednost. U produkciji ni jedan od njih ne startuje bez ispravnog `telegram` podešavanja, ali dobro oblikovan pogrešan token ili chat id prolazi kapiju. Proveri da oba procesa imaju iste tri promenljive.

## 5. Šta treba da vidiš u Telegramu

U čet stiže jedna poruka: `Probni alarm Centralni admin 2026-12-22T10:15:00.000Z` (vreme je UTC). Ako je stigla, isporuka radi. Ostali alarmi (worker, zaglavljen outbox, utihnula instalacija, učestale odbijene prijave operatera) šalju se istim putem. Alarm za prijave se podešava sa `ALERT_LOGIN_FAILURES_THRESHOLD` (podrazumevano 10) i `ALERT_LOGIN_FAILURES_WINDOW_MINUTES` (podrazumevano 15); prag iznad 10 se svodi na 10, jer ogranicenje prijave po nalogu blokira posle 10 pokušaja, a "Oporavljeno" stiže tek kad u prozoru nema blokiranih (429) pokušaja (blokirani pokušaji se traže u prozoru ili onoliko koliko traje blokada (15 min po nalogu, 60 s po adresi), šta god je duže, pa kratak prozor ne javlja oporavak dok blokada traje) i broj padne ispod polovine praga; poruka nosi samo broj pokušaja i broj različitih adresa, nikad email ni adresu. Korak 8 u go-live listi i dalje traži pravi test sa zaustavljenim workerom.

## 6. Ako poruka ne stigne

Kod iz odgovora kaže gde je problem:

| Kod | Značenje |
|---|---|
| `telegram_http_401` | Token je pogrešan ili je opozvan. Proveri `TELEGRAM_BOT_TOKEN`. |
| `telegram_http_400` | Najčešće pogrešan `TELEGRAM_CHAT_ID`, ili bot nikad nije dobio poruku od tebe (privatni čet) odnosno nije u grupi. |
| `telegram_http_403` | Bot je blokiran ili izbačen iz grupe. |
| `telegram_network` ili `telegram_timeout` | Server ne dopire do Telegrama. Vidi ispod. |

Mrežni kodovi na lokalnoj mreži znače da DNS (Pi-hole na NAS-u, `192.168.1.199`) možda blokira `api.telegram.org`. Važno: proveru treba pustiti sa mašine na kojoj radi `admin-api`, ne sa tvog računara. Komande ispod sa Windows računara proveravaju samo njegov DNS.

Na računaru (samo orijentaciono), bez menjanja ičega:

```
Resolve-DnsName api.telegram.org -Server 192.168.1.199
Resolve-DnsName api.telegram.org -Server 1.1.1.1
```

Na serveru, iz kontejnera koji šalje poruke (ime kontejnera je kod tebe drugačije, `docker ps`):

```
docker exec <kontejner admin-api> nslookup api.telegram.org
```

Upozorenja šalju i `admin-api` (edge mreža) i `admin-worker` (mreža `egress`, vidi [external-monitoring.md](external-monitoring.md#mreža-kojim-putem-worker-izlazi-napolje)); proveru pusti iz oba kontejnera.

Ako slika nema `nslookup`, probaj `docker exec <kontejner admin-api> getent hosts api.telegram.org` ili `docker exec <kontejner admin-api> wget -q --spider https://api.telegram.org` (greška razrešavanja imena znači DNS, ne Telegram). Ni jedna od komandi nije proverena u produkcionoj slici.

Ako odgovor je `0.0.0.0`, `::` ili greška, a javni DNS (`nslookup api.telegram.org 1.1.1.1`) daje pravu adresu, Pi-hole blokira. Ne menjaj DNS, hosts fajl ni mrežna podešavanja. Javi tačnu domenu `api.telegram.org` da se doda na whitelist, pa ponovi korak 4.

Ako je prvi token bio pogrešan, upozorenja se i dalje pokušavaju (najređe na svakih `ALERT_RETRY_MAX_MINUTES`, 60 min) pa stižu sama, uz jednu poruku "Alarm kasni" po prolazu. Isto važi za "Oporavljeno": ako nije stiglo, šalje se dalje na istom razmaku. Za odmah brisanje stanja je u [alerts.md, Rucno brisanje stanja](../alerts.md#rucno-brisanje-stanja).

## 7. Šta je nepotvrđeno

Stvarna isporuka na Telegram nikad nije probana iz ovog repoa; ovaj korak je prva živa proba. Isto važi za poziv iz konzole: provera `X-Admin-Web` i `Origin` je pročitana u kodu, ali poziv kroz pravi pregledač i kroz Cloudflare tunel nije proban (Access ne postoji).

## 8. Rotacija tokena

Rotiraj kad god je token bio vidljiv bilo gde van `app.env`, kad neko ko je imao pristup serveru ode, i povremeno.

1. U `@BotFather` pošalji `/revoke`, izaberi bota. BotFather izdaje novi token, stari prestaje da radi odmah.
2. Zameni vrednost `TELEGRAM_BOT_TOKEN` u `app.env` na serveru.
3. Ponovo pokreni API i worker.
4. Okini probni alarm (korak 4).

Dok traje razmak između koraka 1 i 3, upozorenja ne stižu. Neuspeli pokušaji se ponavljaju, a posle 5 neuspeha razmak raste do 60 min; upozorenja stižu sama kad Telegram proradi (uz poruku "Alarm kasni"), ili obriši stanje kao u koraku 6 da stignu odmah.
