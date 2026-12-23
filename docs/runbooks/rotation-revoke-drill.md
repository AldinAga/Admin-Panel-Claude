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

Varijanta 1, vlasnik radi u admin webu (preporučeno za rotaciju, ima dugme "Rotiraj ključ"). Skripta staje i čeka Enter. T0 je tada trenutak Entera, pa je izmerena sekunda gornja granica:

```powershell
node scripts/staging-rotation-drill.mjs --installation <UUID> --revoke-old-key --execute
```

Varijanta 2, skripta sama zove rutu, a vlasnik ukucava kod kad ga pita. T0 je tačan početak poziva:

```powershell
node scripts/staging-rotation-drill.mjs --installation <UUID> --revoke-old-key --totp-prompt --execute
```

Redosled (svaki upis traži novi kod, pa se između koraka čeka sledeći 30-sekundni kod):

0. Preflight: ime instalacije počinje sa `TEST`, status `active`, javni ključ iz fajla se poklapa, tačno jedan aktivan ključ, `outbox.stuck` je 0, sat se ne razlikuje više od 60 s. Zatim skripta traži da otkucaš tačno ime instalacije. Svaka greška prekida pre bilo kakve izmene.
A. Baseline: `key_id` aktivnog ključa (`KEY_A`), `issued_at` skupa, `key_id` i revizija licence.
B. Rotacija. Mereno: sekunde do novog aktivnog ključa u `GET /v1/keys`. Proverava se: novi skup je noviji, tačno jedan otvoren ključ, `KEY_A` je još objavljen sa datumom (zato stare licence i dalje važe), skup je potpisan starim ključem, lanac `?since=` je ispravan.
B2. (samo uz `--revoke-old-key`) Opoziv `KEY_A`. Mereno: sekunde do skupa bez `KEY_A`, pa sekunde do licence potpisane novim ključem. Cena opoziva: dok worker ne izda novu licencu, potrošač sa licencom starog ključa dobija `unknown_key`.
C. Opoziv test instalacije. Mereno: sekunde do prvog `403 installation_revoked`. Zatim admin API mora da pokaže `revoked`.
E. Završno stanje: `outbox.stuck` je 0, koji su ključevi objavljeni.

Svaka petlja čekanja ima tvrd rok (`--poll-timeout-s`, podrazumevano 120, najviše 900) i najviše 1000 pokušaja; razmak je `--poll-interval-ms` (podrazumevano 2000, najmanje 1000). Tri uzastopna `401` na licenci prekidaju probu: sat ili ključ nisu u redu.

Izlazni kodovi: 0 sve prošlo, 1 neka provera nije prošla ili je istekao rok, 2 loš ulaz ili odbijen host, 3 vlasnik je prekinuo.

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
- Licenca se tokom B ne menja sama: rotacija ne izdaje novu licencu. Nova licenca stiže ili u B2 preko worker-a, ili najkasnije posle sat vremena na `GET /v1/license` (ponovno potpisivanje).
