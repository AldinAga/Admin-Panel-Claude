# Telegram bot za upozorenja: postavljanje i probni alarm

Za vlasnika. Cilj: Centralni admin šalje upozorenja u tvoj Telegram, a ti jednim pozivom proveriš da poruka stvarno stiže. Ovo je korak 8 liste [go-live-central-admin.md](go-live-central-admin.md) i obavezan je pre produkcije. Šta se prijavljuje i kako rade ponavljanja: [alerts.md](../alerts.md).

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

Ako ne želiš treći bot, chat id se čita i iz tvog bota: pošalji botu poruku, pa u privatnom prozoru pregledača otvori `https://api.telegram.org/bot<TOKEN>/getUpdates` i u odgovoru potraži `"chat":{"id":...`. Pažnja: adresa nosi token, pa ostaje u istoriji pregledača. Obriši istoriju i ne pravi snimak ekrana. Ako si ga ipak ostavio vidljivim, rotiraj token (korak 8).

Chat id nije tajna kao token, ali ga ne objavljuj.

## 3. Podesi server

U `app.env` na serveru (isti fajl koji koriste API i worker) dodaj tri reda. Nazivi su iz `apps/admin-api/src/alerts/alert-config.ts`:

```
ALERT_PROVIDER=telegram
TELEGRAM_BOT_TOKEN=<token iz koraka 1>
TELEGRAM_CHAT_ID=<chat id iz koraka 2>
```

`app.env.example` ne navodi ove redove, dodaju se rukom. Zatim ponovo pokreni API i worker (`$C up -d`, vidi [go-live.md, korak 8](../go-live.md#step-8-telegram-test)).

Pogrešan naziv provajdera ili prazan token zaustavlja API i worker pri startu. Poruka imenuje promenljivu, nikad njenu vrednost. Sa podrazumevanim `ALERT_PROVIDER=noop` ništa se ne šalje.

## 4. Okini probni alarm

Prijavi se u admin-web kao vlasnik. Otvori alate za razvoj u pregledaču (F12), karticu Console, pa nalepi:

```
fetch('/api/admin/alerts/test', { method: 'POST' }).then((r) => r.json()).then(console.log)
```

Poziv ide na `POST /admin/v1/alerts/test` i traži dozvolu `outbox.manage` (samo vlasnik). Najviše jednom u minutu. Svaki poziv se upisuje u audit kao `alerts.test` (ko, kad, da li je poslato; nikad token).

Odgovor:

- `{"sent":true,"provider":"telegram",...}`: poruka je predata Telegramu.
- `{"sent":false,"provider":"noop",...}`: provajder je `noop`. Probni alarm NIJE poslat. Vrati se na korak 3 i proveri da li je API ponovo pokrenut posle izmene `app.env`.
- `{"sent":false,"provider":"telegram","message":"... (telegram_http_401)"}`: Telegram je odbio poruku. U poruci stoji samo kod greške.
- `429 rate_limited`: sačekaj minut.

Ako se vidi `session_invalid` ili `403`, prijavi se ponovo ili proveri da je nalog vlasnik.

## 5. Šta treba da vidiš u Telegramu

U čet stiže jedna poruka: `Probni alarm Centralni admin 2026-12-22T10:15:00.000Z` (vreme je UTC). Ako je stigla, isporuka radi. Ostali alarmi (worker, zaglavljen outbox, utihnula instalacija) šalju se istim putem. Korak 8 u go-live listi i dalje traži pravi test sa zaustavljenim workerom.

## 6. Ako poruka ne stigne

Kod iz odgovora kaže gde je problem:

| Kod | Značenje |
|---|---|
| `telegram_http_401` | Token je pogrešan ili je opozvan. Proveri `TELEGRAM_BOT_TOKEN`. |
| `telegram_http_400` | Najčešće pogrešan `TELEGRAM_CHAT_ID`, ili bot nikad nije dobio poruku od tebe (privatni čet) odnosno nije u grupi. |
| `telegram_http_403` | Bot je blokiran ili izbačen iz grupe. |
| `telegram_network` ili `telegram_timeout` | Server ne dopire do Telegrama. Vidi ispod. |

Mrežni kodovi na lokalnoj mreži znače da DNS (Pi-hole na NAS-u, `192.168.1.199`) možda blokira `api.telegram.org`. Provera, bez menjanja ičega:

```
Resolve-DnsName api.telegram.org -Server 192.168.1.199
Resolve-DnsName api.telegram.org -Server 1.1.1.1
```

Ako prvi vraća `0.0.0.0` ili grešku, a drugi pravu adresu, Pi-hole blokira. Ne menjaj DNS, hosts fajl ni mrežna podešavanja. Javi tačnu domenu `api.telegram.org` da se doda na whitelist, pa ponovi korak 4.

Ako je prvi token bio pogrešan, upozorenja koja su već odustala ne bude se sama. Brisanje stanja je u [alerts.md, Rucno brisanje stanja](../alerts.md#rucno-brisanje-stanja).

## 7. Šta je nepotvrđeno

Stvarna isporuka na Telegram nikad nije probana iz ovog repoa; ovaj korak je prva živa proba. Isto važi za jednolinijski poziv iz konzole: radi samo ako admin-web propušta POST sa iste adrese (zaštita od CSRF-a), što test u repou ne pokriva.

## 8. Rotacija tokena

Rotiraj kad god je token bio vidljiv bilo gde van `app.env`, kad neko ko je imao pristup serveru ode, i povremeno.

1. U `@BotFather` pošalji `/revoke`, izaberi bota. BotFather izdaje novi token, stari prestaje da radi odmah.
2. Zameni vrednost `TELEGRAM_BOT_TOKEN` u `app.env` na serveru.
3. Ponovo pokreni API i worker.
4. Okini probni alarm (korak 4).

Dok traje razmak između koraka 1 i 3, upozorenja ne stižu. Neuspeli pokušaji se ponavljaju, ali posle 5 neuspeha upozorenje odustaje; ako se to desi, obriši stanje kao u koraku 6.
