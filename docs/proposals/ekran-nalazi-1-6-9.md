# Predlozi: nalazi 1, 6 i 9 sa ekrana instalacija

Samo predlozi. Nijedan red koda nije menjan. Nalazi su iz odeljka „Nalazi: šta ekran ne može“ u [owner/prva-licenca-korak-po-korak.md](../owner/prva-licenca-korak-po-korak.md). Nalazi 1 i 6 su bezbednosna odluka. Nalaz 9 menja ugovor sa gateway-ima.

## Odluka u kratkom

| Nalaz | Preporuka | Cena | Šta se menja za gateway |
|---|---|---|---|
| 1. Kod se ne može ponovo prikazati | Nikad ne prikazivati stari kod. Dugme „Izdaj novi kod“ koje poništava stari kod, traži svež TOTP i razlog, i upisuje audit. | Mala: jedna ruta, jedan dijalog, jedan test paket. | Ništa. |
| 6. Opoziv se ne može poništiti | Opoziv ostaje konačan. Dodati „Zameni“: nova instalacija za isti klijent i pretplatu, sa razlogom i vezom na staru. | Mala do srednja: ista ruta kao nalaz 1, plus veza u bazi. | Ništa. Nova instalacija dobija novi ključ. |
| 9. Ne vidi se koju reviziju gateway drži | Opciono polje `heldRevision` u heartbeat-u, upis u red instalacije, prikaz „gateway drži reviziju N (pre X min)“. | Srednja: kit, API, gateway, ekran. | Da, ali dodatno. Stari gateway-i rade dalje. Novi šalje polje tek kad server to podržava. |

Redosled: 1 i 6 zajedno (jedna odluka o bezbednosti), 9 posebno, kad se otvori sledeća verzija kita.

Šta ne preporučujem: ponovni prikaz starog koda, vraćanje opozvane instalacije u „Aktivna“, i polje `heldRevision` bez provere verzije servera.

Tabela odluka je na kraju dokumenta.

## Nalaz 1: aktivacioni kod se ne može ponovo prikazati ni obnoviti

### Problem danas

Server čuva samo SHA-256 hash koda (`apps/admin-api/src/installations/activation-code.ts:26-28`), pa originalni kod ne postoji nigde osim u odgovoru na kreiranje (`installations.service.ts:129-131` i `:158`). Kod ima 10 znakova iz 31 simbola (`activation-code.ts:7-8`) i važi 72 sata (`CODE_TTL_MS`, `activation-code.ts:9`). Ruta za kreiranje je jedina koja izdaje kod (`installations.controller.ts:14-18`), i to uz novu instalaciju. Za izgubljen kod postoji samo zaobilaznica: opozvati instalaciju „Na čekanju“ (revoke ističe kod, `installations.service.ts:317-323`) i napraviti novu. Dok se ne opozove, stara drži mesto u limitu (`installations.service.ts:112-117`). Kreiranje ne traži svež TOTP, opoziv traži (`installations.controller.ts:30`).

### Pretnje

Napadač sa sesijom operatera može da napravi instalaciju i dobije kod, jer to danas može i legitimni operater. Svaki predlog ispod ne sme to da pogorša. Napadač sa ukradenom bazom vidi samo hash. Kod od 10 znakova (oko 49 bita) nije siguran od brute-force napada na ukradeni hash, pa čuvanje čitljivog koda ili reverzibilne enkripcije bi tu zaštitu uklonilo. Napadač koji vidi ekran operatera (deljen ekran, snimak) vidi kod dok je prikazan.

### Opcije

**A. Ponovo prikazati kod.** Zahteva čuvanje koda u čitljivom obliku ili obliku koji se može dešifrovati. Ukradena baza tada daje važeće aktivacione kodove za sve instalacije „Na čekanju“. Ne preporučujem.

**B. Izdati novi kod za istu instalaciju.** Nova ruta, npr. `POST /admin/v1/installations/:id/activation-code`. Dozvoljena samo dok je instalacija „Na čekanju“. U jednoj transakciji: ističe stari kod (isti `UPDATE` kao u opozivu), upisuje novi hash, vraća novi kod jednom. Zahteva `@RequireFreshTotp()`, obavezan razlog (500 znakova kao u opozivu) i audit događaj `installation.reissue_code` sa vremenom isteka, bez koda. Instalacija zadržava isti id i isto mesto u limitu.

**C. Ostaviti kako jeste.** Opozvati i napraviti novu. Radi, ali ostavlja opozvanu instalaciju u listi za svaki izgubljen papir, a audit ne kaže da je reč o istom poslu.

### Cena i migracija

Opcija B: jedna ruta u `installations.controller.ts`, jedna metoda u servisu (kopija tela opoziva plus insert), dijalog u admin-web, dozvola u postojećem sistemu (nova `installation.reissue_code` ili postojeća `installation.create`; odluka u tabeli). Šema se ne menja: `activation_code` već ima red po kodu. Stari redovi ostaju (istekli). Nema migracije podataka. Kontrolna provera: test da paralelna aktivacija i ponovno izdavanje ne mogu oba da uspeju (isti obrazac zaključavanja kao `revoke`, redosled `activation_code` pa `installation`).

### Minimalna bezbedna verzija

Opcija B, bez ikakvog prikaza starog koda. Svež TOTP, razlog, audit, ograničenje na status „Na čekanju“, i ograničenje učestalosti kao kod ostalih admin ruta. Kod se prikazuje u istom `OneTimeSecret` prozoru kao danas.

## Nalaz 6: opoziv instalacije se ne može poništiti

### Problem danas

Opoziv postavlja status `revoked` (`installations.service.ts:334-338`), upisuje audit sa razlogom (`:343-352`) i stavlja `installation.revoked` u outbox (`:353`). Worker taj događaj samo označava obrađenim, bez izdavanja licence (`apps/admin-worker/src/process-outbox.ts:61-64`). Kad opozvani gateway pošalje potpisan zahtev, guard ga prvo proverava potpisom pa vraća 403 (`installation-auth.guard.ts:74-76` i `:97`), a heartbeat ima drugu zaštitu u samom `UPDATE`-u (`installation-api.service.ts:253-267`). Aktivacija dozvoljava samo `pending` (`installations.service.ts:250-259`). Opoziv oslobađa mesto u limitu (`:112`). U API-ju nema rute za vraćanje, a matrica stanja to potvrđuje.

### Pretnje

Opoziv je najjača radnja operatera nad kupcem, pa je njegova konačnost zaštita. Napadač sa sesijom operatera koji bi mogao da vrati opozvanu instalaciju mogao bi da ponovo oživi instalaciju koju je vlasnik namerno ugasio zbog krađe ili kompromitovanog ključa. Opozvana instalacija zadržava javni ključ u redu (`installation.public_key`), a taj ključ je razlog opoziva ako je privatni ključ procureo. Vraćanje bi vratilo poverenje ključu koji je možda u tuđim rukama. Ukradena baza ne menja ovo, jer rutu za vraćanje pokreće samo operater.

### Opcije

**A. Vraćanje (undo).** Nova ruta koja postavlja `revoked` nazad u `active`. Mora da proveri limit mesta (opoziv ga je oslobodio), status pretplate i da ponovo izda licencu, a ostaje otvoreno pitanje poverenja u stari ključ. Ne preporučujem.

**B. Opoziv ostaje konačan, dodati „Zameni“.** Operater iz opozvane instalacije bira „Zameni“: server pravi novu instalaciju za istu pretplatu (iste provere kao `create`, uključujući limit), sa novim kodom i novim ključem, i u auditu povezuje obe (`replaces: <id>`). Isto izdavanje koda kao u nalazu 1. Dozvoljeno samo iz stanja `revoked`.

**C. Ostaviti kako jeste.** Operater već ovo radi ručno kroz „Nova instalacija“. Gubi se samo veza između stare i nove u auditu.

### Cena i migracija

Opcija B: pretežno ekran (dugme na opozvanoj instalaciji koje poziva postojeću rutu kreiranja sa istim `kind` i `name`) plus polje `replaces_installation_id` u tabeli `installation`, nullable, bez popune unazad. Ako se veza čuva samo u auditu, šema se ne menja, ali se veza teže prikazuje. Odluka u tabeli.

### Minimalna bezbedna verzija

Opoziv konačan. „Zameni“ kao prečica na ekranu koja poziva postojeće kreiranje, uz zapis u auditu iz čega je nastala nova instalacija. Bez nove rute dok se ne odluči o koloni.

## Nalaz 9: vlasnik ne vidi da je nova licenca stigla do gateway-a

### Problem danas

Heartbeat nosi `version`, `protocolVersion`, `uptimeSec`, `services`, `lastBackupAt`, `errorCount`, `seq`, `updateResult` i `metrics` (`heartbeat-input.ts:26`). Reviziju licence koju gateway drži ne nosi. Server u odgovoru vraća `latestRevision` (`installation-api.service.ts:296-302`), pa gateway zna šta bi trebalo da ima, ali server ne zna šta gateway ima. Ekran zato ne može da kaže „stiglo je“. Važno: nepoznato polje na vrhu tela heartbeata je `422 unknown_field` (`rejectUnknownFields(b, TOP_FIELDS)`, `heartbeat-input.ts:121`). Dodato polje nije neutralno za stari server.

### Pretnje

Polje je telemetrija i nije dokaz. Gateway je potpisao zahtev svojim ključem, pa vrednost dolazi od njega, ali ga napadač koji je preuzeo gateway može lažirati („držim reviziju 9“ dok drži 3) i tako sakriti da je zaključan. To ne daje nikakvu moć nad licencom, jer licencu verifikuje gateway po potpisu servera. Prikaz zato mora biti označen „prema gateway-u“, bez izgleda potvrde. Napadač sa sesijom operatera polje ne može da menja, jer ga upisuje samo ruta potpisana ključem instalacije. Ukradena baza otkriva samo broj revizije.

### Opcije

**A. Dodatno polje `heldRevision` u heartbeat-u.** Ceo broj, opciono. Server ga validira (ceo broj, 0 do `latestRevision` plus rezerva) i upisuje u novu kolonu `installation.held_revision` i `held_revision_at`. Ekran prikazuje „gateway drži reviziju N (pre X min)“ i upozorava kad je N manje od najnovije. Imenovanje prati ostala polja (camelCase u telu).

**B. Posebna ruta `POST /v1/license/ack`.** Gateway javlja prijem odmah posle preuzimanja licence, ne tek na sledećem heartbeat-u (do 5 minuta). Tačnije, ali nova ruta znači novu potpisnu površinu, ograničenje učestalosti i ugovor.

**C. Ništa.** Vlasnik i dalje gleda „Zdravlje“ i čeka. Nema troška, nema odgovora na pitanje „je li stiglo“.

### Cena i migracija

Opcija A traži četiri izmene redom:

1. Kit `@platform/licensing`: nova minor verzija sa poljem u tipu heartbeata (dodatno, bez promene potpisa).
2. Admin API: polje u `TOP_FIELDS`, validacija, dve kolone u `installation` (nullable, migracija bez popune), upis u istoj transakciji kao ostala telemetrija.
3. POS gateway (i hotel hub): da šalje `heldRevision` iz licence koju drži.
4. Admin web: red u panelu „Zdravlje“ ili tabeli „Licence“.

Redosled isporuke je važan zbog `422`. Prvo server (prihvata polje, ne zahteva ga), pa kit, pa gateway. Gateway ne sme da šalje polje serveru koji ga ne zna: ili proverava `protocolVersion` koji server objavi, ili polje šalje tek posle prvog uspešnog odgovora koji ga potvrđuje. Stari gateway-i bez polja rade bez izmene. Ne verifikovano: na kojoj verziji kita su danas gateway-i i koji put kod njih čita protokol (nisam video njihov kod).

### Minimalna bezbedna verzija

Opcija A, polje opciono, server ga prihvata pre nego što ga bilo koji gateway pošalje, ekran piše „prema gateway-u“ i ne daje zeleno stanje samo na osnovu ovog polja. Bez nove rute i bez obaveznog polja.

## Odluke koje vlasnik donosi

| # | Pitanje | Da otključava | Ne znači |
|---|---|---|---|
| 1 | Dozvoliti „Izdaj novi kod“ za instalaciju „Na čekanju“ (nalaz 1, opcija B) uz svež TOTP i razlog? | Implementaciju rute, dijaloga i testova. Manje opozvanih instalacija u listi. | Ostaje zaobilaznica: opozvati i napraviti novu. |
| 2 | Isto pravo za sve uloge koje danas mogu da kreiraju instalaciju, ili samo vlasnik? | Da operater bez dozvole za opoziv ne može da izda novi kod. | Ista dozvola kao kreiranje. |
| 3 | Da li ikad prikazati stari kod (nalaz 1, opcija A)? | Čuvanje koda u čitljivom obliku. Preporuka: ne. | Kod ostaje samo hash. |
| 4 | Opoziv ostaje konačan (nalaz 6)? | Ništa novo. Zadržava današnje bezbednosne garancije. | Preporuka: da. |
| 5 | Dodati „Zameni“ na opozvanoj instalaciji (nalaz 6, opcija B)? | Prečicu na ekranu i trag u auditu. | Operater i dalje ručno pravi novu. |
| 6 | Čuvati vezu stare i nove instalacije u koloni `replaces_installation_id`, ili samo u auditu? | Kolona omogućava prikaz „zamenjuje X“. | Samo audit, bez izmene šeme. |
| 7 | Dozvoliti vraćanje opozvane instalacije (nalaz 6, opcija A)? | Novu rutu, proveru limita i pitanje poverenja u stari ključ. Preporuka: ne. | Opoziv konačan. |
| 8 | Dodati opciono polje `heldRevision` u heartbeat (nalaz 9, opcija A)? | Izmenu kita (minor), API-ja, gateway-a i ekrana. | Vlasnik i dalje čeka i gleda „Zdravlje“. |
| 9 | Ako da: prikaz samo kao „prema gateway-u“ bez zelene potvrde? | Bezbedan prikaz telemetrije. | Preporuka: da. |
| 10 | Posebna ruta `license/ack` umesto polja (nalaz 9, opcija B)? | Odmah potvrđen prijem, ali nova potpisna površina. | Preporuka: ne sada. |

## Šta nije proveravano

Nijedan ekran ni test nije pokretan, a kod nije menjan. Putanje i linije su iz izvornog koda na `master`-u u trenutku pisanja. Nisam video kod POS gateway-a ni hotelskog hub-a, pa ne znam koju verziju kita imaju niti kako biraju protokol. Putanju paketa kita nisam otvarao, pa za nalaz 9 stoji samo „kit `@platform/licensing`“. Nije proveravano ni ponašanje opozvanog gateway-a na kasi (zaključavanje, brisanje podataka).
