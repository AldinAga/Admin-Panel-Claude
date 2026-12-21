# Telegram upozorenja

Kod je u `apps/admin-api/src/alerts/`. Stanje je u tabeli `alert_state` (migracija 0021).

## Podesavanje

| Varijabla | Podrazumevano | Znacenje |
|---|---|---|
| `ALERT_PROVIDER` | `noop` | `noop` ili `telegram`. Bilo sta drugo zaustavlja API i worker pri pokretanju (`loadConfig`). |
| `TELEGRAM_BOT_TOKEN` | nema | Obavezno uz `telegram`. Postavlja vlasnik na serveru, nikad u repo, test ni log. |
| `TELEGRAM_CHAT_ID` | nema | Obavezno uz `telegram`. |
| `ALERT_STALE_LICENSE_HOURS` | `48` | Sati bez signala posle kojih se salje upozorenje (1 do 168). |
| `ALERT_REPEAT_HOURS` | `24` | Isto upozorenje se ponavlja tek posle ovoliko sati, i samo dok stanje traje (1 do 168). |

Poruke o gresci u konfiguraciji imenuju varijablu, nikad njenu vrednost. Sa `noop` nista se ne salje, a u logu pri startu stoji jedno upozorenje.

## Sta se prijavljuje

- Instalacija bez licence: aktivna on-prem instalacija bez heartbeata ili licence duze od praga (isto pravilo "bez signala" kao oznaka "utihnula" u floti, `fleet/silent.ts`, samo duzi prag). Poziva je worker, posao `stale-license-alerts` na svaki minut.
- Worker: poslednji otkucaj stariji od tri minuta ili nikad (pravilo `GET /health/worker`). Proverava je API (`WorkerAlertRunner`, svaki minut), jer mrtav worker ne moze sam da javi.
- Kad problem prode, stize jedna poruka "Oporavljeno" (samo ako je upozorenje stvarno stiglo). Novo utihnuce posle toga javlja odmah.

Poruka nosi samo id instalacije i razlog. Ime klijenta i naziv instalacije se ne salju trecoj strani (ime klijenta moze biti ime fizickog lica); ime se nalazi u panelu po id-u.

## Iskren neuspeh

- Greska Telegrama, istek vremena (5 s) ili mrezna greska bacaju `AlertDeliveryError` sa kodom (`telegram_http_<status>`, `telegram_timeout`, `telegram_network`). Nikad se ne belezi kao poslato.
- Unutar jednog slanja do tri pokusaja (ponavlja se samo istek, mrezna greska, 429 i 5xx; 401 i ostale 4xx ne). Na 429 se poštuje `retry_after`.
- Posle neuspeha sledeci pokusaj za isto upozorenje je za 10 min puta broj neuspeha (ili koliko je Telegram trazio). Posle 5 neuspeha upozorenje se odustaje, uz jedan jasan zapis u logu, i vise se ne salje dok problem ne prode.
- U log ide samo kod. Tekst greske transporta se odbacuje jer moze citirati adresu sa tokenom. Kanal i konfiguracija se ne mogu ispisati sa tokenom (`JSON.stringify`, `String`, `inspect`).
- Najvise 20 poruka po prolazu, sa pauzom od 1,1 s izmedju poruka.

## Stanje i preklapanje

`alert_state` pamti kad je upozorenje poslato, broj neuspeha, sledeci pokusaj, odustajanje i oznaku "u toku" (claim, 2 min). Restart workera ne ponavlja upozorenje. Dva obilaska u isto vreme (preklop pri deploy-u) ne salju istu poruku dvaput jer claim uzima samo jedan. Slanje ide posle commit-a posla i bez otvorene transakcije; nema HTTP poziva pod advisory lock-om.

Odluka da se salje donosi sam claim u bazi, na osnovu stanja koje je u tabeli u tom trenutku, a ne onoga sto je obilazak procitao na pocetku. Obilazak sa zastarelim citanjem ne moze da posalje poruku koju je drugi vec poslao, ni "Oporavljeno" po drugi put.

Poznato ogranicenje: ako slanje uspe, a upis `markSent` posle toga padne (baza nedostupna), claim ostaje 2 min i `sent_at_ms` je prazan, pa ista poruka moze stici ponovo posle isteka claim-a. Zamena je samo moguci duplikat, nikad izgubljeno upozorenje.

Staging compose ne prosledjuje `ALERT_*` ni `TELEGRAM_*` u kontejnere: tamo je `noop`, bez slanja. Za Telegram na nekom okruzenju te varijable se dodaju u env tog okruzenja za API i worker (isti fajl), uz tajnu van repoa.
Vremena u `alert_state` su milisekunde sata procesa koji pise (jedan sat po tabeli je dovoljan jer je posao u jednom workeru i jednom API-ju).

## Test

Telegram se u testovima nikad ne poziva: laziran `fetch` i lokalni HTTP server na 127.0.0.1 (429, 5xx, bez odgovora). Sa Postgresom radi `alerts.db.spec.ts` (upit, prag 48 h, restart, claim).

## Nije pokriveno

- Prvi izvor "licence" u upitu je `last_heartbeat_at`, pa prva licenca, pa `created_at` (isto kao `silent.ts`); grana sa licencom nije posebno testirana ovde.
- Pravi Telegram nije probavan.
