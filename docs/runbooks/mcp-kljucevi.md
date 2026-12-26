# MCP ključevi (Centralni Admin)

Ključ (`mk_...`) dozvoljava alatu, na primer MCP serveru, da zove operatorske rute Centralnog Admina bez prijave. Ključ radi u ime operatora koji ga je napravio. Tehnički ugovor je u `docs/admin-api.md`, odeljak „Automation keys“.

## Ko pravi ključ

U Adminu, vlasnik: meni **MCP ključevi** → „Novi ključ“. Isto se može i preko API-ja, kao ispod.

Pravi ga operator za sebe, sa sesijom i svežim TOTP kodom. Ključ ne može da napravi, izlista ni opozove drugi ključ.

Redosled:

1. Prijavite se u Admin i uzmite sesiju (`POST /admin/v1/auth/login`).
2. Uzmite svež TOTP kod iz aplikacije za autentikaciju.
3. Pošaljite `POST /admin/v1/api-keys` sa zaglavljima `Authorization: Bearer <sesija>` i `X-TOTP: <kod>`, a u telu `{ "name": "Claude MCP", "scope": ["read"], "expiresInDays": 90 }`.
4. U odgovoru je polje `key`. To je jedino mesto na kom se ključ vidi. Sačuvajte ga odmah, na primer u upravljač lozinki. Server čuva samo heš, pa se izgubljeni ključ ne može povratiti: opozovite ga i napravite novi.

Ključ ne upisujemo u repo, u čet ni u log. Unosi ga vlasnik, ne asistent.

## Opsezi

| Opseg | Šta dozvoljava |
| ----- | -------------- |
| `read` | Čitanje: klijenti, proizvodi, planovi, pretplate, instalacije, flota, audit, dashboard, računi, uplate. |
| `write` | Obične izmene: novi proizvodi, otpremanje izvoda, probno alarmiranje. |
| `sensitive` | Pravljenje i izmenu klijenta (PIB, naziv i SEF id idu na fakture), sve što menja cenu, status ili period pretplate, popust, kod za aktivaciju, opoziv instalacije, ciljeve izdanja i kanal instalacije (menjaju koji softver radi kod klijenta), izmenu proizvoda (trajanje zakupa i odlaganje ponovo izdaju sve licence), servisne tokene, ključeve za potpis, operatere, brisanje iz outbox-a i svaku radnju sa novcem (račun, ponovno slanje računa u SEF, storno, uplata, knjiženje i ignorisanje stavke izvoda). |

Opsezi su odvojeni. `sensitive` ne uključuje `read` ni `write`, pa za MCP koji i čita i menja treba navesti sva tri. Preporuka: počnite sa `["read"]`, a `write` i `sensitive` dodajte tek kad zatrebaju.

Potpuna tabela ruta je u `apps/admin-api/src/operators/api-key-scopes.ts`. Ruta koja nije u tabeli zatvorena je za svaki ključ.

## TOTP

Rute koje danas traže `X-TOTP` traže ga i za ključ: kod unosi čovek, ne ključ. To su operateri, servisni tokeni, ključevi za potpis, opoziv instalacije, outbox discard, poziv vlasniku, storno, poništenje računa i povraćaj uplate, kao i sve tri rute za ključeve. Kod važi jednom: isti kod drugi put daje `401 totp_required`.

Zaštita od pogađanja ima dva dela.

- Sesija: 5 pogrešnih kodova u 15 minuta zaključavaju proveru koda tog operatera (`429 totp_locked`, zaglavlje `Retry-After` u sekundama). Dok traje zaključavanje ne prolazi ni tačan kod, a odgovor je isti kao za pogrešan. Prođe samo od sebe posle 15 minuta; ne postoji ručno otključavanje. Audit ima red `operator.totp_locked`.
- Ključ: svaki pogrešan kod poslat sa ključem broji se na tom ključu, za čitav njegov život (ne resetuje ga ni vreme ni tačan kod). Peti pogrešan kod opoziva ključ i ostavlja audit red `api_key.revoked_totp_failures`. Taj zahtev dobija `401 totp_required`, a svaki sledeći sa tim ključem `401 api_key_invalid`, i sa tačnim kodom. Ključ ne zaključava operatera, pa vlasnik uvek može sesijom da opozove ostale ključeve.

Ako vidite jedan od ta dva audit reda a niste vi pogrešili, neko pogađa kod ili drži vašu sesiju. Lozinka se ne menja kroz API ni komandom, pa postupak je ovaj:

1. Prijavite se i iz sesije sa svežim TOTP kodom opozovite sve ključeve operatera (`DELETE /admin/v1/api-keys/<id>` za svaki, id-jevi su u `GET /admin/v1/api-keys`). Ako je sesija zaključana (`totp_locked`), sačekajte do 15 minuta ili zamolite drugog owner-a.
2. Drugi owner može da ugasi vaš nalog: `PATCH /admin/v1/operators/:id { "status": "disabled" }` (traži TOTP). Time se u istoj transakciji opozivaju sve vaše sesije i svi vaši ključevi.
3. Novi ključ pravi samo sesija sa svežim TOTP kodom (`POST /admin/v1/api-keys`). Stari, opozvani ključ se ne može oživeti.

Prag i trajanje se podešavaju promenljivama `TOTP_MAX_FAILURES` i `TOTP_LOCK_MINUTES`.

## Rok

Podrazumevano 90 dana, najviše 365. Posle roka ključ vraća `401 api_key_invalid`. Zamena je novi ključ, pa opoziv starog. Aktivnih ključeva može biti najviše 20 po operateru.

## Opoziv

- Jedan ključ: `DELETE /admin/v1/api-keys/<id>` sa sesijom i `X-TOTP`. Radi odmah. `id` se vidi u `GET /admin/v1/api-keys`, uz prefiks ključa.
- Svi ključevi jednog operatera: onemogućite operatera (`PATCH /admin/v1/operators/:id { "status": "disabled" }`, traži TOTP). Njegovi ključevi se tada opozivaju u istoj transakciji, kao i sesije, pa ni povratak u status `active` ne vraća nijedan ključ. Operater posle toga pravi nove.
- Ključ pamti dozvole operatera iz trenutka izdavanja i koristi samo ono što je u preseku tih dozvola i trenutnih: promena uloge ne proširuje stare ključeve (za nove ovlašćenja napravite novi ključ), a operateru koji gubi ulogu ključ gubi iste dozvole istog trenutka. Promena uloge ne opoziva ključeve, a ostavlja audit red `operator.update`.

Kad ključ procuri: opozovite ga, pogledajte audit (`api_key.use`, vidi niže) za period korišćenja i napravite novi.

## Šta ključ ne sme

- Da pravi, lista ili opoziva ključeve.
- Da se prijavi, osveži ili završi sesiju.
- Da radi više od svog operatera. Operater sa ulogom `readonly` dobija ključ koji ne može da menja ništa, bez obzira na opseg.
- Da radi na ruti van svog opsega (`403 scope_insufficient`).
- Da pređe ograničenje zahteva: 120 u minutu po ključu. Podešava se promenljivom `API_KEY_RATE_LIMIT_PER_MINUTE` (1 do 100000); posle izmene treba restart API-ja.

## Audit

Svaki zahtev preko ključa koji nije `GET` i prošao je sve provere ostavlja red `api_key.use` pre izvršenja rute: kanal `mcp`, id ključa, ruta, metoda i putanja (iz putanje se vidi koja je pretplata, uplata ili klijent u pitanju). Pored njega stoji obični red radnje (na primer `client.update`). Čitanja ne ostavljaju red; `lastUsedAt` na ključu se pomera najviše jednom u minutu. Pravljenje i opoziv ostavljaju `api_key.create` i `api_key.revoke`. U audit-u nema ni ključa ni njegovog heša.

Pregled: `GET /admin/v1/audit?entityType=api_key&entityId=<id ključa>` daje sve što je taj ključ radio.

## Poznata ograničenja

- Ukradena sesija može slanjem pogrešnih kodova da drži vlasnika zaključanog sve dok sesija traje (do 24 h). Preporuka: imati bar još jedan owner nalog, koji ugasi zaključani nalog i opozove sesije.
- Odjava (`logout`) i obnova sesije ne opozivaju ključeve: ključ je zaseban pristup. Zato posle odjave treba pogledati `GET /admin/v1/api-keys` i opozvati ključeve koje ne prepoznajete. Ključ ne može nastati iz sesije koja je već ugašena (proverava se u istoj transakciji kao upis).
- Admin API nema promenu ni reset lozinke ili TOTP-a operatera; ako se doda, mora u istoj transakciji da opozove ključeve tog operatera.
- Opoziv ključa i trošenje TOTP koda nisu pod istim zaključavanjem u bazi. Zahtev koji stigne u istom trenutku kad se ključ opoziva može još jednom da prođe; posledica je zanemarljiva.
- `extend` produžava period, ne menja status: suspendovana pretplata ostaje suspendovana dok se status ne promeni posebno.
- Popust je zasad samo podatak (naplata je isključena) i nema `expected...` preduslov: dva istovremena pisca se ne otkrivaju, važi poslednji upis. Audit čuva pre i posle.
- Ograničenje zahteva po ključu (120 u minutu) broji se u memoriji jednog procesa API-ja; restart ga briše, a više procesa ima svaki svoj broj.
- Uvoz izvoda (`create_bank_import`) je `write`, bez potvrde u MCP-u. Ignorisanje reda izvoda je `sensitive` jer se red posle ne može proknjižiti.
- `confirm_token` i sesije MCP servera su u memoriji procesa. Restart `admin-mcp` ih briše: pregled se traži ponovo, a klijent otvara novu sesiju.

## Provera posle uvođenja

1. Napravite ključ sa `["read"]`, pa `GET /admin/v1/auth/me` sa `Authorization: Bearer mk_...` mora da vrati vašeg operatera.
2. Isti ključ na `POST /admin/v1/clients` mora da vrati `403 scope_insufficient`.
3. Ključ na `POST /admin/v1/api-keys` mora da vrati `403 api_key_not_allowed`.
4. Opozovite ključ pa ponovite korak 1: očekuje se `401 api_key_invalid`.
