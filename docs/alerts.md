# Telegram upozorenja

Kod je u `apps/admin-api/src/alerts/`. Modul sam nista ne pokrece: worker ili API ga moraju pozvati (vidi "Povezivanje").

## Podesavanje

| Varijabla | Podrazumevano | Znacenje |
|---|---|---|
| `ALERT_PROVIDER` | `noop` | `noop` ili `telegram`. Bilo sta drugo zaustavlja proces pri pokretanju. |
| `TELEGRAM_BOT_TOKEN` | nema | Obavezno uz `telegram`. Postavlja vlasnik na serveru, nikad u repo, test ni log. |
| `TELEGRAM_CHAT_ID` | nema | Obavezno uz `telegram`. |
| `ALERT_STALE_LICENSE_HOURS` | `48` | Sati bez signala posle kojih se salje upozorenje (1 do 168). |
| `ALERT_REPEAT_HOURS` | `24` | Isto upozorenje se ponavlja tek posle ovoliko sati, i samo dok stanje traje (1 do 168). |

Poruke o gresci u konfiguraciji imenuju varijablu, nikad njenu vrednost.

## Sta se prijavljuje

- Instalacija bez licence: aktivna on-prem instalacija bez heartbeata ili licence duze od praga. Isto pravilo "bez signala" kao oznaka "utihnula" u floti (`fleet/silent.ts`), samo sa duzim pragom. Poruka nosi ime klijenta i instalacije.
- Worker: poslednji otkucaj stariji od tri minuta ili nikad (isto pravilo kao `GET /health/worker`). Mora se proveravati iz procesa koji nadzivi worker, to jest iz API-ja, jer mrtav worker ne moze sam da javi.

## Iskren neuspeh

- Greska Telegrama, istek vremena (5 s) ili mrezna greska bacaju `AlertDeliveryError` sa kodom (`telegram_http_<status>`, `telegram_timeout`, `telegram_network`). Nikad se ne belezi kao poslato.
- Do tri pokusaja: ponavlja se samo istek vremena, mrezna greska, 429 i 5xx. Ostale 4xx (na primer 401 za los token) se ne ponavljaju.
- U log ide samo kod. Tekst greske transporta se odbacuje jer moze citirati adresu sa tokenom.
- Neposlato upozorenje se probava ponovo tek posle 10 minuta.
- Pri jednom prolazu salje se najvise 20 upozorenja.

## Ponavljanje

Stanje "poslato" je u memoriji procesa. Restart workera moze jednom ponoviti upozorenje koje je vec stiglo. Kad instalacija ozivi, njen kljuc se zaboravlja pa novo utihnuce javlja odmah.

## Povezivanje (jos nije uradjeno)

- `sweepStaleLicenseAlerts(tx, channel, state, cfg)` kao posao u `apps/admin-worker/src/jobs.ts`.
- `sweepWorkerHeartbeatAlert(tx, channel, state, cfg)` iz API procesa.
- Kanal: `createAlertChannel(parseAlertConfig(process.env))`, a `parseAlertConfig` pozvati i pri pokretanju da pogresna vrednost zaustavi proces.
- Postojeci `NoopAlertNotifier` za `silent` i `recovered` dogadjaje ostaje dok se ne prosiri da prima ime klijenta.

## Test

Telegram se u testovima nikad ne poziva: `fetchFn` je lazan. Sa Postgresom radi `alerts.db.spec.ts` (upit za utihnule instalacije i heartbeat workera).
