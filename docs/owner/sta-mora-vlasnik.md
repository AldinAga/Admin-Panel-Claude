# Šta mora vlasnik

Samo ono što radiš ti lično, redom. Sve ostalo radi tim. Detalji i zašto: [go-live-komande-vlasnika.md](go-live-komande-vlasnika.md). Lista stavki: [go-live-checklist.md](../go-live-checklist.md).

Odluke su već donete (2026-12-23): admin je iza prijave i TOTP koda, bez Cloudflare Access-a, na istom NAS-u kao POS, kroz drugi Cloudflare tunel `admin-prod`.

Pravila: tokene, lozinke i `AGE-SECRET-KEY-` redove ne šalješ nikome i ne lepiš u čet. Sve u `<ovakvim zagradama>` menjaš svojom vrednošću. Nijedna komanda ovde nije pokrenuta na pravom NAS-u. Gde piše "nepotvrđeno", prvi put proveravaš ti.

## 1. Telegram bot

1. U Telegramu otvori `@BotFather`, pošalji `/newbot`, izaberi ime i korisničko ime koje se završava na `bot`.
2. Token koji dobiješ upiši samo u `app.env` na NAS-u. Chat id uzmi od `@userinfobot`.
3. U `app.env` dodaj tri reda:

```
ALERT_PROVIDER=telegram
TELEGRAM_BOT_TOKEN=<token>
TELEGRAM_CHAT_ID=<chat id>
```

Očekuješ: bez ovih redova produkcijski API i worker ne startuju. Probni alarm radiš u koraku 8.

Ako ne uspe: [telegram-alert-bot.md](../runbooks/telegram-alert-bot.md), odeljci 1 do 3.

## 2. Monitori za živost

1. Otvori nalog kod usluge tipa healthchecks.io. Napravi dva monitora: jedan za worker (period veći od 300 s), jedan za backup (jednom dnevno).
2. U `app.env` upiši adresu prvog: `HEARTBEAT_PING_URL=<adresa>`.
3. U `backup.env` upiši adresu drugog: `PING_URL=<adresa>`.
4. Treći monitor je uptime probe na `https://admin.ald1n.com/v1/keys`. Očekuješ HTTP 200, a pre prvog ključa 503 `no_key_set`.

Ako ne uspe: [external-monitoring.md](../runbooks/external-monitoring.md). Adrese su tajne.

## 3. Age ključevi, na tvom računaru

```powershell
age-keygen -o baza-identity.txt
age-keygen -o kljucevi-identity.txt
```

Očekuješ: svaka komanda ispiše `Public key: age1...`. Javne redove daješ timu za `AGE_RECIPIENTS_FILE` i `KEYS_AGE_RECIPIENTS_FILE`. Oba fajla `*-identity.txt` idu u menadžer lozinki, pa se brišu sa računara. Moraju biti dva različita para.

Ako ne uspe: `age-keygen` se instalira na tvom računaru, ne na NAS-u.

## 4. Google Drive (rclone)

Na NAS-u, kao root, jednom podesiš remote za Drive. OAuth ekran prebaci na "In production" (u "Testing" token ističe za 7 dana). Provera:

```
sudo rclone --config /root/.config/rclone/rclone.conf lsd gdrive:
```

Očekuješ: spisak foldera, bez greške. Putanja `rclone.conf` i `sudo` su nepotvrđeni na tvom DSM-u.

Ako ne uspe: greška `invalid_grant` znači da je OAuth ekran još u "Testing".

## 5. Pi-hole whitelist

Daj administratoru DNS-a (ili ga dodaj sam u Pi-hole na `192.168.1.199`) ove domene:

- `api.telegram.org`
- `*.argotunnel.com`
- domen monitora iz koraka 2

Provera, na računaru:

```powershell
Resolve-DnsName api.telegram.org -Server 192.168.1.199
Resolve-DnsName api.telegram.org -Server 1.1.1.1
```

Očekuješ: obe komande vrate pravu adresu. Ako prva vrati `0.0.0.0` ili `::`, domen je blokiran.

Ako ne uspe: DNS i mrežu sam ne menjaš, javi tačan domen timu.

## 6. Drugi Cloudflare tunel i DNS

1. Zero Trust, Networks, Tunnels: napravi tunel `admin-prod` tipa Cloudflared. To je drugi tunel na ovom NAS-u, odvojen od POS tunela.
2. Kopiraj samo token. Upiši ga u `prod.env` kao `TUNNEL_TOKEN=<token>`.
3. Public hostname `admin.ald1n.com`: putanja `^/v1/` ide na `http://admin-api:4100`, sve ostalo na `http://admin-web:3100`. Cloudflare sam pravi CNAME. Access aplikaciju ne praviš.
4. Provera, posle starta steka (tim ga podiže):

```powershell
curl.exe -si https://admin.ald1n.com/v1/keys
```

Očekuješ: `200` sa JSON-om ili `503 no_key_set` pre prvog ključa. HTML stranica ili 302 znači da pravilo `^/v1/` ne radi. To da polje putanje prima regularni izraz je nepotvrđeno.

Ako ne uspe: [go-live.md](../go-live.md), korak 1.

## 7. Prvi operater i TOTP, na NAS-u

`$C` je compose komanda iz [go-live.md](../go-live.md). Lozinka (najmanje 12 znakova) se kuca na traženje, ne u komandi:

```
$C exec -w /app/apps/admin-api admin-api node dist/operators/bootstrap-owner.js --email <tvoj mejl> --name "<tvoje ime>"
```

Očekuješ: jedan red `otpauth://...`. Dodaj ga odmah u Google Authenticator, prikazuje se samo jednom. Zatim se prijavi na `https://admin.ald1n.com` lozinkom i šestocifrenim kodom.

Ako ne uspe: komanda odbija da radi ako operater već postoji.

## 8. Probni alarm

Prijavljen u admin-web, F12, Console:

```
fetch('/api/admin/alerts/test', { method: 'POST', headers: { 'X-Admin-Web': '1' } }).then((r) => r.json()).then(console.log)
```

Očekuješ: `{"sent":true,"provider":"telegram",...}` i poruka u Telegramu.

Ako ne uspe: [telegram-alert-bot.md](../runbooks/telegram-alert-bot.md), odeljak 4. Odgovor `"provider":"noop"` znači da API nije ponovo pokrenut posle izmene `app.env`.

## 9. Prvi ključ potpisivanja

Admin-web, Ključevi, "Rotiraj ključ", "Nastavi", šestocifreni kod koji nije onaj iz prijave (sačekaj sledeći). Očekuješ: novi `key_id` oblika `sig-...`, a `https://admin.ald1n.com/v1/keys` vraća jedan ključ sa `"active_until": null`.

Odmah posle toga prvi backup, na NAS-u (`sudo` sa `BACKUP_ENV=` je nepotvrđen na DSM-u, alternativa je Task Scheduler kao root):

```
sudo BACKUP_ENV=/volume1/docker/admin-prod/backup.env sh /opt/admin-backup/backup.sh
```

Očekuješ: poslednji red `BACKUP OK <UTC vreme>`. Zatim, sa računara, restore test ključeva (aktivni `key_id` je iz `/v1/keys`):

```powershell
cmd /c "ssh -p <port> <korisnik>@<nas> ""AGE_IDENTITY=- EXPECTED_KEY_ID=<aktivni key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh"" < kljucevi-identity.txt"
```

Očekuješ: `KEYS RESTORE TEST OK (...)`. Isto za bazu sa `restore-test.sh` i `baza-identity.txt`, očekuješ `RESTORE TEST OK (...)`.

Ako ne uspe: [go-live-komande-vlasnika.md](go-live-komande-vlasnika.md), odeljak 1.5. Greška "a password is required" znači da fali NOPASSWD pravilo iz README-a backupa.

## 10. Proba rotacije na stagingu

Samo staging (`192.168.1.199`), nikad produkcija. Treba ti `id` test instalacije čije ime počinje sa `TEST` i tri sveža TOTP koda (rotacija, opoziv ključa, opoziv instalacije), svaki različit od koda za prijavu.

```powershell
$env:STAGING_API_URL = 'http://192.168.1.199:4100'
$env:STAGING_OPERATOR_TOKEN = Read-Host 'Token operatera' -MaskInput
node scripts/staging-rotation-drill.mjs --installation <UUID_TEST_INSTALACIJE> --revoke-old-key
node scripts/staging-rotation-drill.mjs --installation <UUID_TEST_INSTALACIJE> --totp-prompt --execute
```

Prva komanda je suvi prolaz i ništa ne šalje. Druga traži TOTP kodove. Na Windows PowerShell 5.1 `-MaskInput` ne postoji, zamena je u [rotation-revoke-drill.md](../runbooks/rotation-revoke-drill.md). Očekuješ: ispis merenja po koracima. Rezultat pošalji timu.

Ako ne uspe: [rotation-revoke-drill.md](../runbooks/rotation-revoke-drill.md). Skripta odbija svaki host osim staging NAS-a.
