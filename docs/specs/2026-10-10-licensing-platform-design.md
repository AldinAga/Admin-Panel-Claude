# Admin Panel (platforma za licenciranje), izdvajanje iz POS-a i okvir hotelskog sistema

**Datum:** 2026-10-10
**Status:** Dizajn odobren u razgovoru („prihvatam sve predloge"), pisani spec čeka pregled
**Zamenjuje:** necommitovan Cowork nacrt `2026-10-10-hotel-system-design.md` (korisnik je tražio početak od nule; taj nacrt se ne koristi kao izvor)
**Povezano:** `docs/architecture/entitlement-architecture.md`, ADR-0009 (outbox/inbox), ADR-0016 (migracije), ADR-0018 (granica modula i entitlementa), ADR-0019 (identitet uređaja), ADR-0021 (ažuriranja na terenu), ADR-0022 (secrets)

---

## 1. Cilj

Jedan **Admin Panel** iz kog vlasnik softvera prodaje, licencira, naplaćuje, nadzire i ažurira **sve svoje proizvode**: danas Ugostiteljski POS i hotelski sistem, a sutra proizvode koji još ne postoje. Admin Panel je zaseban proizvod, van POS-a i van hotela.

**Uspeh znači:**

1. Novi klijent se iz Admin Panela kreira, dobija pretplatu, aktivira instalaciju i fakturiše, bez ručnog rada van panela.
2. POS radi kao do sada, ali licencu dobija iz Admin Panela (dokaz da granica radi, pre nego što hotel postoji).
3. Hotelska instalacija radi bez interneta na osnovu važeće potpisane licence i po isteku prelazi u siguran režim.
4. Budući proizvod se priključuje bez izmene koda Admin Panela.

## 2. Odluke

| Tema               | Odluka                                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| Hotelski softver   | Komercijalni proizvod, pretplata, mnogo hotela                                                                           |
| Admin Panel        | Zaseban proizvod i zaseban repo; POS i hotel su ravnopravni klijenti                                                     |
| Hotel              | Zaseban repo (`D:\Claude\Hotelski system`)                                                                               |
| Instalacija hotela | Lokalno ili na VPS-u; jedan hotel po instalaciji, uz model podataka spreman za više hotela istog vlasnika                |
| Hotel V1           | Recepcija i folio sa srpskim obavezama, housekeeping i održavanje, veza sa POS-om, online prodaja (OTA + booking engine) |
| OTA                | Preko channel managera iza našeg adaptera; sopstvene direktne veze kasnije, kao zamena adaptera                          |
| Istek pretplate    | Hotel: siguran režim; POS: hard lock (kao danas)                                                                         |
| Admin Panel obim   | Licenciranje, naplata klijentima, nadzor instalacija, daljinska ažuriranja, operateri sa ulogama i audit                 |
| POS u produkciji   | Ne. Šema i format licence smeju da se promene; nema migracije podataka ni podrške za stare gatewaye                      |
| Budući proizvodi   | Admin Panel ne sme sadržati znanje ni o jednom konkretnom proizvodu                                                      |
| Pristup            | A: prvo Admin Panel, POS kao prvi klijent, zatim hotel                                                                   |
| Test okruženje     | Synology (i5-8500, 16 GB RAM, HDD) kao staging Admin Panela, registar paketa i referentna hotelska instalacija           |

**Pretpostavke (nisu izrečene, prihvaćene uz ostale predloge):** isti stack u svim repoima (TypeScript, NestJS, PostgreSQL 16 + Drizzle, Next.js, pnpm + Turbo, Redis + BullMQ); Admin Panel radi na VPS-u vlasnika softvera; isporuka kao Docker Compose; zakonske obaveze samo za Srbiju.

**Izvan obima:** Kubernetes; tržišta van Srbije; online plaćanje karticom za pretplate (V1 knjiži uplate ručno ili iz izvoda); više hotela u jednoj instalaciji (model je spreman, funkcija nije).

## 3. Repoi i runtime-ovi

```text
                 ┌──────────── VPS vlasnika (staging: Synology) ─────────┐
                 │  admin-panel:  admin-api · admin-worker · admin-web    │
                 │                Postgres · Redis                        │
                 │  hotel:        hotel-hub (hosted, multi-tenant)        │
                 │  POS:          cloud-api (hosted, multi-tenant)        │
                 └──────▲───────────────────▲──────────────▲──────────────┘
                        │ licenca, heartbeat, ažuriranja   │ WebSocket
                        │ (sve veze otvara instalacija)    │ ARI / rezervacije
                 ┌──────┴────────┐                ┌────────┴──────────────┐
                 │ POS           │◀──── LAN ─────▶│ Hotel instalacija      │
                 │ site-gateway  │                │ hotel-api · web ·      │
                 └───────────────┘                │ worker · Postgres      │
                                                  └────────────────────────┘
```

| Repo           | Lokacija (predlog)          | Sadržaj                                                                                                                        |
| -------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `admin-panel`  | `D:\Claude\Admin Panel`     | `apps/admin-api`, `apps/admin-worker`, `apps/admin-web`; sopstvena baza                                                        |
| `platform-kit` | `D:\Claude\Platform Kit`    | `@platform/licensing` (SDK + specifikacija formata + test vektori), `@platform/money`, `@platform/time`, `@platform/fiscal-rs` |
| POS            | postojeći repo              | gubi centralni deo, postaje klijent                                                                                            |
| hotel          | `D:\Claude\Hotelski system` | `hotel-api`, `hotel-web`, `hotel-worker`, `hotel-device-agent`, `hotel-hub`                                                    |

- Paketi iz `platform-kit` objavljuju se na privatni npm registar (Verdaccio; najpre na Synology-ju, kasnije na VPS-u), uz semver. Repo koji ih koristi vezuje tačnu verziju.
- `platform-kit` je zaseban repo da Admin Panel ne bi nosio fiskalizaciju koja mu ne pripada i da POS i hotel ne bi zavisili jedan od drugog.
- **Pravilo veza:** instalacija uvek sama otvara vezu prema centrali; centrala nikad ne zove instalaciju. Bez veze, instalacija radi na osnovu poslednje važeće potpisane licence.
- Admin Panel nikad ne čita bazu POS-a ni hotela; jedini kanal je ugovor iz §4.

## 4. Ugovor licenciranja (javni, nezavisan od jezika)

Ugovor je proizvod za sebe: OpenAPI opis API-ja, specifikacija formata licence i **test vektori** (potpisane licence sa očekivanim ishodom verifikacije) žive u `@platform/licensing`. TypeScript SDK je referentna implementacija; proizvod na drugom jeziku piše tanak verifikator i dokazuje ga istim vektorima.

### 4.1 Proizvod je podatak, manifest dolazi iz proizvoda

- **Proizvod** (`product`) se dodaje kroz `admin-web`, bez deploya Admin Panela: ključ (`pos`, `hotel`, …; nepromenljiv), naziv, status, podrazumevani `expiry_mode`, dozvoljene vrste isporuke (`on_prem`, `hosted`), trajanje zakupa licence.
- **Manifest** proizvod objavljuje iz svog CI-ja pri svakom izdanju, tokenom ograničenim na taj proizvod (`product_publisher`). Manifest je verzionisan i sadrži:
  - module: `key`, naziv, opis, `depends_on[]`, `core` (uvek uključen dok pretplata važi), `remote_toggle` (sme li se isključiti daljinski), `required_by_profile[]` (pravni profili klijenta za koje je modul zakonski obavezan; Admin Panel upozorava kad ga pretplata nema, a proizvod sam sprovodi pravilo);
  - tipove limita: `key` (npr. `rooms`, `users`, `locations`, `devices`), naziv, jedinica;
  - tipove metrika za heartbeat (§8);
  - dozvoljene režime isteka.
- Modul se iz novijeg manifesta ne briše nego dobija `deprecated: true`; postojeće pretplate ga zadržavaju dok ga operater ne ukloni.
- Admin Panel iz manifesta gradi formulare za planove i prekidače. Zavisnosti modula proverava pri čuvanju plana ili pretplate (ne može se uključiti modul bez njegovih zavisnosti, niti isključiti modul od kog zavisi uključeni).

### 4.2 Format licence (verzija 1)

Licenca je omotnica:

```json
{
  "format": 1,
  "key_id": "sig-2026-10",
  "payload": { "...": "..." },
  "signature": "base64url(Ed25519(JCS(payload)))"
}
```

- Potpis je Ed25519 nad kanonskim JSON-om payload-a po **RFC 8785 (JCS)**. Omotnica (umesto polja `signature` unutar payload-a) čini verifikaciju u drugim jezicima jednoznačnom.
- Payload, fiksno jezgro:

| Polje                    | Značenje                                                                           |
| ------------------------ | ---------------------------------------------------------------------------------- |
| `license_id`, `revision` | Identitet i monotoni brojač; verifikator odbija reviziju manju od poslednje viđene |
| `client_id`              | Klijent u Admin Panelu                                                             |
| `product`                | Ključ proizvoda                                                                    |
| `installation_id`        | Instalacija kojoj je licenca izdata; verifikator odbija tuđu                       |
| `subscription_status`    | `trial`, `active`, `past_due`, `suspended`, `cancelled`                            |
| `modules[]`              | Ključevi uključenih modula (samo uključeni; isključen = odsutan)                   |
| `limits{}`               | `limit_key → broj` ili `null` (bez ograničenja)                                    |
| `issued_at`              | Vreme izdavanja (zaštita od vraćanja sata)                                         |
| `valid_until`            | Kraj zakupa (§6.3)                                                                 |
| `grace_until`            | Kraj grace perioda posle `valid_until`                                             |
| `expiry_mode`            | `hard_lock` ili `safe_mode`                                                        |
| `claims{}`               | Polja specifična za proizvod; Admin Panel ih ne tumači                             |

- Verifikator **ignoriše nepoznata polja** i nepoznate ključeve modula; to pokrivaju test vektori.
- Stanje koje SDK izračunava: `VALID` → `GRACE` (između `valid_until` i `grace_until`, puna funkcija uz upozorenje) → `EXPIRED` (primenjuje se `expiry_mode`); plus `INVALID` (potpis, instalacija, revizija, sat).
- **Zaštita od vraćanja sata:** instalacija pamti najveće viđeno `issued_at` i vreme servera iz poslednjeg odgovora; ako je lokalni sat manji od toga za više od tolerancije (podrazumevano 10 min), licenca je `INVALID` dok se veza ne obnovi.

### 4.3 Resolver modula i siguran režim

`@platform/licensing` izvozi resolver koji iz licence i lokalnog stanja daje odluku po **akciji**, ne samo po modulu:

- `hard_lock`: u stanju `EXPIRED` nijedna poslovna akcija nije dozvoljena (današnje ponašanje POS-a).
- `safe_mode`: u stanju `EXPIRED` dozvoljene su samo akcije koje proizvod u svom kodu označi kao `safe_mode_allowed` (za hotel: pregled, check-out, odjava na e-Turista, naplata i fiskalizacija otvorenih folija, izvoz). Lista je u kodu proizvoda jer je zakonska i operativna, ne komercijalna.
- Postojeći `@pos/module-registry` (tenant/location prekidači i zavisnosti) ostaje lokalni sloj POS-a iznad licence: licenca kaže šta je kupljeno, lokalni prekidači šta je uključeno.

### 4.4 API (verzionisan, `/v1`)

| Endpoint                                    | Ko zove       | Svrha                                                                                                      |
| ------------------------------------------- | ------------- | ---------------------------------------------------------------------------------------------------------- |
| `POST /v1/installations/activate`           | instalacija   | Jednokratni kod + javni ključ instalacije → `installation_id`, prva licenca, skup javnih ključeva centrale |
| `GET /v1/license`                           | instalacija   | Trenutna licenca (uz `If-None-Match` po reviziji)                                                          |
| `POST /v1/heartbeat`                        | instalacija   | Stanje i metrike; odgovor nosi vreme servera, najnoviju reviziju licence i ciljnu verziju za ažuriranje    |
| `GET /v1/keys`                              | instalacija   | Skup javnih ključeva potpisan važećim ključem (rotacija, §11)                                              |
| `GET /v1/releases/target`                   | instalacija   | Ciljna verzija i artefakti (§9)                                                                            |
| `GET /v1/products/{product}/changes?since=` | hosted servis | Feed promena pretplata i licenci za taj proizvod (§12)                                                     |
| `POST /v1/licenses/check`                   | hosted servis | Provera licence klijenta za servis koji nije on-prem (npr. `hotel-hub`)                                    |
| `POST /v1/products/{product}/manifests`     | CI proizvoda  | Objava manifesta                                                                                           |
| `POST /v1/products/{product}/releases`      | CI proizvoda  | Objava izdanja                                                                                             |

- **Autentifikacija instalacije:** svaki zahtev posle aktivacije potpisan je privatnim ključem instalacije (zaglavlja: `installation_id`, vremenska oznaka, nonce, potpis nad metodom, putanjom i hešom tela). Nema deljenih tajni na terenu. Opozvana instalacija dobija `403` sa razlogom.
- **Hosted servisi i CI** koriste servisne tokene ograničene na proizvod i ulogu, koji se čuvaju u secrets manageru.

## 5. Model podataka Admin Panela

| Tabela                                     | Ključna polja                                                                                                                                                       |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client`                                   | naziv, pravno lice, PIB, matični broj, adresa, kontakt, SEF identifikator, status, beleške                                                                          |
| `product`                                  | `key`, naziv, status, podrazumevani `expiry_mode`, vrste isporuke, trajanje zakupa, grace dani                                                                      |
| `product_manifest`                         | proizvod, verzija, sadržaj (JSON), objavljen                                                                                                                        |
| `product_module`                           | proizvod, `key`, naziv, `depends_on`, `core`, `remote_toggle`, `deprecated` (izvedeno iz poslednjeg manifesta)                                                      |
| `product_limit_type`                       | proizvod, `key`, naziv, jedinica                                                                                                                                    |
| `plan`                                     | proizvod, naziv, uključeni moduli, vrednosti limita, cena (minor jedinice) i valuta, period (mesec/godina), trial dani, aktivan                                     |
| `subscription`                             | klijent, proizvod, plan, dodatni/isključeni moduli i prepisani limiti (override), status, `current_period_start/end`, `cancel_at`                                   |
| `installation`                             | pretplata, vrsta (`on_prem`/`hosted`), naziv (npr. „Hotel Centar"), javni ključ, status (`pending`/`active`/`revoked`), verzija, kanal izdanja, poslednji heartbeat |
| `activation_code`                          | instalacija, heš koda, `expires_at`, `used_at`                                                                                                                      |
| `license`                                  | instalacija, `revision`, payload, `key_id`, potpis, `issued_at` (svaka izdata licenca se čuva; samo dodavanje)                                                      |
| `signing_key`                              | `key_id`, javni ključ, referenca na privatni u secrets manageru, `active_from/until`, status                                                                        |
| `heartbeat`                                | instalacija, vreme, standardna polja, `metrics` (JSON); zadržavanje 90 dana, agregati duže                                                                          |
| `release`                                  | proizvod, verzija, kanal, artefakti (image reference sa digestom), `protocol_min/max`, manifest, beleške, objavljen                                                 |
| `release_target`                           | instalacija ili grupa → ciljna verzija, vremenski prozor                                                                                                            |
| `invoice`, `invoice_line`                  | klijent, broj, datum, rok, stavke po pretplati, iznosi (minor), status, SEF status                                                                                  |
| `payment`                                  | klijent, iznos, datum, izvor (`manual`/`bank_import`), povezane fakture                                                                                             |
| `operator`                                 | ime, email, heš lozinke, TOTP tajna, status                                                                                                                         |
| `role`, `operator_role`, `role_permission` | uloge i dozvole operatera                                                                                                                                           |
| `audit_event`                              | operater ili sistem, akcija, entitet, stanje pre/posle, vreme, IP (samo dodavanje)                                                                                  |
| `outbox_event`                             | interni događaji za worker (ADR-0009)                                                                                                                               |

- Klijent ima najviše jednu aktivnu pretplatu po proizvodu (delimični jedinstveni indeks). Pretplata može imati više instalacija; broj je ograničen ugrađenim limitom `installations` (podrazumevano 1). To pokriva budući lanac hotela: jedna pretplata, više instalacija ili jedna instalacija sa više objekata, kad hotel to podrži.
- **Efektivna prava** = plan + override pretplate, uz proveru zavisnosti iz manifesta. Računa ih jedna funkcija koju koriste i izdavanje licence i prikaz u `admin-web`.
- Novac je u celobrojnim minor jedinicama (`@platform/money`).

## 6. Tokovi licenciranja

### 6.1 Aktivacija instalacije

1. Operater kreira instalaciju na pretplati; Admin Panel generiše jednokratni kod (10 znakova, bez dvosmislenih znakova, važi 72 h, čuva se samo heš).
2. Instalacijski čarobnjak generiše Ed25519 par ključeva lokalno i šalje kod + javni ključ.
3. Admin Panel **preuzima kod uslovnim UPDATE-om** (`used_at IS NULL AND expires_at > now()`, provera vraćenog reda) u istoj transakciji u kojoj upisuje javni ključ i postavlja `active`. Dva paralelna pokušaja sa istim kodom: jedan uspeva, drugi dobija jasnu grešku.
4. Odgovor nosi prvu licencu i skup javnih ključeva centrale.

### 6.2 Izdavanje licence

- Svaka promena koja menja efektivna prava (plan, override, status pretplate, period, opoziv) upisuje outbox događaj; worker izdaje novu licencu za svaku pogođenu instalaciju sa `revision + 1`.
- Instalacija novu licencu preuzima pri sledećem heartbeatu (odgovor nosi najnoviju reviziju) ili periodičnim pull-om. Push ne postoji jer centrala ne zove instalacije.
- Isključenje modula **nikad ne briše podatke** u proizvodu; proizvod odlučuje kako se ponaša sa postojećim zapisima (npr. hotel ne prekida otvorene boravke).
- Pre isključenja modula ili promene plana `admin-web` prikazuje uticaj: koje instalacije i koji moduli se menjaju.

### 6.3 Zakup, istek i opoziv

- `valid_until = min(kraj plaćenog perioda, sada + trajanje zakupa proizvoda)`, gde je trajanje zakupa podrazumevano 30 dana za `on_prem`. Instalacija sa vezom obnavlja licencu svakodnevno, pa joj zakup praktično ne ističe dok je pretplata plaćena.
- Zbog zakupa **opoziv deluje i na offline instalaciju**, najkasnije kad joj zakup istekne. Bez zakupa, opozvana instalacija bez interneta radila bi do kraja pretplate.
- `grace_until = valid_until + grace dani proizvoda` (podrazumevano 7).
- Istek pretplate: worker prebacuje status (`active` → `past_due` po isteku perioda bez uplate → `suspended` posle podesivog broja dana) i izdaje licencu koja to odražava.

### 6.4 Rotacija ključeva

- Novi ključ za potpisivanje uvodi se unapred; skup javnih ključeva (`/v1/keys`) potpisan je **važećim** ključem, pa instalacija prihvata novi ključ samo preko lanca poverenja.
- Izdanje proizvoda nosi ugrađen skup javnih ključeva koji važi u trenutku izdanja; to je koren poverenja za instalaciju koja dugo nije bila na mreži.
- Privatni ključevi su u secrets manageru (ADR-0022), nikad u bazi niti u repou.

## 7. Naplata

- Worker na početku perioda pravi fakturu za svaku pretplatu koja se naplaćuje (cena iz plana, period, PDV iz konfiguracije). Brojevi faktura su jedinstveni i dodeljuju se u transakciji.
- **SEF (e-faktura)** za klijente u Srbiji ide kroz adapter: prava implementacija i Noop. Noop beleži iskren neuspeh sa razlogom („SEF nije konfigurisan"); nikad ne prijavljuje da je faktura poslata.
- Uplate se u V1 knjiže ručno ili uvozom bankovnog izvoda (CSV) sa predlogom povezivanja po pozivu na broj. Knjiženje uplate koja pokriva fakturu produžava period pretplate, a to izdaje novu licencu (§6.2).
- PDF faktura i podsetnici emailom idu kroz isti obrazac provider + Noop.

## 8. Nadzor instalacija

- Heartbeat svakih 5 minuta. Standardna polja: verzija, kanal, uptime, stanje servisa, datum poslednjeg uspešnog backupa, broj grešaka od prošlog heartbeata. Proizvod dodaje svoje metrike u `metrics{}`, po tipovima iz manifesta.
- Worker označava instalaciju kao **utihnulu** posle podesivog praga (podrazumevano 30 min) i javlja operaterima; povratak se takođe beleži. Licenca nije vezana za heartbeat; samo zakup (§6.3) jeste.
- `admin-web` prikazuje flotu po proizvodu: stanje, verziju, poslednji backup, upozorenja (zastareo backup, stara verzija, ističe zakup).
- Prijem crash reportova postaje generički endpoint Admin Panela u fazi nadzora (§15, faza 3). Do tada POS zadržava svoj postojeći prijem u `cloud-api`.

## 9. Daljinska ažuriranja

- CI proizvoda objavljuje izdanje: verzija, kanal (`stable`/`beta`), Docker image reference sa digestom, `protocol_min/max`, manifest, beleške.
- Operater postavlja ciljnu verziju po instalaciji, grupi ili kanalu, uz opcioni vremenski prozor (npr. noću).
- Instalacija ciljnu verziju saznaje iz heartbeat odgovora. **Primenu radi updater samog proizvoda** (za POS postojeći mehanizam iz ADR-0021 i Docker skripte za ažuriranje), koji pre migracije pravi backup, a pri neuspehu vraća prethodni image i backup. Rezultat javlja sledećim heartbeatom.
- Admin Panel odbija ciljnu verziju čiji `protocol_min` instalacija ne zadovoljava.

## 10. Operateri, uloge i audit

- Uloge na startu: `owner` (sve), `sales` (klijenti, pretplate, aktivacioni kodovi), `support` (čitanje, instalacije, ažuriranja), `finance` (fakture, uplate), `readonly`. Dozvole su granularne (`client.write`, `subscription.write`, `installation.revoke`, `release.target`, `invoice.write`, `operator.manage`, …); uloge su skupovi dozvola.
- Prijava: email + lozinka + **obavezan TOTP**. Sesije su kratke uz obnovu; opasne akcije (opoziv instalacije, brisanje operatera, rotacija ključa) traže ponovnu potvrdu TOTP-om.
- Svaka promena stanja upisuje `audit_event` sa stanjem pre i posle; audit je samo za dodavanje i ne briše se iz aplikacije.

## 11. Bezbednost i pravila

- **Preuzmi, ne proveravaj pa piši:** aktivacioni kod, knjiženje uplate, dodela broja fakture i prelazi statusa pretplate rade se uslovnim UPDATE-om u transakciji, uz proveru vraćenog reda.
- **Nikad lažan uspeh:** svaki provider (SEF, email, PDF) ima pravu i Noop implementaciju. Neuspeh je vidljiv i ostaje u terminalnom stanju koje odgovara stvarnosti.
- Instalacija ne dobija nijednu tajnu centrale; ima samo svoj privatni ključ i javne ključeve centrale.
- Rate limit na aktivaciju i javne endpointe; zahtevi instalacija sa zastarelom vremenskom oznakom ili ponovljenim nonce-om se odbijaju.
- Klijentski podaci su vlasništvo operatera; nijedan endpoint za instalacije ne vraća podatke drugog klijenta. Testovi pokrivaju svaki endpoint sa tuđim `installation_id`.

## 12. Prebacivanje POS-a na Admin Panel

POS ima dve vrste instalacija: `cloud-api` je **hosted** servis koji opslužuje mnogo POS klijenata, a `site-gateway` u restoranu je **on_prem**.

- `cloud-api` se registruje kao hosted instalacija proizvoda `pos` sa servisnim tokenom. Promene čita kroz feed `/v1/products/pos/changes?since=`: nova pretplata kreira POS tenant (`tenants.id` = `client_id` iz Admin Panela), a promena prava ažurira licencu tog tenanta.
- `site-gateway` se aktivira direktno kod Admin Panela sopstvenim kodom i ključem (on je `on_prem` instalacija) i licencu preuzima sam. Ako u restoranu nema interneta, a ima LAN prema hosted `cloud-api`, gateway licencu dobija preko `cloud-api` kao posrednika. Potpis i dalje verifikuje sam, jer posrednik ne može da je falsifikuje.
- Iz POS-a odlaze: `modules/central-admin`, `modules/central-auth`, potpisivanje i ključevi iz `modules/subscription`, tabele `central_admin_users`, `plans`, potpisivački deo `entitlement_public_keys` i `apps/central-admin-web` (seli se u `admin-panel` kao `admin-web`).
- U POS-u ostaju: `SubscriptionGuard`, provera licence (sada iz `@platform/licensing`), `tenant_module_settings` / `location_module_settings` i `@pos/module-registry` kao lokalni sloj.
- POS-specifični centralni ekrani (lokacije, uređaji) ne prelaze u Admin Panel jer su operativni podaci restorana. Admin Panel vidi gatewaye kao instalacije, sa heartbeatom.
- `@pos/money` i `@pos/time` prelaze u `@platform/money` i `@platform/time`; POS ih uvozi iz registra.
- **Uslov prihvatanja:** POS ponašanje se ne menja. Testovi čiji su očekivani rezultati vezani za stari format licence menjaju se samo u formatu, ne u ishodu (hard lock po isteku i dalje zaključava; isključen modul i dalje odbija). `hard-lock.e2e-spec.ts` prolazi.

## 13. Hotelski sistem: okvir

> **Zamenjeno detaljnim spec-om:** `D:\Claude\Hotelski system\docs\specs\2026-10-10-hotel-system-design.md` (commit `b75cf61` u repou hotela). Gde se ova sekcija i taj spec razlikuju, važi hotelski spec. Najvažnije razlike: fiskalizacija nije jezgro nego modul obavezan po pravnom profilu (`required_by_profile`, §4.1); dodati su sajt, guest portal, poruke, stan na dan i obračun vlasnicima; mali objekti i stanovi mogu biti `hosted` instalacija; limiti su prošireni (`devices`, `lock_encoders`, `website_languages`, `gallery_storage_gb`, `owners`).

Ova sekcija fiksira odluke koje Admin Panel mora da podrži.

- **Instalacija:** `hotel-api` (NestJS modularni monolit), `hotel-web` (Next.js), `hotel-worker`, opcioni `hotel-device-agent` (enkoderi kartica, štampači, fiskalni uređaj), PostgreSQL; Docker Compose; skripte za Linux, Windows i Synology. Radi bez interneta.
- **Spremnost za više objekata:** svaka poslovna tabela nosi `property_id` od prvog dana; V1 dozvoljava tačno jedan objekat po instalaciji.
- **Moduli V1 (manifest proizvoda `hotel`):**
  - jezgro (`core`): rezervacije, sobe, cenovnik, kalendar, check-in/out, gosti, folio, plaćanja, noćni audit, e-Turista, boravišna taksa, fiskalizacija;
  - dodatni: housekeeping, održavanje, napredne cene (sezone, restrikcije, pansioni), veza sa POS-om, B2B fakturisanje i SEF, kanali (OTA), booking engine.
- **Limiti:** `rooms`, `users`, `installations`.
- **Istek:** `safe_mode` (§4.3).
- **Veza sa POS-om:** lokalni API na `hotel-api` (pretraga gosta u kući, knjiženje računa na sobu sa idempotentnim ključem = ID POS računa, pravo na pansion). Licenca se proverava na obe strane (`hotel` modul veze i `pos` modul veze).
- **Online prodaja:** `hotel-hub` je hosted, multi-tenant deo hotela na VPS-u vlasnika. Javni booking engine i webhookovi channel managera trebaju javnu adresu koju hotel iza NAT-a nema. Hotel održava izlazni WebSocket prema hubu (ARI delte sa monotonom revizijom nagore, rezervacije sa ACK nadole). Adapter prema channel manageru je u hubu, pa se kasnije zamenjuje direktnim OTA vezama bez izmene hotela. Hub proverava licencu klijenta preko `/v1/licenses/check`.
- **Fiskalizacija:** `@platform/fiscal-rs`, izdvojen iz POS-a pre početka hotela V1.

## 14. Synology kao test okruženje

- **Uloge:** staging Admin Panela (Compose), Verdaccio registar za `platform-kit`, referentna hotelska instalacija i POS gateway za proveru cele petlje (izdavanje → aktivacija → licenca → istek).
- **Na njemu se proverava:** čista instalacija, nadogradnja sa prethodne verzije, vraćanje iz backupa, aktivacija, istek i siguran režim, rad bez WAN veze (isključen internet, LAN radi).
- **Kapacitet:** i5-8500 i 16 GB RAM su dovoljni za sve uloge istovremeno. HDD je očekivano usko grlo za Postgres testove; ako se pokaže, rešava se SSD kešom ili SSD volumenom.
- **Pristup:** kroz SSH ključ ili skripte koje korisnik sam pokreće; lozinke se ne razmenjuju kroz chat. Podešavanje kreće tek u fazi kada postoji šta da se instalira.

## 15. Faze (svaka faza dobija svoj implementacioni plan)

| #   | Faza                | Isporuka                                                                                                                                                                                                     | Zavisi od | Status |
| --- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | --- |
| 0   | `platform-kit`      | Specifikacija formata licence, TS SDK (verifikator, resolver sa sigurnim režimom, potpisivanje za Admin Panel), test vektori, `money`, `time`; Verdaccio na Synology-ju                                      | —         | Završena (Platform Kit repo; paket `time` nije proveren) |
| 1   | Admin Panel jezgro  | Klijenti, proizvodi, manifesti, planovi, pretplate, instalacije, aktivacija, izdavanje licence sa zakupom, rotacija ključeva, operateri sa TOTP-om, uloge, audit, `admin-web` (premešteni i uopšteni ekrani) | 0         | Završena; faza je dopunjena istekom pretplata u workeru |
| 2   | POS kao klijent     | §12; uklanjanje centralnog dela iz POS-a                                                                                                                                                                     | 1         | Admin strana završena (feed, hostovane instalacije, pozivnica); strana POS-a se vodi u POS repou |
| 3   | Nadzor i ažuriranja | Heartbeat, utihnule instalacije, flota, generički crash reportovi, izdanja i ciljne verzije                                                                                                                  | 1         | Backend i `admin-web` završeni na grani `phase-3-monitoring`; klijentska strana (POS gateway, zajednički tipovi u Platform Kit-u) se vodi u svojim repoima i nije proveravana |
| 4   | Naplata             | Fakture, SEF adapter, uplate i uvoz izvoda, produženje po uplati                                                                                                                                             | 1         | Kod na grani `phase-4-billing`; završni pregled i regresija na NAS-u čekaju. SEF, PDF i email su Noop (nijedna faktura ne stiže do SEF-a). Nije spojena na master ni na produkciji. Vidi `docs/billing.md`. |
| 5   | `fiscal-rs`         | Izdvajanje fiskalizacije iz POS-a u `platform-kit`; POS prelazi na paket bez promene ponašanja                                                                                                               | 0         | Van ovog repoa; nije proveravano |
| 6   | Hotel V1            | Sopstveni spec i planovi (verovatno više planova: jezgro, housekeeping i održavanje, POS veza, hub i channel manager)                                                                                        | 1, 5      | Nije započeta |

Faze 3, 4 i 5 mogu ići paralelno posle faze 1.

## 16. Testiranje

| Nivo                           | Šta pokriva                                                                                                                                                     |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test vektori                   | Svaki ishod verifikacije: ispravna, pogrešan potpis, tuđa instalacija, starija revizija, vraćen sat, nepoznata polja i moduli, `GRACE`, `EXPIRED` za oba režima |
| Unit                           | Efektivna prava (plan + override + zavisnosti), izračun `valid_until`/`grace_until`, prelazi statusa pretplate, resolver po akciji                              |
| Integracija (pravi PostgreSQL) | Paralelna aktivacija istim kodom (jedan pobednik), paralelno knjiženje uplate, jedinstvenost broja fakture, jedna aktivna pretplata po proizvodu                |
| API                            | Svaki endpoint za instalacije sa tuđim `installation_id` i sa opozvanom instalacijom; potpis zahteva, vremenska oznaka, nonce                                   |
| Ugovorni                       | OpenAPI kao ugovor; POS i hotel testiraju svoj klijent protiv njega                                                                                             |
| E2E (Playwright)               | Operater: klijent → pretplata → instalacija → kod → (simulirana) aktivacija → isključenje modula → nova licenca                                                 |
| Synology                       | §14                                                                                                                                                             |
| POS regresija                  | §12, uslov prihvatanja                                                                                                                                          |

Pravila iz POS repoa važe i ovde: test koji tvrdi da filter ili guard radi proverava se brisanjem tog filtera (test mora pasti); konkurentni testovi rade samo na pravom PostgreSQL-u.

## 17. Otvorena pitanja (ne blokiraju fazu 0 i 1)

1. **Izbor channel managera** za hotel V1 (otvoren API, sertifikacije kod Booking.com/Expedia/Airbnb, cena po hotelu). Odluka pre hotelskog speca.
2. **e-Turista:** uslovi API pristupa za proizvođače softvera; rezerva je izvoz za ručni unos uz status po gostu.
3. **SEF za fakture vlasnika softvera:** API ključ i podaci firme koja izdaje fakture (faza 4).
4. **VPS i domen** za Admin Panel i `hotel-hub` (faza 1 radi na Synology-ju, pa ovo ne blokira).
5. **Proizvođači brava** za kodiranje kartica (posle hotela V1).
