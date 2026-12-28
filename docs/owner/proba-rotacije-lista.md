# Proba rotacije i opoziva na stagingu: kratka lista

Jedna strana za vlasnika. Cela uputstva su u [runbooks/rotation-revoke-drill.md](../runbooks/rotation-revoke-drill.md); skripta je `scripts/staging-rotation-drill.mjs`. Ništa se ne pokreće na produkciji, a skripta odbija svaki host koji nije staging.

## Šta ti treba

- Test instalacija na stagingu čije ime počinje sa `TEST` i koja je `active`. Opoziv je trajan, pa za probu ne koristi pravog restorana.
- Prvi lokal (POS gateway ili hotel hub na stagingu) koji posmatraš, da vidiš `unknown_key` i `installation_revoked`. Bez njega se mere samo server i skripta.
- Tri sveža TOTP koda, jedan po upisu: rotacija, opoziv starog ključa (ako ga uključiš), opoziv instalacije. Svaki je različit od koda za prijavu i važi 30 sekundi. Kodove unosiš samo ti.
- Token operatera iz admin weba, upisan u PowerShell kroz `Read-Host` (ne u fajl i ne u čet).
- Backup odmah posle rotacije (novi privatni ključ je do tada samo na NAS-u).

## Pre pokretanja (pet pitanja za chat 13)

1. UUID test instalacije i odakle njen privatni ključ (PEM), ili probaj bez njega (provera licence ostaje UNVERIFIED).
2. Rade li API i worker na stagingu i dele li isti `SIGNING_KEYS_DIR`?
3. Postoji li backup pre probe?
4. Da li je u toku deploy, seed ili restore na stagingu?
5. Da li lokal koji posmatraš ima pin na stari koren? Ako ne možeš to da potvrdiš, ne uključuj `--revoke-old-key`.

## Tok

1. Suvi prolaz, ništa ne šalje: `node scripts/staging-rotation-drill.mjs --installation <UUID> --revoke-old-key`. Očekuješ sedam koraka i red `DRY RUN`.
2. Pravi prolaz: ista komanda uz `--totp-prompt --execute`. Skripta traži da otkucaš tačno ime instalacije, pa po jedan kod za svaki upis.
3. Ako si uključio `--revoke-old-key`, skripta staje posle rotacije i traži `REPINNED`. Upiši ga tek kad je lokal ponovo pinovan.
4. Posle uspešnog završetka odmah backup i `restore-test-keys.sh`.

## Šta čitaš na kraju

PASS za sve obavezne korake i izveštaj `drill-report-<vreme>.md`: sekunde do novog ključa, do skupa bez starog ključa, do nove licence i do prvog `403 installation_revoked`. Izlazni kod 0 je PASS; 1 FAIL, 3 prekinuo si ti, 4 nešto nije moglo da se proveri.

## Šta ovo ne dokazuje

Server ne beleži koji lokal je primio koji skup, pa o gateway-u i hubu zaključuješ samo iz njihovog loga. Rotacija i opoziv ključa se ne vraćaju.
