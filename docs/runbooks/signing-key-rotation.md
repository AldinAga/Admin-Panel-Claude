# Rotacija ključa potpisivanja

Rotaciju radi samo vlasnik, sa TOTP kodom iz Google Authenticator-a. Redovno jednom godišnje, a van reda odmah kad postoji sumnja da je ključ procureo. Claude proverava i posmatra, nikad ne rotira i ne opoziva.

Ovaj dokument je kratak vodič za vlasnika. Pun tehnički opis (šta tačno radi transakcija, sve provere posle, povratak) je u [key-rotation.md](key-rotation.md) (engleski), a plan i pinovanje gateway-a u [production-deploy-plan.md](../production-deploy-plan.md), sekcija 8. Ugovor za klijente: [installation-api.md](../installation-api.md) i [signed-license-check.md](../contracts/signed-license-check.md). Ništa ovde nije pokrenuto. Šta se ne može potvrditi iz repoa, označeno je sa "provera: nepotvrđeno".

## Kad se radi šta

Ima dva različita postupka, i oni nisu zamena jedan za drugi.

Rotacija je redovan godišnji posao. Novi ključ počinje da potpisuje u istom trenutku kad se skup objavi, a stari ključ ostaje u skupu kao `retiring` dok ne istekne `retire_after`. Sve licence koje je stari ključ potpisao i dalje važe.

Opoziv (revoke) je za sumnju na curenje. Ključ odmah izlazi iz objavljenog skupa i licence koje je potpisao prestaju da važe. Worker ih ponovo izdaje novim ključem. Opoziv ne radi na aktivnom ključu (`409 key_is_current`), pa se prvo rotira, a tek onda opoziva stari.

Sama rotacija ne štiti od curenja. Procureli ključ u statusu `retiring` i dalje potvrđuje licence, uključujući unazad datirane, sve do `retire_after`.

## Pre rotacije

1. Poslednji backup je ispisao `BACKUP OK` i mlađi je od 26 sati ([infra/production/backup/README.md](../../infra/production/backup/README.md)). Skripta proverava da svaki red u `signing_key` ima svoj `<key_id>.pem` u arhivi ključeva.
2. Worker radi i deli isti `SIGNING_KEYS_DIR` sa API-jem. Inače worker ne može da potpiše novim ključem.
3. `GET /admin/v1/dashboard` pokazuje `outbox.stuck` jednako 0. Nema deploy-a, restore-a ni migracije u toku.
4. Vlasnik ima aparat sa Google Authenticator-om i čeka sledeći kod. Kod je jednokratan, a za rotaciju mora biti drugi nego onaj za prijavu.
5. Tiho doba dana. Izdavanje licenci čeka samo dok traje transakcija rotacije.
6. Claude objavi najavu u Telegramu.

Zabranjeno na stagingu bez vlasnika: pokretati rotaciju ili opoziv, jer oba traže TOTP vlasnika i menjaju skup koji POS i hotel build već pinuju. Ne kopirati ključeve ni dump između stagingа i produkcije ([production-deploy-plan.md](../production-deploy-plan.md), sekcija 3). Staging rotacija i opoziv uvežbavaju se samo kad je vlasnik prisutan i sam unosi kod.

## Rotacija

Endpointi su u `apps/admin-api/src/keys/keys.controller.ts`. Za operatera (uloga `owner`, dozvola `key.rotate`, svež TOTP):

- `GET /admin/v1/keys` lista ključeva i `latestKeySetIssuedAt`.
- `POST /admin/v1/keys/rotate` sa zaglavljima `Authorization: Bearer <TOKEN>` i `X-TOTP: <CODE>`. Odgovor je `201 { newKeyId }`.
- `POST /admin/v1/keys/<keyId>/revoke` sa istim zaglavljima. Odgovor je `200 { keyId, status: "retired", alreadyRetired }`.

U web aplikaciji: Ključevi, "Rotiraj ključ", "Nastavi", pa svež kod. Opoziv: na redu starog ključa sa statusom "Povlači se" dugme "Opozovi ključ", dijalog sa upozorenjem (samo za sumnju na curenje, nepovratno, pre toga proveriti Red događaja i worker, posle toga da nema zaglavljenih događaja), "Nastavi", pa svež kod. Aktivan i već povučen ključ nemaju dugme. API je i dalje moguć za skripte.

Šta rotacija menja, u jednoj transakciji pod ekskluzivnim lock-om:

1. Upiše datoteku novog privatnog ključa (nikad ne prepisuje postojeću) i novi ključ u bazu kao `active`. Id ima oblik `sig-<UTC vreme>-<sufiks>`.
2. Stari ključ postaje `retiring`, sa `active_until` jednako sad i `retire_after` jednako sad plus najveći `lease_days + grace_days` po proizvodima (37 dana ako proizvoda nema, najviše 90).
3. Ključevi kojima je `retire_after` prošao postaju `retired` i ispadaju iz novog skupa.
4. Objavi se novi skup ključeva, potpisan **starim** ključem. `issued_at` je strogo veći od prethodnog.
5. Upiše se audit `key.rotate`.

Ako je odgovor drugačiji od 201, ništa nije promenjeno. `503 signing_key_unavailable` znači da nedostaje `.pem` nekog ključa: vratiti ga iz poslednje arhive ključeva, ne praviti zamenu.

## Šta se menja za klijente

Klijenti ne dobijaju ništa nasilno. Svaka licenca i svaki odgovor na `POST /v1/licenses/check` nosi `key_id` ključa koji ga je potpisao. Kad instalacija vidi `key_id` koji ne poznaje, sama pita javni endpoint.

- `GET /v1/keys` je javan i vraća poslednji potpisani skup (`operationId: getKeySets` u [openapi/v1.json](../openapi/v1.json)). Odgovor se kešira 5 minuta (`Cache-Control: public, max-age=300`), a ograničenje je 60 zahteva u minuti po adresi.
- `GET /v1/keys?since=<ISO 8601 UTC sa Z>` vraća `{ keySets }`: do 50 skupova izdatih posle tog vremena, od najstarijeg. Pogrešan oblik vremena je `400 invalid_since`. Pre prvog ključa endpoint vraća `503`.
- Klijent prođe taj lanac od skupa koji već veruje, a svaki skup proverava funkcijom `acceptKeySet` iz `@platform/licensing`. Hub čita odgovor kitovom funkcijom `parseKeySetsResponse` (kit 0.6.1, ugovor u [signed-license-check.md](../contracts/signed-license-check.md)). `keys.e2e-spec.ts` hrani `GET /v1/keys` upravo toj funkciji.
- Preklapanje: tokom `retire_after` prozora u skupu su i stari i novi ključ. Stara licenca ostaje važeća, nova je potpisana novim ključem. Zato ne treba menjati pin u gateway-ima posle redovne rotacije.
- Pin za novu instalaciju je goli oblik `{issued_at, keys}` iz tekućeg skupa, nikad potpisana omotnica ([production-deploy-plan.md](../production-deploy-plan.md), "Pinovanje gateway-a posle rotacije").
- Gateway mora da izađe na `admin.ald1n.com:443`. Bez toga šetnja lanca ne uspeva.

Provera: POTVRĐENO čitanjem koda 2026-12-23 (nije pokrenuto): POS gateway šeta lanac sa `?since=<issued_at pina>` do 10 strana i svaki skup prima kroz `acceptKeySet` (`apps/site-gateway/src/licensing/licence-manager.ts:528-556`, klijent `licence-client.ts:145-152` čita `{keySets}`); isto radi hotel hub (`apps/hotel-hub/src/licensing/central-admin.client.ts:290-301`). Skup iz `keySet` pri aktivaciji gateway prima samo kao potpisanu omotnicu (`licence-manager.ts:393`).

## Provera posle rotacije

1. `curl -s https://admin.ald1n.com/v1/keys`: novi ključ ima `active_until: null`, stari ima datum. Mogu biti i stariji ključevi iz prethodnih rotacija, dok im traje `retire_after`.
2. `GET /admin/v1/keys`: stari `retiring` sa `retireAfter`, novi `active`. `latestKeySetIssuedAt` je isti kao `payload.issued_at` iz tačke 1, a `keys.activeKeyId` na kontrolnoj tabli jednak `newKeyId`.
3. Poziv `POST /v1/licenses/check` sa tokenom `hosted_service`: `signed.key_id` jednak novom ključu.
4. Probna aktivacija na test pretplati još izdaje licencu. Ne pravimo prave podatke klijenta za ovu proveru.
5. Odmah ponovo `infra/production/backup/backup.sh`, pa `restore-test-keys.sh` sa novim aktivnim `key_id`. Dok se backup ne završi, novi privatni ključ postoji samo na NAS-u.

Ako `.pem` aktivnog ključa nestane, rotacija ne pomaže: ona potpisuje novi skup starim aktivnim ključem, pa i ona vraća `503 signing_key_unavailable`. Jedini opisan put je vraćanje `.pem` iz poslednje arhive ključeva ([README backupa](../../infra/production/backup/README.md)). Potpuno nov koren poverenja NIJE opisan. To je odluka vlasnika i pokreće se samo kad vlasnik to zatraži.

Kako se zna da su klijenti preuzeli novi skup: server to ne beleži. Nijedan zahtev ne prijavljuje koji skup instalacija drži, pa ne postoji tabela ili ekran koji to pokazuje (provera: nepotvrđeno, nije nađeno u `apps/admin-api/src`). Posredni dokaz je `key_id` u licenci instalacije posle sledećeg obnavljanja ili ponovnog izdavanja, i nedostatak `unknown_key` grešaka u logu gateway-a. Za svaku produkcionu instalaciju vlasnik proveri licencu na stranici instalacije posle prvog ciklusa obnove.

## Opoziv

Samo kad ključ možda jeste procureo. Posle rotacije, sa drugim svežim kodom (sačekati sledeći kod od 30 sekundi):

1. `POST /admin/v1/keys/<STARI_KEY_ID>/revoke`.
2. Ključ postaje `retired` sa `retire_after` jednako sad, objavljuje se novi skup bez njega, potpisan tekućim ključem. Audit `keys.revoke`. Ponovljen poziv vraća `alreadyRetired: true` i ništa ne upisuje. Nepoznat id je `404 key_not_found`.
3. Za svaku pretplatu sa aktivnom instalacijom i licencom potpisanom tim ključem u outbox ide događaj `subscription.changed`, pa worker licence ponovo izdaje tekućim ključem. Claude prati da se outbox prazni.
4. Posledica: dok instalacija ne dobije novu licencu, njena licenca sa opozvanim `key_id` ne prolazi proveru (`unknown_key`). To je cena opoziva i vlasnik je mora prihvatiti.
5. `.pem` opozvanog ključa ostaje na disku kao dokaz. Briše se ručno tek kad se incident zatvori i backup bez njega bude prihvaćen.

Provera: instalacija pinovana na koren koji navodi opozvani ključ može da šeta lanac, prema pravilima 4 do 6 u `acceptKeySet` (Platform Kit, `packages/licensing/src/keyset.ts:114-126`): svaki skup mora da potpiše ključ koji je u prethodno prihvaćenom skupu otvoren, pa opoziv starog ključa ne prekida lanac, jer skup bez njega potpisuje tekući ključ. Pročitano, nije pokrenuto; gateway pinuje `@platform/licensing` 0.3.0, a čitan je `master` Platform Kit-a.

## Povratak (rollback)

Poništavanja rotacije kroz API nema. Kontroler ima samo `rotate` i `revoke`.

- Neuspela rotacija se vraća sama, ništa se ne menja.
- Nedostaje `.pem`: vratiti datoteku iz poslednje arhive ključeva u `keys` volume. Zato je backup posle rotacije obavezan.
- Novi ključ je loš, a fajlovi su celi: ispravlja se unapred. Stare licence važe jer je stari ključ još u skupu, nove potpisuje novi.
- Vraćanje baze i ključeva iz backupa pre rotacije jedini je pravi povratak. Pri tom pada svaka licenca potpisana novim ključem i gubi se sve upisano posle backupa. To odlučuje samo vlasnik.
- Nikad ne brisati `.pem` ključa u statusu `active` ili `retiring`, ne menjati ručno redove `signing_key` i `key_set`, i ne pokretati dve rotacije istovremeno.
- Nikad ne lepiti privatni ključ ni `.pem` u pin, čet ili repo.
