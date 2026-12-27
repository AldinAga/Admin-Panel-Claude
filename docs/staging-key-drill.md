# Staging proba rotacije i opoziva ključa za potpis (kontrolna lista)

Oznaka: [Centralni Admin - chat 2] Staging proba rotacije ključa. Odgovara tački B4 u `management/LICENSING-100.md` ("opoziv i rotacija sa živim gatewayem i hubom, i offline istek", T-013).

Samo staging NAS (`192.168.1.199`, API na portu 4100). Produkcija (`admin.ald1n.com`) se ne dira, skripta to odbija. Probu izvodi vlasnik, jer rotacija i opoziv traže njegov TOTP. Nijedna lozinka, token ni TOTP ne ide u fajl, u čet ni u log.

Pre ove liste postoje `scripts/staging-rotation-drill.mjs` i [runbooks/rotation-revoke-drill.md](runbooks/rotation-revoke-drill.md). Oni mere vreme i sami potpisuju `GET /v1/license` privatnim ključem test instalacije. Ova lista je kraća, vodi vlasnika ručno i prati živi gateway (`pos-site-gateway-test`), a skripta `infra/staging/drills/staging-key-drill.ps1` radi samo operaterski deo (prijava, rotacija, opoziv, čitanje stanja). Bira se jedno od ta dva puta, ne oba u istom prolazu: oba rotiraju iznova.

## Šta treba pre

1. Test instalacija: `Test KDS gateway`, `7657bc2d-4e2f-4c65-a724-f4410fde8c63`, status `active` (DRILL-T013). Gateway i Recepcija se ne diraju. Skripta odbija instalaciju čije ime ne počinje sa "Test".
2. Tri sveža TOTP koda, svaki različit od prethodnog (prijava, rotacija, opoziv). Posle svakog sačekaj sledeći kod od 30 sekundi.
3. Operater sa ulogom owner (dozvola `key.rotate`).
4. Admin-worker radi i deli volumen `claude-staging_keys` sa API-jem. Bez toga se nova licenca ne izdaje preko outbox-a.
5. Isti `:4100` gleda i `pos-cloud-api`, pa rotacija i opoziv mogu da utiču na ceo POS staging. Ništa drugo da nije u toku (deploy, seed, restore).
6. Popravka AP #166 (re-potpis licence pod tekućim ključem bez workera) je pregledana, ali nije obavezno spojena. Ako nije na stagingu, korak 7 se oslanja na worker i outbox.

## Pokretanje

Prvo suvi prolaz. Ne šalje nijedan HTTP poziv i ne traži tajne:

```powershell
cd D:\ClaudeData\wt-drill-b4
.\infra\staging\drills\staging-key-drill.ps1 -BaseUrl http://192.168.1.199:4100 -OperatorEmail <email operatera> -DryRun
```

Zatim pravo pokretanje (traži lozinku i TOTP, unos se ne prikazuje):

```powershell
.\infra\staging\drills\staging-key-drill.ps1 -BaseUrl http://192.168.1.199:4100 -OperatorEmail <email operatera> -InstallationId 7657bc2d-4e2f-4c65-a724-f4410fde8c63
```

Bez `-InstallationId` koraci 7 i 8 su UNVERIFIED. `-AllowedHosts` dozvoljava samo tačno navedene adrese (podrazumevano `192.168.1.199` i `localhost`); ako sadrži `ald1n.com` ili je adresa u `-BaseUrl` takva, skripta staje pre ičega. Izlazni kodovi: 0 PASS, 1 FAIL, 2 loš ulaz ili odbijena adresa, 3 prekinuto, 4 neproveren korak.

Koraci ispod su numerisani isto kao u ispisu skripte.

## 0. Prijava

Skripta traži lozinku i TOTP #1 i otvara sesiju operatera. Token se drži samo u memoriji i maskira se u ispisu. Na kraju se zatvara samo ta sopstvena sesija.

- [ ] Prijava prošla (`0 prijava PASS`).

## 1. Stanje pre

Skripta čita `GET /v1/keys` (javno), `GET /admin/v1/keys`, `GET /admin/v1/dashboard` i instalaciju.

- [ ] Tačno jedan otvoren ključ u `/v1/keys` (`active_until: null`). Zapiši ga: to je `KEY_A`.
- [ ] `KEY_A` je i ključ licence test instalacije (skripta ispisuje da/NE).
- [ ] `outbox.stuck` je 0 (inače staje).
- [ ] Zapisana revizija licence instalacije pre probe.

## 2. Backup i pin

Skripta samo pita, ne proverava.

- [ ] Svež backup (baza i keys tar) neposredno pre probe. Poslednji u DRILL-T013 je od 23.12. 09:47Z i restore ključeva nije proban, pa uradi novi.
- [ ] Pin gatewaya (`CENTRAL_ADMIN_ROOT_KEYSET`) je goli oblik `{issued_at, keys}`, ne potpisana omotnica. Posle rotacije omotnicu gateway odbija (docs/runbooks/key-rotation.md, odeljak 5).

## 3. Rotacija

Skripta traži potvrdu (y/N), pa TOTP #2 i zove `POST /admin/v1/keys/rotate`. Očekuješ `201 { newKeyId }` (`KEY_B`). Ako nije 201, ništa nije promenjeno.

- [ ] Potvrđeno "y" tek posle backupa.
- [ ] `3 rotacija PASS`, zapisan `KEY_B`.

## 4. Provera /v1/keys

- [ ] `GET /v1/keys`: `issued_at` noviji, jedan otvoren ključ i to `KEY_B`, `KEY_A` je još u skupu sa datumom `active_until`.
- [ ] `GET /admin/v1/keys`: `KEY_A` je `retiring`, `KEY_B` je `active`.

Ako ovo ne izgleda tako, ne opozivaj dalje.

## 5. Gateway prihvata novi set

Server ne beleži koji potrošač je primio koji skup, pa se ovo vidi samo u logu gatewaya.

- [ ] U logu `pos-site-gateway-test` vidi se da je prihvatio skup sa `KEY_B` (hoda lanac `GET /v1/keys?since=`) i da nema greške o ključu.
- [ ] Ako je na stagingu hotel hub, isto.

Bez ovoga ne opozivaj: skripta na to upozorava, a u beleški rezultata korak je UNVERIFIED.

## 6. Opoziv starog ključa

Skripta traži potvrdu (y/N), pa TOTP #3 (sledeći 30-sekundni kod) i zove `POST /admin/v1/keys/<KEY_A>/revoke`. Očekuješ `200 { status: "retired", alreadyRetired: false }`. Aktivan ključ se ne može opozvati (`409 key_is_current`).

- [ ] `KEY_A` nije više u `GET /v1/keys`, ostaje samo `KEY_B`.
- [ ] Zabeleži sat opoziva. Do nove licence licence potpisane sa `KEY_A` ne prolaze (cena opoziva).

## 7. GET /v1/license i heartbeat daju novu reviziju pod novim ključem

Skripta ispituje instalaciju kao operater (do `-PollTimeoutSec`, podrazumevano 180 s) i čeka da `licenses[0].keyId` postane `KEY_B` uz veću reviziju. Novu reviziju pravi gateway na sledeći heartbeat ili `GET /v1/license` (AP #166, bez workera) ili worker preko outbox-a (opoziv ubacuje `subscription.changed`).

- [ ] Revizija veća nego u koraku 1 i `keyId` je `KEY_B`.
- [ ] `outbox.pending` pada na 0, `stuck` ostaje 0.
- [ ] Zabeleženo koliko sekundi od opoziva do nove revizije.

Ako je worker bio zaustavljen i licenca je ipak stigla pod `KEY_B`, to je dokaz za AP #166. Zaustavljanje workera radi samo vlasnik, kao poseban ponovljen prolaz.

## 8. Gateway odbija staru licencu

- [ ] U logu gatewaya: licenca potpisana sa `KEY_A` je odbijena (nepoznat ključ), pa je prešao na novu reviziju sa `KEY_B` i radi normalno.
- [ ] Gateway i Recepcija nisu dirani.

## 9. Povratak

Rotacija i opoziv nemaju "nazad". Jedini povratak je restore baze i keys iz backupa iz koraka 2, što je odluka vlasnika, i briše sve licence potpisane od tada. Staging skup više nikad nije onaj sa jednim ključem. `.pem` opozvanog ključa ostaje na disku.

- [ ] Završno stanje: `outbox.stuck` je 0, u `/v1/keys` samo `KEY_B`.
- [ ] Odmah backup, pa `restore-test-keys.sh` sa `EXPECTED_KEY_ID=<KEY_B>` (go-live-komande-vlasnika.md, odeljak 3).
- [ ] Rezultat (sažetak koji skripta ispiše, bez tajni) i sati iz koraka 3, 6, 7 pošalji timu.

## Šta ova lista ne dokazuje

- Skripta ne potpisuje zahteve instalacije, pa sama ne zove `GET /v1/license` i heartbeat. Novu reviziju vidi preko admin API-ja, a prijem na gatewayu potvrđuje vlasnik iz loga.
- Offline istek licence (druga polovina tačke B4) ovde nije obuhvaćen.
