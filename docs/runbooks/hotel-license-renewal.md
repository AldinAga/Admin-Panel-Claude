# Produženje istekle licence: hotelska staging instalacija 87c686a5…

Samo postupak. Ništa od ovoga nije izvršeno; vlasnik potvrđuje svaki korak pre nego što se uradi. Nema tajni u dokumentu:
tokeni se uzimaju iz NAS `.env` fajlova i iz prikaza u panelu i ne upisuju se ovde, u chat ni u istoriju komandi.
Napisano po kodu (`hosted-api.service.ts`, `subscriptions.service.ts`, `subscription-expiry.ts`, `subscription-extension.ts`,
`SubscriptionForm.tsx`) i po `docs/admin-api.md`, `docs/billing.md`, `docs/staging-runbook.md`. Šta nije proveravano na živo, piše na kraju.

## Kako licenca radi (da se zna šta se menja)

Licenca hotela je pretplata (subscription) klijenta na proizvod `hotel`. Produžiti je znači pomeriti kraj perioda pretplate i vratiti joj status `active`.

- Worker (`sweepSubscriptionExpiry`) pretplati kojoj je istekao period menja status: `active`/`trial` u `past_due` (Kasni plaćanje), a kad prođe
  `graceDays` proizvoda, `past_due` u `suspended` (Suspendovana). Zadati grace je 7 dana (0 do 60, podešava se na proizvodu).
- `POST /v1/licenses/check` hotel hub pita za klijenta. Odgovor `active` samo dok je status `trial`/`active`/`past_due` i dok je `now <= currentPeriodEnd + graceDays`.
  Posle toga `expired`; za `suspended` uvek `suspended`, bez modula. Status `suspended` znači da samo pomeranje datuma ne pomaže: mora se vratiti i status.
- Licenca istekla 3.12.2026 je zato najverovatnije već `expired` ili `suspended` za hub, jer je grace prošao (zadato 10.12.2026).
- Instalacija na licu mesta dobija novu licencu (`valid_until`) iz reda događaja: svaka izmena pretplate piše `subscription.changed`, a worker ponovo izdaje licencu.
- Otkazana pretplata (`cancelled`) je konačna i ne može se menjati.

Dva puta do istog cilja. Za staging je predložen **put A**, jer ne troši broj fakture (brojač faktura nema reset).

- Put A: operater ručno menja status i period na stranici pretplate.
- Put B: izdati fakturu `Obnova`, upisati uplatu i rasporediti je (`docs/billing.md`, "Payments and period extension"). Kad se faktura plati, period se pomera na period fakture,
  a status ide u `active` ako je novi kraj u budućnosti. Treba seller podešen (`BILLING_SELLER_*`); na stagingu compose to ne prosleđuje, pa bez toga `422 seller_not_configured`.

## Šta plan mora da sadrži

Licenca se ne menja ovim postupkom, ali se pre produženja proverava da pretplata daje hotelu sve što mu treba. Ključeve modula čita u panelu (Proizvodi, hotel, Katalog); prefiks je `hotel.`.

| Šta | Vrednosti |
| --- | --- |
| Moduli | `hotel.core` (jezgro, uvek uključen), folio, housekeeping, maintenance, b2b, pos_link, booking_engine, website, card_payments, channels |
| Zavisnost | `website` zavisi od `booking_engine` (bez njega pregled prava odbija izmenu) |
| Limiti | `rooms`, `users`, `website_languages`, `gallery_storage_gb`, `installations` (ugrađeni limit, bez unosa u planu je 1) |

Tačne brojeve limita zadaje vlasnik. Ako plan ili pretplata nemaju neki modul ili limit sa liste, to nije deo produženja: zaustaviti se i pitati vlasnika. Izmena plana važi za sve pretplate na tom planu.

## Preduslovi (proverava vlasnik, pre koraka 1)

1. Katalog proizvoda `hotel` je objavljen manifestom koji je objavio hotel CI tokenom uloge `product_publisher`. Token postavlja vlasnik; ne dira se. Bez kataloga ne postoje moduli ni limiti za plan.
2. Hotel hub ima servisni token uloge `hosted_service` za proizvod `hotel` (proizvod → Servisni tokeni → Novi token; token se prikazuje jednom).
3. Na NAS-u su hub-u postavljeni `HUB_CENTRAL_ADMIN_URL` i `HUB_CENTRAL_ADMIN_TOKEN` (token je `hosted_service` token iz tačke 2). Vlasnik potvrđuje da su postavljeni, vrednost se ne čita ni ne prepisuje.
4. API staging radi: `curl http://192.168.1.199:4100/health`, i `GET /v1/keys` daje 200 (`docs/staging-runbook.md`). Bez ključa nema potpisanih licenci.
5. Operater koji radi korake ima dozvolu `subscription.write` (bez nje je forma samo za čitanje, nema dugmeta „Sačuvaj“). Prijava traži lozinku i TOTP; izmena pretplate sama TOTP ne traži.
6. Vlasnik je odlučio nove datume: početak i kraj perioda. Predlog: početak na dan izvršenja, kraj za jedan period plana (mesec ili godina). Panel ne računa kraj sam za postojeću pretplatu, unosi se ručno.

## Koraci (put A, operatorski UI, http://192.168.1.199:3100)

1. Prijaviti se kao operater (lozinka + TOTP).
2. Otvoriti `/installations/87c686a5-…` (pun ID dobija se od vlasnika). Ako ID pripada klijentu ili pretplati, otvoriti `/clients/<id>` odnosno `/subscriptions/<id>`.
   Sa instalacije kliknuti link ka pretplati; sa klijenta, u kartici „Pretplate“ red proizvoda `hotel`.
3. Na stranici pretplate zapisati u beleške (za povratak): status u zaglavlju (npr. „Kasni plaćanje“ ili „Suspendovana“), „Period: DD.MM.YYYY – DD.MM.YYYY“, plan. Ako piše „Otkazana pretplata je samo za čitanje.“, **stati**:
   otkazana pretplata se ne može obnoviti (`409 subscription_cancelled`); novu pretplatu i instalaciju bira vlasnik.
4. U formi proveriti da su na listi modula uključeni svi moduli iz tabele iznad i da su limiti ispravni (polje „Prazno = važi limit plana (…)“ pokazuje vrednost plana). Ne menjati ništa osim koraka 5 i 6.
5. Polje „Status“ postaviti na „Aktivna“.
6. Polje „Početak perioda“ postaviti na dogovoreni datum, „Kraj perioda“ na dogovoreni kraj (mora biti posle početka, inače „Kraj perioda mora biti posle početka perioda.“).
7. Sačekati „Pregled prava pre čuvanja“. Očekivano: nema uklonjenih modula, „Uklonjeni moduli: —“ i „Promenjeni limiti: —“ (menja se samo status i period), „Pogođene instalacije: N“.
   Ako piše „Izmena se ne može sačuvati.“ uz razlog (npr. modul ili plan povučen u katalogu), ne forsirati: javiti poruku vlasniku.
8. Kliknuti „Sačuvaj“. Očekivano: zelena poruka „Pretplata je sačuvana.“, status „Aktivna“, novi period u redu „Period:“.
   Zapis ostaje u Auditu (`subscription.update`, operater i IP).
9. Pričekati da worker obradi red događaja (obično sekunde). Na `/installations/<id>` u tabeli licenci mora da se pojavi nova revizija sa kolonom „Važi do“ u budućnosti.
   Ako je red zaglavljen, stanje je na `/outbox` (dozvola `outbox.manage`) i `docker logs --tail 100 admin-worker-claude`.

## Provera posle

1. Stanje licence čitanjem (ne menja ništa). Hub token se čita iz okruženja i ne ispisuje:

   ```
   read -rs HUB_TOKEN        # nalepiti hosted_service token za hotel, Enter; ne prikazuje se
   curl -s -X POST http://192.168.1.199:4100/v1/licenses/check \
     -H "Authorization: Bearer $HUB_TOKEN" -H 'Content-Type: application/json' \
     -d '{"clientId":"<UUID klijenta>"}'
   unset HUB_TOKEN
   ```

   Očekivano: `status: "active"`, `subscriptionStatus: "active"`, svi moduli iz tabele, `limits` sa `rooms`, `users`, `website_languages`, `gallery_storage_gb`, `installations`,
   `currentPeriodEnd` = uneti kraj, `graceUntil` = kraj + `graceDays`. Pre koraka 8 isti poziv daje `expired` ili `suspended` sa praznim `modules`.
   Token pogrešnog proizvoda daje `status: "none"`; `403` znači da token nije `hosted_service`.
2. Isto stanje u panelu: `GET /admin/v1/subscriptions/<id>` (ili stranica pretplate) pokazuje `status: active` i novi period.
3. Hotel hub vidi `active`: u logu hub-a se vidi uspešan poziv ka centralnom adminu, a hotel više ne prikazuje zaključan ekran (hard-lock skinut). Hub proverava u svom ritmu; ako ekran ostaje, sačekati
   jedan ciklus provere pre bilo kakve druge akcije. Restart hub-a samo uz odobrenje vlasnika.
4. Instalacija u hotelu: nova licenca se isporučuje samo preko `GET /v1/license`. Server je izda odmah kad se status pretplate razlikuje od statusa u čuvanoj licenci, a inače kad joj ostane manje od pola trajanja. Heartbeat je takođe izdaje kad se status razlikuje (ne i po satu trajanja), ali je ne isporučuje: samo vrati veći `latestRevision` i time pokaže da treba pozvati `GET /v1/license`. Heartbeat i `GET /v1/license` odgovaraju sa 200 i kad je pretplata suspendovana, otkazana ili istekla (status stiže u licenci); 403 dobija samo opozvana instalacija (odluka F4, 21.12.2026).

## Ako ne uspe

- „Izmena se ne može sačuvati.“: poruka uz njega kaže razlog (`unknown_module`, `module_dependency`, `plan_inactive`, `invalid_period`). Ne zaobilaziti ručno u bazi; javiti vlasniku.
- Čuvanje prođe, ali `licenses/check` i dalje daje `suspended`: status nije „Aktivna“ (proveriti korak 5) ili je pretplata druga od one koju hub pita. Hub pita po `clientId`, a ne po instalaciji: uporediti klijenta.
- `licenses/check` daje `expired` posle čuvanja: kraj perioda plus grace je u prošlosti; popraviti datum.
- `licenses/check` daje `error` sa kodom: katalog se promenio od izdavanja; naći povučen modul u pregledu prava.
- `401` na `licenses/check`: token je pogrešan ili opozvan; izdaje ga vlasnik u panelu, ne ovaj dokument.
- Hub i dalje zaključan, a centar kaže `active`: problem je u vezi hub-a (`HUB_CENTRAL_ADMIN_URL`/`HUB_CENTRAL_ADMIN_TOKEN`) ili u keširanju hub-a, što se rešava u repou hotela, ne u centru.
- Nova licenca ne stiže: red događaja (`/outbox`) i log workera; `signing_key_unavailable` znači da nema privatnih ključeva (backup u `docs/staging-runbook.md`).

## Povratak

Povratak je nova izmena iste pretplate (nije brisanje). Na stranici pretplate vratiti „Status“ i „Početak/Kraj perioda“ na vrednosti zapisane u koraku 3 i sačuvati; worker ponovo izdaje licencu, a hub posle toga opet vidi stanje kakvo je bilo (`expired` ili `suspended`).
Izdate potpisane licence se ne opozivaju ovim; nova revizija ih zamenjuje. Staru vrednost čitati i iz Audita (`subscription.update`, polja `before`/`after`). Za put B povratak je storno fakture i poništenje uplate; period se pri poništenju uplate **ne vraća** sam (`docs/billing.md`, "Reversal"), vraća se izmenom pretplate kao gore.

## Nije proveravano na živo

- Da li staging odgovara sada, tačan status i period pretplate, koliko iznosi `graceDays` hotel proizvoda i kakav je njegov `expiry_mode` (očekivan `hard_lock`).
- Da li ID 87c686a5… pripada instalaciji, klijentu ili pretplati; korak 2 pokriva sva tri.
- Tačni ključevi modula i limita u katalogu `hotel` (spisak je sa zahteva vlasnika; prefiks `hotel.` iz spec-a i testova) i šta trenutno sadrži plan hotela.
- Tačni nazivi dugmadi i poruka u pregledu su čitani iz izvornog koda, nisu videni na ekranu.
- Ponašanje hotelskog hub-a i hotel API-ja (ritam provere licence, skidanje hard-lock-a, `HUB_CENTRAL_ADMIN_*`): hotelski repo nije čitan.
- Put B nije isproban; tok je iz koda i `docs/billing.md`.
