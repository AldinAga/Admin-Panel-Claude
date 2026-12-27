# MCP i hotelski sistem: kako se povezuje hotel

MCP server Centralnog admina može da vodi i hotelski sistem pojedinačnog hotela: tipove soba i sobe, cene i raspoloživost, rezervacije (nova i otkazivanje), goste i sadržaj sajta. Svaki hotel ima svoj automation ključ. Server ga drži na NAS-u, a ne u repou.

Pozivalac mora da ima svoj admin ključ (`mk_...` iz Centralnog admina). Za čitanje treba opseg `read`. **Hotelske izmene sme samo operator sa ulogom `owner`**, a njegov ključ mora imati opsege `read` i `sensitive`. Operator sa drugom ulogom dobija `forbidden` i ništa se ne šalje hotelu. Provera je ista kao kod POS-a (`docs/runbooks/mcp-pos-restorani.md`, uvod) i ponavlja se posle „da“ u klijentu.

Svaka izmena traži potvrdu (`confirm_token` ili pitanje u klijentu). Hotelski ključ pozivalac nikad ne vidi.

## 1. Vlasnik hotela pravi hotelski ključ

Prema ugovoru hotela (PR #87, `docs/contracts/mcp-keys.md`):

- Ključ pravi samo prijavljeni vlasnik hotela (uloga `owner`, sesija, ne drugi ključ). Prijava je `POST /auth/login` (e-pošta, lozinka, TOTP), pa `POST /mcp-keys` sa telom `{ "name": "Centralni admin", "scope": "write", "expiresInDays": 90 }`.
- `scope` je `read` ili `write`. Za upravljanje treba `write`; ključ za čitanje hotel odbija na izmenama (`api_key_read_only`).
- Rok je 90 dana ako se ne navede, najviše 365. Pre isteka pravi se novi ključ (korak 4).
- Odgovor sadrži `key` (`mk_` i 43 znaka) samo jednom. Odmah ga upisati u fajl iz koraka 2, ne u poruku, mejl ni chat.
- Lista: `GET /mcp-keys`. Opoziv: `DELETE /mcp-keys/:id`.
- Ključ za pisanje prestaje da važi kad vlasniku nekom radnjom padne pristup (reset TOTP-a, deaktivacija, promena uloge). Stari ključevi za pisanje su opozvani migracijom 0038, pa vlasnik pravi novi.

Ekran za ključeve u hotelskim aplikacijama ne postoji (stoji i u ugovoru), pa se pozivaju rute. Ako ekran nastane kasnije, koristi se on.

## 2. Gde se ključ upisuje

Na NAS-u, fajl `/volume1/docker/admin-prod/hotel/hotel-upstreams.json`. **Folder `hotel` mora da postoji PRE deploy-a** (compose ga montira samo za čitanje):

```
mkdir -p /volume1/docker/admin-prod/hotel
chown 1000:1000 /volume1/docker/admin-prod/hotel
chmod 700 /volume1/docker/admin-prod/hotel
# posle upisa fajla:
chown 1000:1000 /volume1/docker/admin-prod/hotel/hotel-upstreams.json
chmod 600 /volume1/docker/admin-prod/hotel/hotel-upstreams.json
```

Sadržaj (primer sa lažnim vrednostima):

```json
[
  { "name": "Hotel Park", "url": "https://hotel-api.park.example", "key": "mk_PRIMERNeVaziZaIstinuNeUpisujOvde0123456789" },
  { "name": "Hotel staging", "url": "http://192.168.1.60:3100", "key": "mk_PRIMERDrugiLazniKljucNeVazi0123456789ab" }
]
```

Pravila pri startu su ista kao za POS: adresa je `https://host[:port]` bez putanje i korisnika, `http` samo za `localhost` i privatne IP adrese, naziv je jedinstven (1 do 100 znakova), ključ počinje sa `mk_`, nema dodatnih polja. Greška zaustavlja start i navodi unos i polje, nikad vrednost.

U `/volume1/docker/admin-prod/mcp.env` dodati `MCP_HOTEL_UPSTREAMS_FILE=/run/hotel/hotel-upstreams.json`, pa `docker compose ... up -d admin-mcp`. Fajl se čita pri startu; posle svake izmene ponovo pokrenuti `admin-mcp`. U logu piše `Hotels configured: N`. Bez promenljive hotelskih alata nema („Hotel tools are off“).

U ovom repou i u chatu stoje samo lažni primeri.

## 3. Drugi hotel

Dodati još jedan objekt u niz, sačuvati, restart, pa proveriti `list_hotels`. Alati biraju hotel po parametru `hotel`: pun naziv bez obzira na velika i mala slova, ili deo naziva koji odgovara tačno jednom hotelu. Nepoznat ili dvosmislen naziv vraća grešku sa spiskom naziva (bez adresa i ključeva) i ništa ne šalje.

## 4. Opoziv i zamena

- Opoziv u hotelu: vlasnik zove `DELETE /mcp-keys/:id`. Hotel tada vraća 401 i server javlja `hotel_key_rejected`.
- Zamena pre isteka: napraviti novi ključ, upisati ga u fajl, restart, pa opozvati stari.
- Hotel koji više ne treba: ukloniti unos i restart. Ako ostane prazan niz, start staje; tada ukloniti i `MCP_HOTEL_UPSTREAMS_FILE` iz `mcp.env`.

## 5. Šta server NE sme preko hotelskog ključa

Hotel te rute sam odbija ključu, a server za njih nema ni alat:
- prijava, podešavanje hotela, licenca, korisnici, ključevi (`/mcp-keys`)
- račun gosta, naplata, povraćaji, dokumenti i fiskalizacija
- prijava i odjava gosta (check-in, check-out), promena datuma, dodela i premeštanje sobe, zatvaranje poslovnog dana
- objavljivanje i vraćanje sajta, brisanje stranice, galerija, podešavanja sajta
- blokade soba, iCal, hub, POS uređaji, linkovi za čistačice i gosta
- polja koja hotel zatvara ključu: `companyId` i `guarantee` na novoj rezervaciji, `board` pri izmeni cenovnika, `email` gosta (server ih ne prihvata ni kao parametar)

Spisak od 14 otvorenih ruta i tabela odbijenih ruta su u snimku ugovora (`apps/admin-mcp/src/hotel-contract.snapshot.json`).

## 6. Ograničenja

- Hotel nema čitanje jednog tipa sobe ni sobe po identifikatoru, pa pregled njihove izmene (pre potvrde) pokazuje samo šta se šalje. Stanje „pre“ vidi se kod otkazivanja rezervacije (broj, status, verzija, iznos), kod `set_hotel_rate_days` (sačuvane cene i zatvorene noći u traženom opsegu, najviše 62 reda) i kod `replace_hotel_site_blocks` (trenutni blokovi te stranice i verzija sajta). Ako se „pre“ ne može pročitati, pregled to kaže (`unavailable`) i ništa se ne menja.
- Pregled rezervacije i otkazivanja ima polje `notice`: hotel šalje gostu e-poštu (potvrda rezervacije, odnosno obaveštenje o otkazivanju) i pregled navodi adresu. Kod rezervacije je to `holder.email` iz zahteva, kod otkazivanja e-pošta nosioca rezervacije iz čitanja. Ako adresa ne može da se pročita, piše „adresa gosta nije poznata pre izvršenja“; bez adrese hotel ne šalje ništa.
- Iznosi su celi brojevi u najmanjoj jedinici (`priceMinor`): 8000 RSD je `800000`.
- Verzije (`version`) uzimaju se iz čitanja (`get_hotel_reservation`, `get_hotel_site`); zastarela verzija daje grešku hotela.
- Sadržaj blokova sajta proverava samo hotel; server proverava vrstu bloka i polje `hidden`.
- Prozor `confirm_token` je 5 minuta. Pre svake hotelske radnje server pita admin-api za opseg i ulogu (čitanje 1 zahtev, izmena 2, i još 2 posle „da“ u klijentu); ako admin-api ne odgovori, radnja se ne izvršava.
- Log MCP servera ima prefiks admin ključa, naziv hotela i rutu u obliku šablona (`PUT /units/:id/cleanliness`): bez identifikatora, upita, adrese i hotelskog ključa. Isto važi za Telegram i audit.
- Ugovor tela je snimak hotelskog koda iz grane `phase-mcp-allow` (PR #87, commit `eff77c1e`). Test koji čita hotelski klon (`HOTEL_SOURCE_DIR`, podrazumevano `D:/ClaudeData/hotel-readonly`) pada kad se ugovor ili polja razilaze sa snimkom.
- PR #87 u trenutku pisanja nije spojen: dok se ne spoji i ne izda novi ključ, hotel te rute ključu odbija.
- Nepotvrđeno: ponašanje prema pravom hotelu; nijedan stvarni ključ nije korišćen, testovi koriste lažne servere.

## 7. Prva instanca

Povezati hotel iz staginga: napraviti ključ, upisati ga kao drugi unos iz primera, pa probati `list_hotels`, `list_hotel_units` i jednu izmenu (npr. `set_hotel_unit_cleanliness`), uz potvrdu.

## 7. Podaci koje model dobija pri čitanju

Alati za čitanje vraćaju odgovor hotela modelu u celini. Vlasnik treba da zna šta to znači pre nego što ih uključi:

- Račun gosta (`get_hotel_folio`, `list_hotel_folio_documents`, `get_hotel_folio_document`): stavke, uplate, povraćaji i saldo.
- Podaci firmi (`list_hotel_companies`, `get_hotel_company`): nazivi, poreski brojevi i adrese. Spisak firmi hotel ne ograničava, pa server vraća prvih 100 i navodi ukupan broj.
- Kontakt gostiju: ime, telefon i e-pošta (`list_hotel_booking_requests`, `list_hotel_reservation_messages`, a i rezervacije i pretraga gostiju).

Čitanje je dozvoljeno samo metodom GET: ista putanja ne otvara POST, PUT, PATCH ni DELETE.
