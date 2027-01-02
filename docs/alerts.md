# Telegram upozorenja

Kod je u `apps/admin-api/src/alerts/`. Stanje je u tabeli `alert_state` (migracija 0021).

## Podesavanje

| Varijabla | Podrazumevano | Znacenje |
|---|---|---|
| `ALERT_PROVIDER` | `noop` | `noop` ili `telegram`. Bilo sta drugo zaustavlja API i worker pri pokretanju (`loadConfig`). U produkciji (`NODE_ENV=production`, `ADMIN_DEPLOY_ENV` nije `staging`) dozvoljen je samo `telegram`: `noop`, prazna ili nepostavljena vrednost zaustavlja start (produkciona kapija, `production-gate.ts`). `noop` ostaje za razvoj, testove i staging. |
| `TELEGRAM_BOT_TOKEN` | nema | Obavezno uz `telegram`. Postavlja vlasnik na serveru, nikad u repo, test ni log. U produkciji oblika `<cifre>:<slova, cifre, _ ili ->`, inace start staje. |
| `TELEGRAM_CHAT_ID` | nema | Obavezno uz `telegram`. U produkciji ceo broj (grupa je negativna), inace start staje. |
| `ALERT_STALE_LICENSE_HOURS` | `48` | Sati bez signala posle kojih se salje upozorenje (1 do 168). |
| `ALERT_REPEAT_HOURS` | `24` | Isto upozorenje se ponavlja tek posle ovoliko sati, i samo dok stanje traje (1 do 168). |
| `STUCK_OUTBOX_AFTER_ATTEMPTS` | `10` | Posle toliko neuspelih pokusaja nepreradjen outbox dogadjaj se prijavljuje. Ceo broj, najmanje 3; `10x` ili `2` zaustavlja API i worker pri pokretanju. Sa backoff-om iz `process-outbox.ts` 10 pokusaja je oko 17 min. |
| `ALERT_EXPIRY_DAYS` | `7` | Probna ili aktivna pretplata kojoj period istice za najvise ovoliko dana javlja se jednom po periodu (1 do 60). |
| `ALERT_LOGIN_FAILURES_THRESHOLD` | `10` | Toliko odbijenih prijava operatera (audit `operator.login_failed`) u prozoru ispod dize jedno upozorenje. Ceo broj od 1 do 1000, ali se vrednost iznad 10 efektivno svodi na 10 (ogranicenje po nalogu blokira posle 10 pokusaja). Ogranicenje prijave dopusta 5 pokusaja u minuti po adresi, pa 10 znaci vise od jedne adrese ili duzi napad, ne jedan operater koji je zaboravio lozinku. |
| `ALERT_LOGIN_FAILURES_WINDOW_MINUTES` | `15` | Prozor u kome se odbijene prijave broje, u minutima (1 do 1440). |

Poruke o gresci u konfiguraciji imenuju varijablu, nikad njenu vrednost. Sa `noop` (samo van produkcije) nista se ne salje, a u logu pri startu stoji jedno upozorenje.

## Probni alarm

`POST /admin/v1/alerts/test` (dozvola `outbox.manage`, samo vlasnik, najvise jednom u minutu) salje poruku `Probni alarm Centralni admin <vreme>` kroz isto podesavanje kanala kao ostala upozorenja (`alertChannelFromEnv`; API ima svoju instancu kanala, worker svoju) i vraca `{sent, provider, message}`. Sa `noop` vraca 200 sa `sent:false` i porukom da probni alarm NIJE poslat. Neuspeh isporuke je takodje 200 sa `sent:false` i samo kodom greske. Svaki poziv ide u audit kao `alerts.test`. Kod: `alerts-test.ts`. U admin-webu isti poziv radi dugme „Pošalji probni alarm“ na stranici Red događaja (vidi ga samo ko ima `outbox.manage`; `sent:false` se prikazuje kao upozorenje, 429 kao poruka o ograničenju). Postupak za vlasnika (bot, chat id, rotacija tokena): [runbooks/telegram-alert-bot.md](runbooks/telegram-alert-bot.md).

## Sta se prijavljuje

- Instalacija bez licence: aktivna on-prem instalacija bez heartbeata ili licence duze od praga (isto pravilo "bez signala" kao oznaka "utihnula" u floti, `fleet/silent.ts`, samo duzi prag). Poziva je worker, posao `stale-license-alerts` na svaki minut.
- Backup Centralnog admina: poslednji proveren backup stariji od 26 h (`BACKUP_STALE_AFTER_HOURS`, 1 do 168) ili bez statusnog fajla. Radi samo kad je `BACKUP_STATUS_FILE` postavljen. Proverava je isti `WorkerAlertRunner` svaki minut; ključ `backup:age`, jedno upozorenje pa "Oporavljeno" kad stigne novi backup. Vidi `docs/backup-restore.md`, odeljak "Status backupa u dashboardu".
- Worker: poslednji otkucaj stariji od tri minuta ili nikad (pravilo `GET /health/worker`). Proverava je API (`WorkerAlertRunner`, svaki minut), jer mrtav worker ne moze sam da javi.
- Zaglavljen outbox dogadjaj: red u `outbox_event` sa `processed_at IS NULL` i `attempts >= STUCK_OUTBOX_AFTER_ATTEMPTS`. Poziva ga worker, posao `stuck-outbox-alerts` na svaki minut, kljuc `outbox:<id dogadjaja>`. Poruka nosi samo id dogadjaja, vrstu i broj pokusaja; `last_error` i ime klijenta se ne salju (greska moze citirati podatke, pogledaj je u panelu). Kad se dogadjaj obradi, stize jedna poruka "Oporavljeno". Pojedinacno se javlja najvise 10 najstarijih (po `seq`); ako ih ima vise, stize jedna poruka "jos N zapelih" (kljuc `outbox:overflow`). Dogadjaj koji je zapeo, a van je tih 10, ne dobija "Oporavljeno" dok se zaista ne obradi.
- Pretplata koja uskoro istice: `trial` ili `active` pretplata sa `current_period_end` u narednih `ALERT_EXPIRY_DAYS` dana (i jos nije prosao, bez vec dospelog `cancel_at`). Poziva je worker, posao `expiry-alerts` jednom na sat, kljuc `expiry:<id pretplate>:<kraj perioda>`. Poruka nosi id pretplate, naziv proizvoda iz kataloga, datum i broj dana; ime klijenta se ne salje. Salje se jednom po periodu: produzenje perioda daje novi kljuc (nova poruka tek kad se novi kraj priblizi), a istekao period se tiho brise, bez poruke "Oporavljeno".
- Ucestale odbijene prijave operatera: broj redova `operator.login_failed` u audit tabeli u poslednjih `ALERT_LOGIN_FAILURES_WINDOW_MINUTES` minuta dostigne `ALERT_LOGIN_FAILURES_THRESHOLD`. Poziva ga worker, posao `login-failure-alerts` na svaki minut, jedan kljuc `login:failures`. Poruka nosi samo broj odbijenih prijava, prozor i broj razlicitih adresa (`Upozorenje: 12 neuspelih prijava operatera u poslednjih 15 min, sa 3 razl. adresa.`). Email, ime operatera i adrese se ne salju: adrese i razlog (`unknown_email`, `inactive`, `bad_password`, `bad_totp`, `totp_replay`) se citaju u panelu, u auditu. Efektivni prag je `min(ALERT_LOGIN_FAILURES_THRESHOLD, 10)`: ogranicenje po nalogu (`LOGIN_EMAIL_LIMIT`, 10 u 15 min) blokira napad na jedan nalog posle 10 pokusaja, pa veci prag nikad ne bi bio dostignut. Redovi `operator.login_throttled` (jedan po prozoru ogranicenja) ne ulaze u broj iz poruke, ali dokazuju da napad traje dok server vraca 429. Ponavlja se po `ALERT_REPEAT_HOURS` dok stanje traje. Red `operator.login_throttled` se trazi u prozoru ili onoliko koliko traje njegova blokada (`windowSeconds` iz reda: 15 min po nalogu, 60 s po adresi, plus 30 s rezerve), sta god je duze, pa kratak prozor (npr. 5 min) ne javlja "Oporavljeno" dok blokada jos traje. "Oporavljeno" stize tek kad u tom razdoblju nema nijednog `operator.login_throttled` reda i broj odbijenih prijava padne ispod polovine efektivnog praga (zaokruzeno navise; 5 za prag 10). Izmedju te polovine i praga stanje se drzi: broj koji titra oko praga (9, 10, 9, 10) daje jedno upozorenje, bez parova upozorenje/oporavljeno. Alarm samo javlja: nema trajnog zakljucavanja prijave.
- Posao u workeru koji stalno pada: isti posao (npr. `invoice-delivery`) nije uspeo 3 pokretanja zaredom (broj je u memoriji workera; uspeh ili preskok ga ne diraju, uspeh ga brise), a worker i dalje otkucava pa alarm iznad cuti. Poziva ga worker, posao `job-failure-alerts` na svaki minut, kljuc `job:<ime posla>`. Poruka nosi samo ime posla i broj; greska je u logu workera (`Job ... failed`). Kad posao opet uspe, stize jedna poruka "Oporavljeno". Pada li `afterCommit` posla (slanje poruka), racuna se kao neuspeh. Bez nove env promenljive; prag je konstanta `JOB_FAILURE_THRESHOLD` u `alerts.ts`. Restart workera brise brojace, ali posao koji od starta nije uspeo nijednom drzi svoje stanje (nema lazne poruke "Oporavljeno", ni kad dva workera rade u preklapanju): "Oporavljeno" stize tek kad taj posao stvarno uspe. Ako je posao i dalje pokvaren, alarm se ponavlja tek posle 3 nova neuspeha. Sati/dnevni poslovi (`invoice-generation`, `invoice-reminders`) javljaju se tek posle 3 sata/dana.
- Zaglavljen outbox i "dead letter": u sistemu ne postoji zavrsno stanje neuspeha. Worker nikad ne odustaje od dogadjaja (R17), pa je alarm iznad ("zaglavljen") jedini i potpun oblik. Nista se ne dodaje.
- Alarm samo javlja. Worker nikad ne odustaje od dogadjaja (R17, nema gornje granice pokusaja) i i dalje ga pokusava jednom na sat; bez alarma bi suspendovana pretplata mogla ostati sa vazecom licencom a da niko ne zna. Postojeci satni log `warnStuckEvents` ostaje.
- Bez Telegrama (`ALERT_PROVIDER=noop`) nema alarma ni za zaglavljen outbox ni za neuspeo backup. Zato produkcija sa `noop` ne startuje: Telegram se podesi pre prvog starta (korak 1 u `go-live.md`), a korak 8 samo proverava da poruka stize.
- Kad problem prode, stize jedna poruka "Oporavljeno" (samo ako je upozorenje stvarno stiglo). Novo utihnuce posle toga javlja odmah.

Poruka nosi samo id instalacije i razlog. Ime klijenta i naziv instalacije se ne salju trecoj strani (ime klijenta moze biti ime fizickog lica); ime se nalazi u panelu po id-u.

## Iskren neuspeh

- Greska Telegrama, istek vremena (5 s) ili mrezna greska bacaju `AlertDeliveryError` sa kodom (`telegram_http_<status>`, `telegram_timeout`, `telegram_network`). Nikad se ne belezi kao poslato.
- Unutar jednog slanja do tri pokusaja (ponavlja se samo istek, mrezna greska, 429 i 5xx; 401 i ostale 4xx ne). Na 429 se poštuje `retry_after`.
- Posle neuspeha sledeci pokusaj za isto upozorenje je za 10 min puta broj neuspeha (ili koliko je Telegram trazio). Posle 5 neuspeha (`gave_up = true`) upozorenje se ne napusta: pokusaji idu sa udvostrucenim razmakom 15, 30, 60 min, pa na svakih `ALERT_RETRY_MAX_MINUTES` (podrazumevano 60, 1 do 1440), uz jedan zapis u logu. `retry_after` sa 429 poštuje se i tada (nikad krace od razmaka). Kad poruka konacno prodje, brojac se vraca na 0 i stize jedna dodatna poruka "Alarm kasni: isporučen sa zakašnjenjem." po prolazu, ma koliko upozorenja kasni (bez ida i imena; ako ona padne, ne ponavlja se). Isto vazi za "Oporavljeno": ako je problem prosao, a ta poruka je pala 5 puta, red ostaje i poruka se salje sa istim razmakom dok ne prodje, jednom po upozorenju. Upozorenje koje nikad nije stiglo, a cije se stanje reseno, brise se bez "Oporavljeno".
- U log ide samo kod. Tekst greske transporta se odbacuje jer moze citirati adresu sa tokenom. Kanal i konfiguracija se ne mogu ispisati sa tokenom (`JSON.stringify`, `String`, `inspect`).
- Najvise 20 poruka po prolazu (plus jedna napomena "Alarm kasni", ako je neko kasnio), sa pauzom od 1,1 s izmedju poruka.

## Stanje i preklapanje

`alert_state` pamti kad je upozorenje poslato, broj neuspeha, sledeci pokusaj, odustajanje i oznaku "u toku" (claim, 2 min). Restart workera ne ponavlja upozorenje. Dva obilaska u isto vreme (preklop pri deploy-u) ne salju istu poruku dvaput jer claim uzima samo jedan. Slanje ide posle commit-a posla i bez otvorene transakcije; nema HTTP poziva pod advisory lock-om.

Odluka da se salje donosi sam claim u bazi, na osnovu stanja koje je u tabeli u tom trenutku, a ne onoga sto je obilazak procitao na pocetku. Obilazak sa zastarelim citanjem ne moze da posalje poruku koju je drugi vec poslao, ni "Oporavljeno" po drugi put.

Poznato ogranicenje: ako slanje uspe, a upis `markSent` posle toga padne (baza nedostupna), claim ostaje 2 min i `sent_at_ms` je prazan, pa ista poruka moze stici ponovo posle isteka claim-a. Zamena je samo moguci duplikat, nikad izgubljeno upozorenje.

Claim za "Oporavljeno" vezan je za epizodu: uzima red samo ako je `sent_at_ms` u bazi jednak onom koji je obilazak procitao. Obilazak sa starim citanjem zato ne javlja oporavak usred novog ispada. Claim traje 2 min racunato od trenutka kad je uzet, ne od pocetka obilaska.

Poznato ogranicenje: ako slanje "Oporavljeno" uspe, a `remove` posle toga padne, red ostaje sa isteklim claim-om i posle 2 min stize druga poruka "Oporavljeno" za isti kljuc. Zamena je samo duplikat, nikad izgubljeno upozorenje.

## Rucno brisanje stanja

Upozorenja koja kasne (`gave_up`) sama se bude: ispravan token ili kraj blokade Telegrama/DNS-a ih isporucuje u roku od najvise `ALERT_RETRY_MAX_MINUTES`. Ako ne zelis da cekas, stanje se brise rucno u bazi:

```sql
DELETE FROM alert_state;
```

Upozorenje: sledeci prolaz ponovo salje sva upozorenja za probleme koji i sada traju (i one koja su vec stigla), a "Oporavljeno" se za brisana stanja ne salje. Za jedan kljuc: `DELETE FROM alert_state WHERE key = 'stale:<id instalacije>';` ili `key = 'worker:heartbeat'`.

Staging compose ne prosledjuje `ALERT_*` ni `TELEGRAM_*` u kontejnere: tamo je `noop`, bez slanja (staging nosi `ADMIN_DEPLOY_ENV=staging`, pa ga produkciona kapija ne proverava). Produkcija to ne sme. Za Telegram na nekom okruzenju te varijable se dodaju u env tog okruzenja za API i worker (isti fajl), uz tajnu van repoa.
Vremena u `alert_state` su milisekunde sata procesa koji pise (jedan sat po tabeli je dovoljan jer je posao u jednom workeru i jednom API-ju).

## Alarm koji nije stigao

Svaki neuspeh slanja beleži se u `alert_state` (`attempts`, `next_try_at_ms`, posle pet pokušaja `gave_up`) i u logu workera (`Alert <vrsta> not delivered: <kod>`, bez URL-a i tokena). Kontrolna tabla (`GET /admin/v1/dashboard`, polje `alerts`) prikazuje koliko alarma nije stiglo, koliko se još pokušava poslati i koliko više nema pokušaja. Kada je `ALERT_PROVIDER` noop, tabla prikazuje da su alarmi isključeni.

Javni `GET /v1/health/alerts` vraća statuse `ok` i `delayed` uz HTTP 200. Uz 503 vraća `failing` ako je neki alarm prešao na sporije pokušaje ili je napušten. Ako je provajder noop i nema takvog alarma, vraća 503 `disabled`. Telo odgovora sadrži samo status i zbirne brojeve. Ruta deli ograničenje po adresi sa `GET /v1/keys` (`KEYS_LIMIT`). Tunel prosleđuje samo `/v1/` pa su `/health` i `/health/worker` dostupni interno.

Slanje alarma za problem koji još traje ponavlja se u sve dužim razmacima, a posle uspešnog slanja nakon pet ili više neuspeha stiže i poruka „Alarm kasni“. Ako problem nestane, a alarm nikad nije stigao, neuspeh se čuva pod ključem `undelivered:<ključ>` i više se ne šalje. Uspešan probni alarm briše sačuvane neuspehe. Pri uspešnom redovnom slanju brišu se sačuvani neuspesi uz izuzetak ključeva napuštenih u tekućem ciklusu. Oni ostaju vidljivi i ako neki od narednih poslova u istom ciklusu pošalje alarm. Za problem koji je nestao bez ijednog neuspeha (`attempts` 0) red se briše čim više nema aktivnog slanja.

## Test

Telegram se u testovima nikad ne poziva: laziran `fetch` i lokalni HTTP server na 127.0.0.1 (429, 5xx, bez odgovora). Sa Postgresom radi `alerts.db.spec.ts` (upit, prag 48 h, restart, claim).

## Nije pokriveno

- Redosled izvora u upitu je `last_heartbeat_at`, pa prva licenca, pa `created_at` (isto kao `silent.ts`). Sve tri grane su pokrivene u `alerts.db.spec.ts`.
- Pravi Telegram nije probavan.
