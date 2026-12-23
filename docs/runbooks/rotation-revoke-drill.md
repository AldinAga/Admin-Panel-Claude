# Proba rotacije ključa i opoziva na stagingu (skripta)

Ovo je priprema za stavku 6 go-live liste. Ništa ovde nije pokrenuto. Skriptu `scripts/staging-rotation-drill.mjs` pokreće vlasnik, jer rotacija, opoziv ključa i opoziv instalacije traže njegov TOTP. Produkcija se ne dira: skripta odbija svaki host osim staging NAS-a (`192.168.1.199` ili jedan host iz `STAGING_ALLOWED_HOST`), isti čuvar kao `staging-seed-licenses.mjs`. Kratka verzija bez skripte je u [go-live-komande-vlasnika.md](../owner/go-live-komande-vlasnika.md), odeljak 2.

## Šta skripta meri

Ona glumi potrošača: čita javni `GET /v1/keys` i potpisuje `GET /v1/license` privatnim ključem test instalacije, tačno kao gateway.

1. Od upisa rotacije do trenutka kad se vidi novi skup ključeva (novi aktivni ključ, stari još objavljen).
2. Od opoziva starog ključa do skupa bez njega, pa do licence potpisane novim ključem (to radi worker preko outbox-a).
3. Od opoziva instalacije do prvog `403 installation_revoked` na `GET /v1/license`.

Za svaku proveru piše PASS ili FAIL, a na kraju JSON i Markdown izveštaj bez tajni.

## Pre pokretanja: odluke sa chatom 13 (staging NAS)

Dok ovo nije odgovoreno, ne pokreći `--execute`.

1. Koja je test instalacija? Treba `id` (UUID) instalacije čije ime počinje sa `TEST` (npr. `TEST-POS-ACTIVE` iz seed skripte). Opoziv je trajan: ta instalacija se više ne vraća. Nova se pravi novim kodom za aktivaciju.
2. Odakle privatni ključ te instalacije? Skripta ga čita iz PEM fajla (PKCS8, Ed25519) čiji put daje `DRILL_INSTALLATION_KEY_FILE`. Ako ga drži samo POS gateway, ili se instalacija aktivira posebno za probu uz ključ koji pravi vlasnik, ili se licenca ne meri (skripta tada meri samo skup ključeva).
3. Ko drži TOTP? Samo vlasnik. Treba mu tri različita sveža koda (rotacija, opoziv ključa, opoziv instalacije), svaki od 30 sekundi, i svaki različit od koda za prijavu.
4. Posmatra li se pravi potrošač (POS gateway ili hotel hub na stagingu)? Ako da: koji log se prati i za kojim redom (`unknown_key`, `no_trusted_keys`, `installation_revoked`), i da li je njegov pin korena goli oblik `{issued_at, keys}`. Pravi potrošač se ne vidi na serveru, vidi se samo u njegovom logu.
5. Radi li worker na stagingu i dele li API i worker isti `SIGNING_KEYS_DIR`? Bez toga korak B2 ne dobija novu licencu.
6. Postoji li backup pre probe? Posle rotacije novi privatni ključ postoji samo na NAS-u, pa odmah backup i `restore-test-keys.sh` (go-live-komande-vlasnika.md, odeljak 3).
7. Da li je u toku nešto drugo na stagingu (deploy, seed, restore)? Rotacija drži zaključavanje izdavanja dok traje.

## Priprema (PowerShell)

Vlasnik se prijavi u admin web (ili API) i uzme token operatera. Token ne ide u fajl, u argument ni u čet.

```powershell
$env:STAGING_API_URL = 'http://192.168.1.199:4100'
$env:STAGING_OPERATOR_TOKEN = Read-Host 'Token operatera' -MaskInput
$env:DRILL_INSTALLATION_KEY_FILE = 'D:\put\do\test-installation-ed25519.pem'   # opciono, vidi odluku 2
```

Na Windows PowerShell 5.1 `-MaskInput` ne postoji; tamo koristi `$env:STAGING_OPERATOR_TOKEN = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR((Read-Host 'Token' -AsSecureString)))`.

Prvo suvi prolaz. On ne šalje ništa i ne traži token:

```powershell
node scripts/staging-rotation-drill.mjs --installation <UUID_TEST_INSTALACIJE> --revoke-old-key
```

Očekuješ šest numerisanih koraka sa rutama i red `DRY RUN (no network, nothing written)`. Izlazni kod 0.

## Pokretanje

Varijanta 1, vlasnik radi u admin webu (ima dugme "Rotiraj ključ"). Skripta staje i čeka Enter. T0 je tada trenutak Entera, a klik je bio malo ranije. Zato je izmereno vreme DONJA granica pravog vremena. Greška je obično nekoliko sekundi:

```powershell
node scripts/staging-rotation-drill.mjs --installation <UUID> --execute
```

Varijanta 2, skripta sama zove rutu, a vlasnik ukucava kod kad ga pita. T0 se uzima neposredno pre poziva:

```powershell
node scripts/staging-rotation-drill.mjs --installation <UUID> --totp-prompt --execute
```

Opoziv starog ključa (B2) nije u podrazumevanom toku. Dodaje se samo posle odeljka "B2: ponovno pinovanje" ispod, uz `--revoke-old-key`.

Kako se meri. Sekunde idu od T0 do trenutka kad stigne PRVI odgovor koji pokazuje novo stanje (ključ u `GET /v1/keys`, `403` na licenci). Oduzima se samo T0, ništa drugo. Trajanje samog poziva upisuje se posebno ("call duration"), a "seconds from the end of the revoke call" je isto merenje bez trajanja poziva. Rezolucija svakog merenja je razmak ispitivanja (`--poll-interval-ms`, podrazumevano 2 s): stvarno stanje je nastalo najviše taj razmak pre prvog odgovora koji ga pokazuje. Uz varijantu 1 donjoj granici se dodaje i razmak između klika i Entera.

Ishodi. Svaka provera je PASS, FAIL ili UNVERIFIED (nije mogla da se uradi). Ukupni rezultat je PASS samo kad su svi obavezni koraci (0, A, B, E, C, i B2 ako je traženo) PASS. Inače je FAIL, UNVERIFIED ili ABORTED. Prekid vlasnika (pogrešno ime, `abort`, prazan kod) je ABORTED i nikad PASS.

- Bez PEM fajla ili kad licenca posle rotacije stigne kao 500/503: "licence key still verifiable" je UNVERIFIED. Isto važi za dashboard koji ne može da se pročita (npr. 403): provera outbox-a je UNVERIFIED.
- Posle FAIL u bilo kom koraku skripta staje i ne ide na opoziv. Posle UNVERIFIED pita: upiši `ACCEPT` da nastaviš na nepovratni korak, bilo šta drugo prekida (ABORTED).

Redosled (svaki upis traži novi kod, pa se između koraka čeka sledeći 30-sekundni kod):

0. Preflight: ime instalacije počinje sa `TEST`, status `active`, javni ključ iz fajla se poklapa, tačno jedan aktivan ključ, `outbox.stuck` je 0, sat se ne razlikuje više od 60 s. Zatim skripta traži da otkucaš tačno ime instalacije. Svaka greška prekida pre bilo kakve izmene.
A. Baseline: `key_id` aktivnog ključa (`KEY_A`), `issued_at` skupa, `key_id` i revizija licence.
B. Rotacija. Mereno: sekunde do novog aktivnog ključa u `GET /v1/keys`. Proverava se: novi skup je noviji, tačno jedan otvoren ključ, `KEY_A` je još objavljen sa datumom (zato stare licence i dalje važe), skup je potpisan starim ključem, lanac `?since=` je ispravan.
B2. (samo uz `--revoke-old-key`, posle ponovnog pinovanja) Skripta traži da upišeš `REPINNED`, pa opoziva `KEY_A`. Mereno: sekunde do skupa bez `KEY_A`, pa sekunde do licence potpisane novim ključem. Cena opoziva: dok worker ne izda novu licencu, potrošač sa licencom starog ključa dobija `unknown_key`.
C. Opoziv test instalacije. Mereno: sekunde do prvog `403 installation_revoked`. Zatim admin API mora da pokaže `revoked`.
E. Završno stanje: `outbox.stuck` je 0, koji su ključevi objavljeni.

Svaka petlja čekanja ima tvrd rok (`--poll-timeout-s`, podrazumevano 120, najviše 900) i najviše 1000 pokušaja; razmak je `--poll-interval-ms` (podrazumevano 2000, najmanje 1000). Tri uzastopna `401` na licenci prekidaju probu: sat ili ključ nisu u redu.

Izlazni kodovi: 0 PASS, 1 FAIL (neka provera nije prošla ili je istekao rok), 2 loš ulaz ili odbijen host, 3 ABORTED (vlasnik je prekinuo), 4 UNVERIFIED.

## B2: ponovno pinovanje pre opoziva starog ključa

Opoziv `KEY_A` izbacuje ga iz objavljenog skupa. Potrošač koji još drži pin na stari koren (skup samo sa `KEY_A`) mora da prođe lanac `GET /v1/keys?since=<njegov issued_at>` da bi prihvatio skup bez `KEY_A`. Da to zaista radi, u ovom repou nije potvrđeno (signing-key-rotation.md, odeljak "Opoziv"). Zato ide ovim redom:

1. Korak B je prošao (rotacija).
2. Za svakog potrošača na stagingu (POS gateway, hotel hub): ili potvrdi iz njegovog loga da je prihvatio skup posle rotacije (`KEY_B` poveren), ili ga ponovo pinuj na goli oblik `{issued_at, keys}` iz tekućeg skupa (`GET /v1/keys`, polja `payload.issued_at` i `payload.keys`), kako piše u [installation-api.md](../installation-api.md), "Pinning the root set". Goli oblik, ne potpisana omotnica: posle rotacije stariji parser omotnicu odbija.
3. Tek tada pokreni skriptu sa `--revoke-old-key` i na upit upiši `REPINNED`.
4. Posle opoziva proveri log potrošača: licenca potpisana sa `KEY_A` daje `unknown_key` dok worker ne izda novu.

Ako ne možeš da potvrdiš korak 2 za nekog potrošača, ne radi B2. Rotacija i opoziv instalacije se mere i bez njega.

## Šta se upisuje

Skripta sama pravi `drill-report-<vreme>.json` i `.md` u tekućem folderu. Vlasnik ili tim uz to beleži:

- T0 svakog koraka i sekunde koje je skripta ispisala.
- `KEY_A`, `KEY_B`, `key_id` licence pre i posle.
- Za pravi potrošač: sat kad je njegov log prvi put pokazao novi ključ, i da li je bilo `unknown_key` i koliko dugo.
- Da li je backup posle rotacije prošao.

Izveštaj nema token, TOTP ni ključeve. Ime hosta i ID-jevi ključeva i instalacije su u njemu, pa ga ne objavljuj javno.

## Prekid i povratak

- Prekid pre koraka B ili tokom preflight-a: ništa nije promenjeno. Prazan red ili reč `abort` na upit prekida sa kodom 3.
- Rotacija se ne vraća. Na stagingu to znači da je ključ koji su POS gateway i hotel hub pinovali kao koren ostao u skupu (stari ključ je `retiring`), ali novi licence potpisuje novi ključ, i staging skup više nikad nije onaj sa jednim ključem. Produkcija ima svoju bazu i svoje ključeve i ovom probom se ne menja. Ako je pin staging potrošača bio potpisana omotnica, a ne goli oblik, stariji gateway posle rotacije može da odbije skup (installation-api.md, "Pinning the root set").
- Opoziv ključa (B2) takođe nema povratka. `.pem` ostaje na disku.
- Opoziv instalacije je terminalan. Koristi se samo test instalacija; za novu napravi novu instalaciju i kod za aktivaciju.
- Ako korak stane usred (rok istekao): pročitaj izveštaj, pa `GET /admin/v1/keys` i `GET /admin/v1/dashboard`. Kad je `outbox.stuck` iznad 0, vidi [signing-key-rotation.md](signing-key-rotation.md) i [alerts.md](../alerts.md).
- Posle uspešne rotacije odmah backup (go-live-komande-vlasnika.md, odeljak 3).

## Šta ovo ne dokazuje

- Server ne beleži koji potrošač je primio koji skup, pa skripta dokazuje samo da skup i licenca stižu onome ko pita, ne da ih pravi gateway ili hub zaista preuzima.
- Skripta proverava oblik, redosled i potpisnika lanca, ali ne proverava Ed25519 potpis skupa (to radi `acceptKeySet` iz `@platform/licensing`, kog ovde nema).
- Rotacija sama ne izdaje novu licencu. Server novu reviziju izdaje na `GET /v1/license` samo po pravilu `refreshDue` (`apps/admin-api/src/installation-api/installation-api.service.ts:91-128`): (1) status pretplate se razlikuje od statusa u licenci, odmah; (2) pretplata je `trial`, `active` ili `past_due`, licenci je ostalo manje od polovine najdužeg zakupa proizvoda i plaćeni period traje duže od `valid_until`, pa je to obnova roka; (3) licenca je stara bar sat (`LICENSE_FRESHNESS_MS`) i ne zaključava, pa se ponovo potpisuje isti rok sa novim `issued_at` i tekućim ključem. Heartbeat radi samo (1). Zato licenca mlađa od sat vremena ostaje potpisana sa `KEY_A` i posle rotacije, i to je ispravno jer je `KEY_A` još u skupu. Posle opoziva `KEY_A` (B2) novu licencu izdaje worker preko outbox-a (`keys.service.ts:349-354`).
