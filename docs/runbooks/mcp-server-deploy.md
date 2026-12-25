# MCP server za Centralni Admin: postavljanje na NAS

Za koga: chat 13 (deploy). Ovo je kratko uputstvo; ništa se ne pokreće dok vlasnik ne odobri deploy.

## Šta je to

`apps/admin-mcp` je mali Node servis (zvanični MCP SDK, samo Streamable HTTP) koji Claude Code i claude.ai koriste da upravljaju Centralnim Adminom. Nema svoja poslovna pravila: ključ koji klijent pošalje (`Authorization: Bearer mk_...`) prosleđuje admin-api-ju, a admin-api proverava ko šta sme. Ključ se ne čuva, ne upisuje u log i ne prima u URL-u. Adresa: `https://mcp.ald1n.com/mcp`.

Ključevi (`mk_...`) se prave u admin-api-ju (`/admin/v1/api-keys`, samo operator sa sesijom i TOTP-om). Kroz MCP ne postoji nijedan alat za ključeve.

## Preduslov

Ovaj servis radi tek kad admin-api na NAS-u zna da proveri `mk_` ključeve (druga grana, `mcp-api-keys`). Do tada svaki alat vraća 401 od admin-api-ja. Prvo deploy admin-api-ja sa ključevima, pa tek onda MCP. Alat `extend_period` zove `POST /admin/v1/subscriptions/:id/extend`, a popust ide kroz PATCH pretplate (`discountPercent`, `discountUntil`); i to dolazi iz iste grane.

## Env promenljive

Servis čita samo ovo (tajne u fajlu na serveru, nikad u repo ni u chat):

| Promenljiva | Odakle | Obavezna | Opis |
|---|---|---|---|
| `ADMIN_API_URL` | compose (`http://admin-api:4100`) | da | Adresa admin-api-ja unutar Docker mreže. |
| `ADMIN_MCP_PORT` | compose (`4200`) | ne | Port servisa, podrazumevano 4200. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | `mcp.env` | ne | Isti bot i ista grupa kao alarmi admin-api-ja (vrednosti iz `app.env`). Bez njih servis radi bez obaveštenja i pri startu zapiše jedno upozorenje. |
| `MCP_ENV_FILE` | `prod.env` | ne | Putanja do `mcp.env`, podrazumevano `/volume1/docker/admin-prod/mcp.env`. |

Obaveštenje u Telegramu ima samo: vrstu radnje, ime alata, vreme, kanal `mcp` i prvih sedam znakova ključa. Nema imena klijenata ni parametara.

## Koraci

1. Napravi `/volume1/docker/admin-prod/mcp.env` po uzoru na `infra/production/mcp.env.example`, mod 600. Fajl mora da postoji pre sledećeg `docker compose up`, inače compose odbija da podigne bilo koji servis. Bez Telegrama dovoljan je prazan fajl.
2. Izgradi sliku iz stabla izvučenog sa `git archive <ref>`, sa istom oznakom kao `admin-panel` slika (`IMAGE_TAG` u `prod.env` važi za obe):
   `docker build -f apps/admin-mcp/Dockerfile -t admin-mcp:<sha> .`
   Slika nije građena ni pokretana nigde dok ovo nije prvi put urađeno; ako `docker build` padne na `pnpm install --filter`, javi.
3. Podigni servis: `docker compose --env-file /volume1/docker/admin-prod/prod.env -f <repo>/infra/production/docker-compose.yml up -d admin-mcp`.
4. Proveri zdravlje unutar mreže: `docker compose ... ps` treba da pokaže `admin-mcp` kao healthy (ruta `GET /health`, bez ključa). Servis nema objavljen nijedan port prema internetu i stoji samo na mreži `edge`, na adresi `172.30.98.13`.

## Tunel i DNS

U Cloudflare Zero Trust, tunel koji već vozi admin: dodaj Public hostname.

- Hostname: `mcp.ald1n.com`, putanja prazna.
- Service: `HTTP`, `admin-mcp:4200`.
- DNS: ako je zona `ald1n.com` na Cloudflare-u, zapis (CNAME na tunel) nastaje sam kad se doda Public hostname. Inače ga dodaj ručno.
- Ne stavljaj Cloudflare Access ni drugu prijavu ispred ovog hostname-a: klijent šalje samo zaglavlje sa ključem, a zaštita su ključ, opseg ključa i pravila admin-api-ja.
- Odgovori na dugom pozivu idu kao SSE tok; SDK šalje signal života na 15 sekundi, tako da tunel ne bi trebalo da prekida vezu dok čovek odgovara na potvrdu. Nije proveravano kroz pravi tunel.

Redosled: admin-mcp sme da se doda u tunel tek kad je zdrav (korak 4).

## Provera posle postavljanja

```
curl -s https://mcp.ald1n.com/health          # {"status":"ok"}
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://mcp.ald1n.com/mcp   # 401, bez ključa
```

Pravu probu radi vlasnik sa svojim ključem (dole). Ključ ne ide u čet.

## Kako vlasnik dodaje server

Ključ pravi i unosi vlasnik. Ne unosi se u chat.

Claude Code:

```
claude mcp add --transport http ald1n https://mcp.ald1n.com/mcp --header "Authorization: Bearer <ključ>"
```

claude.ai (custom connector): dodati konektor sa adresom `https://mcp.ald1n.com/mcp` i statičkim zaglavljem `Authorization` vrednosti `Bearer <ključ>`. Ako dijalog konektora ne nudi polje za zaglavlje, javi pre nego što se krene na OAuth.

## Kako radi potvrda

- Čitanje radi odmah.
- Osetljive radnje (cena, plan, status, period, popust, opoziv, servisni tokeni, ključevi za potpis, operateri, outbox discard, uplate i fakture) prvi put samo vraćaju pregled (pre i posle). Ako klijent prijavi formu za potvrdu (`elicitation`), pita se čovek kroz formu. Inače se vraća `confirm_token`: važi 5 minuta, jednokratan je i vezan za tačne parametre i ključ; izvršava ga drugi poziv sa istim parametrima.
- Svaki alat odbija polje koje ne poznaje greškom `invalid_arguments` na svim nivoima: u glavnim parametrima i u ugnježdenim objektima (stavke cenovnika, alokacije, sastojci, modifikatori, stavke narudžbenice). Ranije ih je MCP SDK, a posle toga ugnježdene šeme, tiho odbacivao, pa je pogrešno napisano `variantId` postavljalo cenu na proizvod. Test `strict-schemas.spec.ts` prolazi kroz sve alate i pada ako novi ugnježdeni objekat nije strogi. Slobodni objekti (`metadata`, `settings`, `position`, `cancellationPolicy`) namerno primaju bilo koje ključeve.
- Tokeni žive u memoriji procesa: restart servisa poništava otvorene tokene, pa se pregled traži ponovo.
- Rute koje u admin-api-ju traže `X-TOTP` traže ga i dalje: alat ima parametar `totp` (šestocifreni kod), koji čovek daje.

Potvrdu traže i pravljenje i izmena klijenta (`create_client`, `update_client`), ignorisanje reda izvoda (`ignore_bank_line`, red se posle ne može proknjižiti), postavljanje i brisanje cilja izdanja (`set_release_target`, `clear_release_target`) i promena kanala instalacije (`set_installation_channel`). Bez potvrde ostaju samo tri alata: pravljenje proizvoda (`create_product`), uvoz izvoda (`create_bank_import`) i probni alarm (`send_test_alert`). Ukupno je 74 alata: 40 za čitanje, 3 bez potvrde i 31 sa potvrdom.

Alati koji menjaju pretplatu šalju ono što admin-api traži: promena statusa nosi `expectedStatus` i razlog (`reason`), promena plana `expectedPlanId`, promena kraja perioda `expectedPeriodEnd`, a `extend_period` nosi `expectedPeriodEnd`. Te vrednosti daje model iz prethodnog čitanja pretplate; ulaze u parametre na koje je vezan `confirm_token`, pa se posle pregleda ne mogu promeniti.

Ako zahtev prema admin-api-ju istekne posle osetljive radnje, ishod je nepoznat. Servis tada šalje Telegram poruku „ishod osetljive radnje je NEPOZNAT“ (alat, kanal `mcp`, prefiks ključa, vreme; bez imena klijenata i parametara). Provera stanja u adminu je obavezna pre ponavljanja.

### Ograničenja sesija

Jedan ključ može imati najviše 10 otvorenih sesija, a servis ukupno 100. Prekoračenje ključa vraća 429 sa kodom `too_many_sessions_for_key` i `Retry-After: 60`. Neaktivne sesije ističu posle 30 minuta, a klijent ih zatvara sa `DELETE /mcp`. Ključ i sesija se proveravaju pre čitanja tela zahteva (do 2 MiB): nepoznat ili opozvan ključ dobija 401 bez obrade tela.

### Zaključavanje TOTP-a

Pogrešan TOTP kod ima različite posledice za prijavljenu sesiju i za MCP ključ (podešava se u admin-api env: `TOTP_MAX_FAILURES=5`, `TOTP_LOCK_MINUTES=15`).

- Sesija (admin UI): posle 5 pogrešnih kodova provera TOTP-a se privremeno zaključava (`totp_locked`, 429, najviše 15 minuta). Ključ nikad ne dobija to zaključavanje.
- MCP ključ: svaki pogrešan kod se broji za ceo život ključa. Broj se ne resetuje ni vremenom ni tačnim kodom. **Peti pogrešan kod trajno opoziva ključ**, vlasnik ostaje bez zaključavanja. Od tog trenutka svaki poziv tim ključem, i sa tačnim kodom, vraća 401 `api_key_invalid`. Zamena je novi ključ: vlasnik ga pravi u admin panelu, iz sesije sa TOTP-om, i upisuje ga u konektor.
- Pogrešan ili nedostajući kod: alat vraća `totp_required` i upozorava na peti promašaj. Model je upućen da ne pogađa i ne ponavlja kodove: posle jednog pogrešnog traži novi kod od vlasnika najviše jednom.
- Opozvan ključ: alat vraća `api_key_invalid`, poruka se razlikuje od greške „kod pogrešan“ i kaže da se ne ponavlja i da vlasnik pravi novi ključ.
- Ako ipak stigne `totp_locked`: alat vraća `retryAfterSeconds`, model ne ponavlja poziv i ne traži novi kod dok traje.
- Ništa od ovoga ne menja podatke; radnja koja je naišla na grešku nije izvršena.

Granica koju treba reći vlasniku: server ne može da zna da li je „da“ rekao čovek ili model. Štite opseg ključa, Claude-ov upit za dozvolu (`destructiveHint`), TOTP na najopasnijim rutama i obaveštenje u Telegramu.

## Šta MCP namerno ne radi

- Ne pravi operatere (lozinka bi prošla kroz model) i ne izdaje servisne tokene (dugotrajna tajna bi završila u transkriptu). Oba se rade u admin UI-ju. Lista i opoziv servisnih tokena rade.
- Ne radi sa ključevima (`/admin/v1/api-keys`) ni sa prijavom: ključ ne pravi ključeve.
- Ne vraća tajne. Pre odgovora se iz svake poruke brišu polja i vrednosti koje liče na tajnu: `secret`, `otpauth://` adresa, `password`, privatni ključ (PEM), `token`, `apiKey`, `mk_`, `pk_` i `sk_` ključevi. Brišu se i ako ih admin-api jednom vrati. Jednokratni kodovi koji idu kupcu (aktivacioni kod instalacije, kod pozivnice vlasnika) ostaju.
- Ne odlučuje o pravima: to radi admin-api po opsegu ključa.

## POS restorani (neobavezno)

Isti server može da vodi i restoranske POS-ove (meni, zalihe, prostor, raspored, popust, moduli, zaposleni). Bez podešavanja ništa od toga ne postoji: alati se ne registruju i pri startu piše „POS tools are off“.

- Spisak restorana je JSON fajl na NAS-u, `/volume1/docker/admin-prod/pos/pos-upstreams.json`, mod 600, vlasnik `1000:1000`. Compose montira direktorijum `pos` kao `/run/pos` samo za čitanje.
- Folder `pos` mora da postoji PRE deploy-a: `mkdir -p /volume1/docker/admin-prod/pos && chown 1000:1000 /volume1/docker/admin-prod/pos && chmod 700 /volume1/docker/admin-prod/pos`, pa fajl sa `chmod 600`. Bez toga ga Docker pravi kao `root` i servis možda ne može da čita fajl.
- POS izmene sme samo operator sa ulogom `owner` (njegov ključ treba opsege `read` i `sensitive`); čitanje ide po opsegu `read`.
- `http` adresa restorana dozvoljena je samo za `localhost` i privatne IP adrese; ime domena traži `https`.
- U `mcp.env` se doda `MCP_POS_UPSTREAMS_FILE=/run/pos/pos-upstreams.json`, pa `docker compose ... up -d admin-mcp`.
- Neispravan fajl zaustavlja start sa porukom koja kaže koji unos i koje polje (nikad vrednost). To je namerno: bolje da se vidi nego da restoran tiho nestane.
- Provera: u logu `POS restaurants configured: N`, a `list_pos_restaurants` vraća nazive.

Ceo postupak, zabrane i ograničenja: `docs/runbooks/mcp-pos-restorani.md`.

## Hoteli (neobavezno)

Isto za hotelske sisteme (sobe, cene, rezervacije, gosti, sadržaj sajta). Bez podešavanja hotelskih alata nema i pri startu piše „Hotel tools are off“.

- Spisak hotela je JSON fajl `/volume1/docker/admin-prod/hotel/hotel-upstreams.json`, mod 600, vlasnik `1000:1000`; folder `hotel` mora da postoji PRE deploy-a (mod 700). Compose ga montira kao `/run/hotel` samo za čitanje.
- U `mcp.env`: `MCP_HOTEL_UPSTREAMS_FILE=/run/hotel/hotel-upstreams.json`, pa `docker compose ... up -d admin-mcp`.
- Izmene sme samo `owner`; sve traže potvrdu. Provera: `Hotels configured: N` u logu i `list_hotels`.

Ceo postupak, zabrane i ograničenja: `docs/runbooks/mcp-hotel.md`.

## Za chat 13: adresa koju vidi admin-api

admin-api vidi sve MCP zahteve sa `172.30.98.13` (adresa servisa `admin-mcp` na mreži `edge`). Ta adresa nije u `TRUST_PROXY`, pa audit (polje `ip`) i ograničenje broja zahteva po adresi grupišu sve MCP pozive pod njom. Ograničenje po ključu ostaje po ključu.

Provera:
- U audit zapisu radnje izvršene preko MCP-a polje `ip` treba da bude `172.30.98.13`.
- `docker compose ... exec admin-api printenv TRUST_PROXY` treba da pokaže samo `172.30.98.10,172.30.98.11`.
- Ako ograničenje po adresi počne da vraća 429 pri normalnoj upotrebi, uzrok je ta zajednička adresa.

Šta uraditi:
- Podrazumevano ništa: ostaviti kako jeste i osloniti se na ograničenje po ključu.
- Dodavanje `172.30.98.13` u `TRUST_PROXY` ima smisla samo ako admin-api treba da veruje `X-Forwarded-For` od admin-mcp i ako admin-mcp zaista prosleđuje izvornu adresu klijenta. To danas ne radi (šalje samo `Authorization`, `Accept`, `Content-Type` i `X-TOTP`), pa bi dodavanje bez te izmene ništa ne popravilo.

## Vraćanje

`docker compose ... stop admin-mcp` gasi servis; ostali servisi ne zavise od njega. Uklanjanje hostname-a iz tunela zatvara javni ulaz.
