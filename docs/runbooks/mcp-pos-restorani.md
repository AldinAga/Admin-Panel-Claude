# MCP i restoranski POS: kako se povezuje restoran

MCP server Centralnog admina može da vodi i POS pojedinačnog restorana: meni, zalihe, prostor, raspored, popust, module i zaposlene. Svaki restoran ima svoj POS ključ. Server ga drži na NAS-u, a ne u repou.

Pozivalac mora da ima svoj admin ključ (`mk_...` iz Centralnog admina). Za čitanje treba opseg `read`. **POS izmene sme samo operator sa ulogom `owner`**, i njegov ključ mora imati opsege `read` i `sensitive`. Operator sa drugom ulogom (sales, support, finance, readonly) dobija `forbidden` i ništa se ne šalje POS-u. Čitanje POS-a ostaje po opsegu `read`.

Server to proverava pitanjem samom admin-api-ju, ništa ne upisuje: za izmenu `GET /admin/v1/operators?limit=1` (200 samo za ulogu koja ima `operator.manage`, a to je samo owner) i `PATCH /admin/v1/clients/<nil UUID>` sa praznim telom (422 samo uz opseg `sensitive`); za čitanje `GET /admin/v1/dashboard`. Prolazi se samo na tačno očekivan odgovor, sve drugo je odbijanje. Provera se ponavlja posle „da“ u klijentu, jer se ključ ili uloga mogu promeniti dok je forma otvorena.

Svaka izmena traži potvrdu (`confirm_token` ili pitanje u klijentu), isto kao ostale osetljive radnje. POS ključ pozivalac nikad ne vidi.

## 1. Vlasnik restorana pravi POS ključ

Prema dizajnu POS-a (PR #539, `docs/superpowers/specs/mcp-api-keys-design.md`):

- Ključ pravi samo prijavljeni vlasnik restorana (sistemska uloga `owner`, sesija, ne drugi ključ): `POST /api/v1/mcp-keys` sa telom `{ "name": "Centralni admin", "scope": "write", "expiresInDays": 90 }`.
- `scope` je `read` ili `write`. Za upravljanje treba `write`; za samo čitanje `read` (izmene će POS odbiti sa 403).
- Rok je 90 dana ako se ne navede, najviše 365. Pre isteka pravi se novi ključ (korak 4).
- Odgovor sadrži `key` (`mk_` i 43 znaka) samo jednom. Odmah ga upisati u fajl iz koraka 2, ne u poruku, mejl ni chat.
- Lista: `GET /api/v1/mcp-keys`. Opoziv: `DELETE /api/v1/mcp-keys/:id`.

Nisam našao ekran za ključeve u POS aplikaciji; u kodu postoje samo te rute. Ako ekran postoji u drugoj grani, vlasnik koristi njega.

## 2. Gde se ključ upisuje

Na NAS-u, fajl `/volume1/docker/admin-prod/pos/pos-upstreams.json`. **Folder `pos` mora da postoji PRE deploy-a** (compose ga montira samo za čitanje):

```
mkdir -p /volume1/docker/admin-prod/pos
chown 1000:1000 /volume1/docker/admin-prod/pos
chmod 700 /volume1/docker/admin-prod/pos
# posle upisa fajla:
chown 1000:1000 /volume1/docker/admin-prod/pos/pos-upstreams.json
chmod 600 /volume1/docker/admin-prod/pos/pos-upstreams.json
```

Ako folder ne postoji, Docker ga pravi kao `root` sa modom koji servis (korisnik 1000) možda ne može da čita.

Sadržaj (primer sa lažnim vrednostima):

```json
[
  { "name": "Bella Vista", "url": "https://pos.bella-vista.example", "key": "mk_PRIMERNeVaziZaIstinuNeUpisujOvde0123456789" },
  { "name": "POS staging", "url": "http://192.168.1.50:3000", "key": "mk_PRIMERDrugiLazniKljucNeVazi0123456789ab" }
]
```

Pravila koja server proverava pri startu (greška zaustavlja start i navodi unos i polje, nikad vrednost):
- Adresa je samo `https://host[:port]`, bez putanje, korisnika i lozinke. `http` samo za `localhost` i privatne IP adrese (127/8, 10/8, 172.16/12, 192.168/16, 169.254/16, `::1`, `fe80::/10`). Svako ime domena, pa i `staging` ili `.lan`, traži `https`.
- Naziv je jedinstven (bez obzira na velika i mala slova), 1 do 100 znakova.
- Ključ počinje sa `mk_`.
- Nema dodatnih polja.
- Ako fajl čita i grupa ili drugi (mod širi od 600), server samo upozori u logu; ne staje.

U `/volume1/docker/admin-prod/mcp.env` dodati `MCP_POS_UPSTREAMS_FILE=/run/pos/pos-upstreams.json`, pa `docker compose ... up -d admin-mcp`. Compose montira direktorijum `pos` samo za čitanje. Fajl se čita pri startu; posle svake izmene ponovo pokrenuti `admin-mcp`.

U ovom repou i u chatu stoje samo lažni primeri. Stvarni ključ ide direktno iz POS odgovora u fajl.

## 3. Drugi restoran

Dodati još jedan objekt u niz (drugi naziv, njegova adresa, njegov ključ), sačuvati, `docker compose ... restart admin-mcp`, pa proveriti `list_pos_restaurants`. Alati biraju restoran po parametru `restaurant`: pun naziv bez obzira na velika slova, ili deo naziva koji odgovara tačno jednom restoranu. Nepoznat ili dvosmislen naziv vraća grešku sa spiskom naziva (bez adresa i ključeva) i ništa ne šalje.

## 4. Opoziv i zamena

- Opoziv u POS-u: vlasnik restorana poziva `DELETE /api/v1/mcp-keys/:id`. Od tog trenutka POS vraća 401 i server javlja `pos_key_rejected`.
- Zamena pre isteka: napraviti novi ključ, upisati ga u fajl, restart, pa opozvati stari.
- Restoran koji više ne treba: ukloniti unos iz fajla i restart. Ako ostane samo praznan niz, start se zaustavlja; tada ukloniti i `MCP_POS_UPSTREAMS_FILE` iz `mcp.env`.

## 5. Šta server NE sme preko POS ključa

Ovo POS sam odbija (403), a server za to nema ni alat:
- podešavanja restorana i pravnog lica, poreski profili (`POST /catalog/tax-profiles`)
- fiskalizacija, plaćanja i povraćaji (jedini izuzetak je popust na porudžbinu)
- uređaji, uloge, PIN, pravljenje novih zaposlenih
- dostava, notifikacije, sync, QR token stola
- ključevi (`/mcp-keys`): ključ ne pravi ključeve
- ponovno aktiviranje zaposlenog, promena njegove e-pošte, deaktivacija ili brisanje vlasnika
- gašenje modula `identity`, `tenancy`, `modules`, `subscription`, `fiscalization`, `audit`

Server to dodatno proverava pre slanja (moduli, `isActive: true`, e-pošta), da bi pozivalac dobio jasnu grešku.

## 6. Ograničenja

- Slike jela se ne šalju preko MCP-a (POS prima multipart); alati postavljaju `imageUrl` ako ga POS polje ima.
- Popust: POS traži `tenantId` u telu pa ga sam prepisuje iz ključa; server šalje fiksni UUID. Popust se primenjuje na porudžbinu koju POS već poznaje.
- Prozor `confirm_token` je 5 minuta, kao kod ostalih alata.
- Pre svake POS radnje server pita admin-api za opseg i ulogu (čitanje: 1 dodatni zahtev, izmena: 2, i još 2 posle „da“ u klijentu); ako admin-api ne odgovori, radnja se ne izvršava.
- Log MCP servera za POS poziv ima ključ pozivaoca (prefiks), naziv restorana i rutu u obliku šablona (`PUT /catalog/products/:id`): bez identifikatora, upita, adrese i POS ključa.
- Naziv restorana pojavljuje se u Telegram obaveštenju i u audit zapisu MCP-a (ne adresa, ne ključ). Ostala obaveštenja ne sadrže nazive klijenata, pa ovo je svesno odstupanje.
- Ugovor tela je snimak POS koda iz grane `feat/mcp-api-keys` (commit `2e0772b4`): `apps/admin-mcp/src/pos-contract.snapshot.json`. Kad se POS promeni, test sa POS klonom pada dok neko ne pregleda razliku i ne osveži snimak (`UPDATE_POS_SNAPSHOT=1`).
- Ruta za PR #539 je u trenutku pisanja otvorena. Dok se ne spoji, POS bez nje odbija ključ.
- Nepotvrđeno: ponašanje protiv pravog POS staginga (nijedan stvarni ključ nije korišćen); testovi koriste lažne servere.

## 7. Prva instanca

Prvo povezati POS staging: napraviti ključ u stagingu, upisati ga kao drugi unos iz primera (naziv „POS staging“), pa probati `list_pos_restaurants`, `list_pos_categories` i jednu izmenu (npr. `create_pos_category`), uz potvrdu.
