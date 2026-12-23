# Prva licenca korak po korak

Ovaj vodič vodi vlasnika kroz ceo život jedne licence: novi klijent, izdavanje, aktivacija na gateway-u ili hotelskom hub-u, produženje, suspenzija i vraćanje. Svaki korak kaže gde se klikće, šta se upisuje, šta ekran pokaže posle i šta raditi kad ne uspe.

Nazivi menija, dugmadi i polja prepisani su iz izvornog koda admin-web aplikacije, tačno kako ih aplikacija piše. Ekrani nisu pokretani i snimci nisu pravljeni. Snimci ekrana za ovaj tok već postoje u `docs/assets/uputstvo-licence/` i opisani su u [owner-daily-flow.md](../owner-daily-flow.md). Ovaj vodič ih dopunjava onim što taj dokument ne pokriva: aktivacijom na strani gateway-a, vremenima, suspenzijom, opozivom i tumačenjem grešaka.

Sve što se dešava na strani gateway-a ili hotelskog hub-a opisano je prema ugovoru API-ja i planu `docs/plans/2026-10-12-phase-2-pos-as-child.md`. Kod POS-a i hotela nije u ovom repou i nije čitan. Mesta gde to znači neizvesnost označena su rečju „nepotvrđeno“.

## Ko šta sme

Operater vidi samo ono što mu uloga dozvoljava. Ekran bez dozvole piše „Nemate dozvolu“.

| Radnja na ekranu | Vlasnik | Prodaja | Podrška | Finansije | Samo pregled |
| --- | --- | --- | --- | --- | --- |
| Novi klijent, Izmeni, Arhiviraj | da | da | ne | ne | ne |
| Nova pretplata, izmena pretplate, Produži, suspenzija, otkazivanje | da | da | ne | ne | ne |
| Pozivnica za vlasnika (traži TOTP kod) | da | da | ne | ne | ne |
| Nova instalacija | da | da | ne | ne | ne |
| Opozovi instalaciju (traži TOTP kod) | da | ne | da | ne | ne |
| Novi plan, Novi token | da | ne | ne | ne | ne |
| Pregled klijenata, pretplata, instalacija, flote | da | da | da | da | da |

Podrška ne može da izda instalaciju, a prodaja ne može da je opozove. Za prvu licencu sve radi vlasnik.

TOTP kod je šestocifreni kod iz aplikacije za autentifikaciju. Isti kod ne prolazi dvaput, pa se između dve zaštićene radnje čeka sledeći.

## Pre početka

Proizvod mora imati objavljen katalog i bar jedan aktivan plan. Na ekranu Proizvodi, na stranici proizvoda, kartica „Planovi“ ima dugme „Novi plan“. Plan pravi vlasnik. Bez plana klijent ne može dobiti pretplatu, i stranica to piše: „Proizvod nema planova. Napravite prvi dugmetom Novi plan; bez plana klijent ne može dobiti pretplatu.“

Na istoj stranici proizvoda stoje „Režim isteka“, „Zakup (dana)“ i „Odlaganje (dana)“. Zadate vrednosti su zaključavanje, 30 dana zakupa i 7 dana odlaganja. Od njih zavisi svako vreme u ovom vodiču.

## 1. Novi klijent

Gde: meni „Klijenti“, dugme „Novi klijent“. Isti obrazac otvara i akcija „＋ Klijent“ u plutajućem meniju „Brze akcije“.

Šta upisati: „Naziv“ je obavezno polje. Ako ga ostavite praznim, polje piše „Naziv je obavezan.“ Ostala polja su „Pravno lice“, „PIB“ (9 cifara), „Matični broj“, „Adresa“, „E-pošta“, „SEF id“ i „Beleške“. Pogrešan PIB vraća poruku uz polje PIB.

Šta ekran pokaže: obrazac se zatvara i klijent se pojavljuje u listi sa statusom „Aktivna“. Kliknite na naziv da otvorite stranicu klijenta. Tamo piše „Klijent nema pretplata. Napravite prvu dugmetom Nova pretplata.“

Ako ne uspe: ako nema dugmeta „Novi klijent“, vaša uloga nema pravo `client.write` (ulogu menja vlasnik na ekranu Operateri). Poruku servera koju obrazac ne zna da veže za polje vidite u crvenom okviru na vrhu obrasca, tačno kako je stigla.

Za probu napravite klijenta sa jasnim imenom, na primer „TEST go-live“. Klijent se ne može obrisati, samo arhivirati.

## 2. Izdavanje

Izdavanje ima dva dela: pretplata klijenta na plan, pa instalacija koja daje kod za aktivaciju.

### 2a. Pretplata na plan

Gde: stranica klijenta, kartica „Pretplate“, dugme „Nova pretplata“. Dugme se vidi samo operateru sa pravom za pretplate i samo dok klijent nije arhiviran. Brza akcija „＋ Pretplata“ vodi na isto mesto.

Prvo polje je „Proizvod“ sa opcijom „Izaberite proizvod“. Kad izaberete proizvod, pojavljuje se obrazac:

Plan, sa opcijom „Izaberite plan“.
Status, zadato „Aktivna“. Za prvu probu izaberite „Probna“. Ponuđeni su još „Kasni plaćanje“ i „Suspendovana“; otkazana pretplata ne može da se napravi.
Početak perioda, zadat današnji datum.
Kraj perioda, predlaže se sam: početak plus jedan period plana (mesec ili godina). Možete ga ručno promeniti.
Moduli, prekidači. Osnovni moduli su uključeni i zaključani, uz oznaku „jezgro“. Ostale prekidačima uključujete ili isključujete u odnosu na plan.
Limiti, polje za broj uz kvačicu „Neograničeno“. Prazno polje znači da važi limit plana, a pored polja piše koji je to broj. Limit „Instalacije“ je zadat 1 ako ga plan ne menja.

Ispod obrasca je panel „Pregled prava pre čuvanja“. On posle kratke pauze javi „Dodati moduli“, „Uklonjeni moduli“, „Promenjeni limiti“ i „Pogođene instalacije“. Dugme „Sačuvaj“ je isključeno dok pregled ne bude u redu.

Šta ekran pokaže posle „Sačuvaj“: otvara se stranica pretplate sa naslovom „proizvod · plan“, značkom statusa i redom „Period: DD.MM.GGGG – DD.MM.GGGG“.

Ako ne uspe:
Panel piše „Izmena se ne može sačuvati.“ uz razlog. „Klijent već ima aktivnu pretplatu za ovaj proizvod.“ znači da klijent već ima pretplatu na taj proizvod koja nije otkazana. Takva pretplata se menja, ne pravi se druga.
„Izabrani moduli zavise od modula koji nisu uključeni.“ znači da treba uključiti modul od kojeg izabrani zavisi.
„Plan nije aktivan i ne može se dodeliti.“ znači da plan treba aktivirati na stranici proizvoda ili izabrati drugi.
Ako piše „Proizvod nema aktivnih planova, pa se pretplata ne može napraviti.“, link „Napravite plan na stranici proizvoda“ vodi na stranicu proizvoda.

### 2b. Instalacija i kod za aktivaciju

Gde: stranica pretplate, kartica „Instalacije“, dugme „Nova instalacija“. Brza akcija „＋ Instalacija“ vodi na isto mesto kad stojite na stranici pretplate. Sa bilo koje druge stranice vodi na listu klijenata, gde prvo birate klijenta i pretplatu.

Prozor „Nova instalacija“ ima dva polja: „Vrsta“ i „Naziv“. „Vrsta“ nudi samo ono što proizvod isporučuje: „Lokalna instalacija (on-prem)“ za gateway u lokalu i „Hostovana usluga“ za servis koji radi u oblaku. „Naziv“ je obavezan, na primer „Kasa Dorćol“. Kliknite „Napravi instalaciju“.

Šta ekran pokaže: prozor „Aktivacioni kod“ sa kodom u grupama, upozorenjem „Prikazuje se samo jednom. Sačuvajte je pre zatvaranja prozora.“ i napomenom da kod važi 72 sata i može se iskoristiti samo jednom. Dugme „Kopiraj“ kopira kod, „Zatvori“ ga briše sa ekrana. Posle zatvaranja kod se ne može ponovo prikazati. Kod ne upisujte u chat, mejl ni dokument. Predajte ga lično osobi koja podešava gateway.

U listi instalacija novi red ima status „Na čekanju“. Na stranici instalacije piše „Aktivacioni kod je aktivan“ i „Instalacija još nema izdatih licenci.“

Ako ne uspe:
„Pretplata nije aktivna (probna ili aktivna) i ne može dobiti novu instalaciju.“ i „Period pretplate je istekao i ne može dobiti novu instalaciju.“ su obe greška 409 `subscription_not_live`. Prvo produžite ili vratite pretplatu (odeljci 4 i 5).
„Dostignut je najveći broj instalacija za ovu pretplatu (N).“ znači da su sva mesta zauzeta. Mesto zauzimaju instalacije „Na čekanju“ i „Aktivna“. Opozvana instalacija mesto oslobađa.
Ako „Vrsta“ nema nijednu opciju, proizvod nema podešen način isporuke.
Ako ste zatvorili prozor pre nego što ste sačuvali kod, ili je prošlo 72 sata, kod se ne može dobiti ponovo (nalaz 1 na kraju). Opozovite instalaciju „Na čekanju“ i napravite novu.

## 3. Aktivacija na gateway-u ili hotelskom hub-u

Aktivaciju radi osoba koja podešava lokal, ne Centralni admin. Admin ekran samo prikazuje rezultat.

Šta se dešava iza kulisa: gateway pravi par ključeva i čuva privatni ključ kod sebe. Kod za aktivaciju i javni ključ šalje na `POST /v1/installations/activate`. Admin troši kod, vezuje javni ključ za instalaciju i vraća prvu potpisanu licencu i skup ključeva kojim se licenca proverava. Posle toga svaki poziv gateway-a nosi potpis njegovog privatnog ključa. Detalji su u [installation-api.md](../installation-api.md).

POS restoran: prema planu faze 2 uparivanje gateway-a ide kroz cloud-api. On traži kod od Centralnog admina servisnim tokenom, a gateway se sam aktivira. Vlasnik tada ne mora da kuca kod. U tom slučaju „Nova instalacija“ na ekranu nije potrebna. Koji put koristi prvi restoran, odlučuje tim (go-live lista, odeljak 10); to ostaje odluka tima. Cloud-api čita `CENTRAL_ADMIN_URL` i `CENTRAL_ADMIN_SERVICE_TOKEN`, gateway `CENTRAL_ADMIN_URL` i `CENTRAL_ADMIN_ROOT_KEYSET` (pročitano u POS kodu 2026-12-23, nije pokrenuto). Gateway mora da ima pinovan koreni skup ključeva u obliku `{issued_at, keys}` i produkcionu adresu Centralnog admina (go-live.md, korak 4).

Hotelski hub: vlasnik na serveru hub-a postavlja pinovan skup ključeva (`HUB_ROOT_KEYSET`, isto goli oblik `{issued_at, keys}`), servisni token uloge `hosted_service` za proizvod `hotel` i adresu Centralnog admina, pa u hub unosi kod za aktivaciju. Token se pravi na stranici proizvoda `hotel`, kartica „Servisni tokeni“, dugme „Novi token“, uz svež TOTP kod, i prikazuje se samo jednom. Nazivi su pročitani u hotelskom kodu (`HUB_CENTRAL_ADMIN_URL`, `HUB_CENTRAL_ADMIN_TOKEN`, `HUB_ROOT_KEYSET`; go-live.md, korak 9), nije pokrenuto. Kako hub prima kod, ne zna se iz ovog repoa.

Hub pita po klijentu: poziva `POST /v1/licenses/check` sa `clientId` i dobija potpisan odgovor `active`, `suspended`, `expired` ili `none`. Sva četiri su legitimni odgovori i hub ih primenjuje.

Šta ekran pokaže kad aktivacija uspe:
Značka instalacije prelazi iz „Na čekanju“ u „Aktivna“.
Poruka „Aktivacioni kod je aktivan“ nestaje.
Tabela „Licence“ dobija red sa revizijom 1, kolonama „Izdata“, „Važi do“, „Ključ“, „Status pretplate“ i „Moduli“.
„Poslednji signal“ ostaje prazan dok gateway ne pošalje prvi heartbeat. Gateway ga šalje na pet minuta, pa polje obično popuni za nekoliko minuta. U listi na kontrolnoj tabli red menja „čeka aktivaciju“ u vreme poslednjeg kontakta.

Ako ne uspe (greške vidi gateway ili hub, ne admin ekran):
Kod koji je već upotrebljen ili istekao daje 409 `activation_code_used` („Aktivacioni kod je već iskorišćen ili je istekao.“). Server namerno ne razlikuje ta dva slučaja. Pogrešno otkucan kod daje 404 `activation_code_unknown`.
Pretplata koja nije više probna ili aktivna, ili joj je period istekao, daje 409 `subscription_not_live`. Kod u tom slučaju nije potrošen i radi čim se pretplata produži.
Više od 10 pokušaja u minuti sa iste adrese daje 429 `rate_limited`.
Ako ništa od toga nije uzrok, a lokal ne vidi Centralni admin, proverite mrežu. Na lokalnoj mreži Pi-hole može blokirati domen; tada javite vlasniku mreže tačnu domenu za dozvolu.

### Gde se vidi stanje licence

Stanje licence se vidi na dva mesta. U glavnom meniju kliknite „Instalacije“ (isto dugme je na kontrolnoj tabli, u gornjem redu). Lista pokazuje sve instalacije, a može se filtrirati po statusu, proizvodu i stanju licence; klijent se bira linkom sa stranice klijenta, a „Prikaži sve klijente“ skida taj filter. Klik na naziv instalacije otvara njenu stranicu.

Na stranici instalacije kartica „Stanje licence“ pokazuje značku sa stanjem, jednu rečenicu o uzroku i datume: poslednja izdata revizija, kada je izdata, „Licenca važi do“ i „Odlaganje traje do“. Stanje računa server iz poslednje izdate licence i pretplate, istim pravilom kao program na lokalu. Značenje:

- Važi: rok licence nije prošao, program radi normalno.
- Odlaganje: rok je prošao, ali odlaganje još traje; program i dalje radi. Produžite pretplatu pre kraja odlaganja.
- Istekla: odlaganje je prošlo na proizvodu sa sigurnim režimom; program dozvoljava samo bezbedne radnje (pregled, izvoz).
- Zaključana: program odbija poslovne akcije. Uzrok je jedan od četiri: pretplata je suspendovana, pretplata je otkazana, instalacija je opozvana, ili je odlaganje prošlo na proizvodu sa zaključavanjem. Suspenzija se skida vraćanjem pretplate, istek produženjem; otkazivanje i opoziv su konačni.

Kartica pokazuje „poslednju izdatu reviziju“, ne onu koju gateway drži: server to ne zna (nalaz 9).

## 4. Produženje

### Šta se dešava samo

Licenca nije jednokratna. Licenca važi do kraja perioda pretplate ili do isteka zakupa (zadato 30 dana), šta je ranije. Dok je pretplata probna, aktivna ili „Kasni plaćanje“, server licencu sam obnavlja kad joj ostane manje od pola zakupa, tako da vlasnik tokom perioda ne mora ništa da radi. Obnova nikad ne pomera licencu dalje od kraja perioda pretplate. Uz to, svakih sat vremena gateway dobija ponovo potpisanu licencu sa istim pravima i novim vremenom izdavanja. Tabela „Licence“ to prikazuje kao „ponovo potpisano N×“ ispod vremena izdavanja, pa nije greška kad ih ima mnogo.

Vlasnik produžava kraj perioda pretplate. Kad period istekne, a niko ga ne produži, dešava se ovo:
Radnik na serveru (worker) proverava pretplate na svakih pet minuta. Pretplata kojoj je period prošao dobija status „Kasni plaćanje“.
Instalacije rade dalje tokom odlaganja (zadato 7 dana posle isteka licence).
Kad odlaganje prođe, licenca se računa kao istekla. Za proizvod sa zaključavanjem program odbija poslovne akcije. Za siguran režim dozvoljene su samo radnje koje proizvod označi kao bezbedne, na primer pregled i izvoz.
Pretplata koja je „Kasni plaćanje“ i prošla je odlaganje prelazi u „Suspendovana“.

### Produženje u ekranu

Gde: stranica pretplate (Klijenti, klijent, kartica „Pretplate“, red pretplate).

Ako je pretplata istekla, ili je suspendovana ili kasni a period joj je istekao, na vrhu forme stoji žuti okvir sa porukom razloga („Pretplata je suspendovana.“, „Pretplata kasni sa plaćanjem.“ ili „Period pretplate je istekao DD.MM.GGGG.“) i dugmetom „Produži“. Dugme „Produži“ popunjava formu: status postavlja na „Aktivna“, a „Kraj perioda“ na jedan period plana unapred, računato od danas. Proverite „Pregled prava pre čuvanja“ i kliknite „Sačuvaj“.

Ako je pretplata „Aktivna“ i period još traje, iznad forme stoji dugme „Produži za period“. Klik otvara prozor „Produženje pretplate“ sa redovima „Sada: DD.MM.GGGG.“ i „Posle: DD.MM.GGGG.“. Kraj se pomera za jedan period plana od sačuvanog kraja, a status ostaje isti. „Potvrdi produženje“ odmah čuva promenu. Ostala polja forme se ne šalju, pa nesačuvane izmene ostaju u formi.

Ako je kraj perioda u međuvremenu promenjen (drugi administrator ili drugi klik), server odbija zahtev sa 409 `period_changed`. Osvežite stranicu, pogledajte „Sada“ i ponovite. Tako se isti period ne dodaje dvaput.

Isto važi za obično „Sačuvaj“: forma šalje kraj perioda, plan i status koje je učitala, onakve kakvi su bili kad je otvorena. Ako je u međuvremenu neko drugi (drugi tab, uplata, brzo produženje, suspenzija) promenio kraj perioda, plan ili status, server ništa ne upisuje i forma prikazuje „Pretplata je u međuvremenu izmenjena. Učitajte stranicu ponovo.“ sa dugmetom „Učitaj ponovo“. Ono što ste kucali ostaje na ekranu dok ne učitate stranicu, pa ga možete pročitati i ponoviti.

Za drugačiji datum ručno promenite polje „Kraj perioda“ i kliknite „Sačuvaj“. Datum mora biti posle početka, inače piše „Kraj perioda mora biti posle početka perioda.“ Dok je pretplata suspendovana ili kasni a period joj još traje, server ne dozvoljava pomeranje kraja unapred (409 `extend_requires_active`); prvo je vratite (odeljak 5).

Šta ekran pokaže: zelena poruka „Pretplata je sačuvana.“, novi „Period“ i status „Aktivna“. Izmena se upisuje u Audit.

Posle čuvanja server stavlja događaj u red, a worker za nekoliko sekundi izdaje novu reviziju licence za svaku aktivnu instalaciju te pretplate. Proverite na stranici instalacije: u tabeli „Licence“ treba da stoji nova revizija sa kolonom „Važi do“ u budućnosti i „Status pretplate“ „Aktivna“. Ako revizije nema posle minut-dva, vlasnik u meniju „Red događaja“ vidi da li je događaj zaglavljen.

### Koliko do gateway-a

Gateway šalje heartbeat na pet minuta. Odgovor sadrži najveći broj revizije. Kad je veći od onog koji gateway drži, gateway odmah preuzima licencu sa `GET /v1/license`. Uz to proverava licencu i jednom na sat. Najgori slučaj posle čuvanja je dakle oko pet minuta plus nekoliko sekundi za worker. Gateway koji je bio zaključan otključava se pri tom prvom osvežavanju. Ti intervali dolaze iz plana faze 2 (Task 10) i ugovora API-ja; njihovu primenu u POS gateway-u nisam mogao da proverim.

Gateway bez veze sa centrom radi na poslednjoj sačuvanoj licenci do kraja njenog odlaganja. Zato produžen period ne stiže dok se veza ne vrati.

Kad gateway nema signal 30 minuta (zadata vrednost), instalacija dobija značku „Utihnula“ na ekranu Flota i na kontrolnoj tabli. To je znak da produženje možda nije stiglo jer je lokal van mreže.

## 5. Suspenzija i vraćanje

### Suspenzija

Gde: stranica pretplate, polje „Status“, izbor „Suspendovana“, pa upišite „Razlog (obavezno)“ (do 500 znakova, u jednom redu) koji se pojavi ispod polja i kliknite „Sačuvaj“. Bez razloga se suspenzija ne čuva („Unesite razlog.“). Za to nema posebnog dugmeta ni pitanja za potvrdu. Razlog se vidi na stranici Revizija kao „Razlog: …“. Ne ide u licencu ni u ono što gateway dobija, pa ga vidi samo tim koji ima pristup reviziji. Ne upisujte lične podatke koji nisu neophodni.

Šta vidi gateway: čim se status promeni, prvi sledeći heartbeat ili preuzimanje licence dobija novu reviziju sa statusom „suspended“. Za proizvod sa zaključavanjem ta licenca ima prazan spisak modula i limita. Odgovor servera je i dalje 200. Status putuje u samoj licenci, a proveravač na gateway-u zaključava pristup, pa program odbija svaki modul kao `module_not_licensed`. Za siguran režim moduli ostaju u licenci i program radi samo bezbedne radnje. Hub na sledećoj proveri dobija odgovor `suspended`.

Vreme do zaključavanja: u najgorem slučaju oko pet minuta, koliko je do sledećeg heartbeata. Gateway koji je van mreže ne vidi suspenziju dok se ne javi.

Na stranici pretplate žuta poruka kaže „Pretplata je suspendovana.“ Na stranici instalacije stoji okvir „Licenca ne važi“ sa dugmetom „Produži pretplatu“.

### Vraćanje posle suspenzije

Postoje dva načina, i oba idu kroz isti obrazac.

Ako je pretplata suspendovana (ili kasni) a period još traje, žuti okvir nudi dugme „Vrati“ i kaže: „Plaćeni period traje do DD.MM.GGGG. Vrati samo uključuje pretplatu ponovo, kraj perioda se ne menja; zatim kliknite Sačuvaj.“ Pritisnite „Vrati“, pa „Sačuvaj“. Dugme postavlja status na „Aktivna“, a kraj perioda ostaje kakav jeste. „Produži“ u tom stanju ne postoji. Isto radi i izbor „Aktivna“ u polju „Status“. Polje „Razlog (nije obavezno)“ možete popuniti, na primer „Uplata stigla“; ide samo u reviziju.

Vraćanje i produženje su dva odvojena koraka. Ako treba i jedno i drugo, prvo vratite i sačuvajte, pa tek onda pritisnite „Produži za period“. Server odbija pomeranje kraja unapred dok je pretplata suspendovana ili kasni a period joj još traje (409 `extend_requires_active`).

Ako je pretplata suspendovana jer je istekla i niko nije platio, pritisnite „Produži“, proverite pregled prava i kliknite „Sačuvaj“.

Posle čuvanja nova licenca stiže istim putem kao pri produženju: worker izdaje reviziju za nekoliko sekundi, a gateway je uzima na sledećem heartbeatu. Pretplata koju je suspendovao sam server posle isteka vraća se istim dugmetom.

### Otkazivanje je konačno

Gde: polje „Status“, izbor „Otkazana“. Opcija se nudi samo za već napravljenu pretplatu. Upišite „Razlog (obavezno)“; bez njega se otkazivanje ne šalje. Razlog se vidi na stranici Revizija i ne ide u licencu. Aplikacija pita „Otkazivanje pretplate: Otkazana pretplata se više ne može menjati. Da li ste sigurni?“ i dugme „Otkaži pretplatu“.

Otkazana pretplata se ne može menjati, ni produžiti ni vratiti. Forma tada piše „Otkazana pretplata je samo za čitanje.“ Ako klijent opet treba licencu, pravi se nova pretplata (odeljak 2a) i nova instalacija sa novim kodom. Stara instalacija ostaje sa otkazanom licencom i ne budi se. Hub za otkazanu pretplatu dobija odgovor `none`, isti kao za klijenta koji nikad nije bio pretplaćen.

### Opoziv instalacije je konačan

Gde: stranica instalacije, dugme „Opozovi“. Vide ga uloge Vlasnik i Podrška.

Postupak ima dva koraka. Prvi prozor se zove „Opoziv instalacije“ i kaže „Opozvana instalacija više ne dobija licence i ne može se vratiti. Razlog se upisuje u evidenciju.“ Upišite „Razlog opoziva“ (1 do 500 znakova) i kliknite „Nastavi“. Drugi prozor „Potvrda opoziva instalacije“ traži „Kod iz aplikacije za autentifikaciju“; unesite šest cifara i kliknite „Potvrdi“.

Šta ekran pokaže: poruka „Instalacija je opozvana.“, značka „Opozvana“. Dugmad „Opozovi“ i „Promeni kanal“ nestaju.

Šta vidi gateway: sledeći signed poziv (heartbeat ili licenca) dobija 403 `installation_revoked`, i to je jedini slučaj kad se zahtev odbija. Gateway tada prikazuje zaključavanje „opozvana instalacija“ (INSTALLATION_REVOKED prema planu; poruka na kasi nepotvrđena). Obnove nema: ne postoji način da se opozvana instalacija vrati, pa ni promena statusa pretplate je ne budi. Za novu instalaciju pravi se nova sa novim kodom. Opoziv oslobađa mesto u limitu instalacija.

Opoziv instalacije „Na čekanju“ je dozvoljen i istovremeno poništava njen kod za aktivaciju.

## 6. Česte greške i šta znače

Greške u admin ekranu pišu poruku servera, tačno kako je stigla. Greške gateway-a i hub-a vidi osoba na lokalu, ali vlasnik ih tumači po ovoj tabeli.

| Šta se vidi | Šta znači | Šta uraditi |
| --- | --- | --- |
| 401 `request_unauthenticated` | Gateway se nije pokazao kao poznata aktivna instalacija. Server namerno daje isti odgovor za sve uzroke. Najčešći je sat uređaja koji se razlikuje za više od 5 minuta od servera. Ostali uzroci: instalacija je još „Na čekanju“ ili ne postoji, potpis ne odgovara, isti jednokratni broj poslat dvaput. | Namestiti tačno vreme na uređaju (sinhronizacija sata). Proveriti da instalacija na ekranu piše „Aktivna“. Ako i dalje ne ide, tim čita razlog u logu servera. |
| 403 `installation_revoked` | Instalacija je opozvana. Odgovor stiže samo na zahtev sa ispravnim potpisom. | Konačno. Napraviti novu instalaciju i novi kod (odeljak 5). |
| 404 `client_not_found` („Klijent nije pronađen.“) | Klijent sa tim identifikatorom ne postoji, ili pripada samo drugom proizvodu. Na ekranu je to poruka „Klijent nije pronađen.“ kad se otvori pogrešan link. Servis POS-a ili hotela je dobija kad traži instalaciju za klijenta koji nema pretplatu na njegov proizvod. | Proveriti identifikator klijenta u listi Klijenti. Proveriti da klijent ima pretplatu na pravi proizvod. |
| 409 `subscription_cancelled` („Otkazana pretplata se ne može menjati.“) | Pretplata je otkazana, što je konačno. | Napraviti novu pretplatu i instalaciju. |
| 409 `subscription_not_live` | Pretplata nije probna ni aktivna, ili joj je period istekao, makar status još piše „Aktivna“. Nova instalacija i aktivacija se odbijaju bez odlaganja. Kod nije potrošen. | Produžiti ili vratiti pretplatu (odeljci 4 i 5), pa ponoviti. Isti kod radi. |
| 409 `activation_code_used` („Aktivacioni kod je već iskorišćen ili je istekao.“) | Kod je upotrebljen ili mu je prošlo 72 sata. Server ne kaže koje od to dvoje. | Ako je instalacija već „Aktivna“, nema šta da se radi. Ako je ostala „Na čekanju“, opozvati je i napraviti novu. |
| 404 `activation_code_unknown` („Aktivacioni kod nije pronađen.“) | Kod ne postoji, najčešće je pogrešno prepisan. | Prepisati kod ponovo, karakter po karakter. Ako ne ide, napraviti novu instalaciju. |
| 409 `installation_limit` | Pretplata ima onoliko instalacija koliko limit dozvoljava. | Opozvati nepotrebnu instalaciju ili povećati limit „Instalacije“ na pretplati. |
| 409 `subscription_exists` („Klijent već ima aktivnu pretplatu za ovaj proizvod.“) | Klijent ima neotkazanu pretplatu na isti proizvod. | Izmeniti postojeću pretplatu. |
| 401 `totp_required` („Potreban je važeći TOTP kod (zaglavlje X-TOTP).“) | Kod je pogrešan, istekao ili već iskorišćen. | Sačekati sledeći kod iz aplikacije i uneti ga ponovo. Prozor ostaje otvoren. |
| 403 „Nemate dozvolu“ | Uloga ne pokriva taj ekran ili radnju. | Obratiti se vlasniku. |
| 429 `rate_limited` | Previše zahteva u minuti. | Sačekati minut. |

Heartbeat i preuzimanje licence odgovaraju sa 200 i za suspendovanu, otkazanu ili isteklu pretplatu. Zaključavanje stiže kao licenca bez modula. Kad mreža radi, a program je zaključan, prvo pogledajte status pretplate.

## Nalazi: šta ekran ne može

Ovo su rupe između postupka iz ovog vodiča i onoga što ekran danas nudi. Nijedna nije popravljena ovim PR-om. Svaka ima putanju u kodu i rutu API-ja koja već postoji, da tim odluči šta dodati.

1. Aktivacioni kod se ne može ponovo prikazati ni obnoviti. Kod živi samo u stanju prozora (`apps/admin-web/components/InstallationCreateDialog.tsx:36-53`) i briše se pri zatvaranju (`apps/admin-web/components/OneTimeSecret.tsx:41-56`). Stranica instalacije samo javlja „Aktivacioni kod je aktivan“ (`apps/admin-web/app/(dashboard)/installations/[id]/page.tsx:118-122`). API ima samo `POST /admin/v1/subscriptions/:subscriptionId/installations` (`apps/admin-api/src/installations/installations.controller.ts:14-18`), koji svaki put pravi novu instalaciju. Izgubljen ili istekao kod se zameni tako što se instalacija „Na čekanju“ opozove (`installations.controller.ts:27-33`, a servis poništava kod u `apps/admin-api/src/installations/installations.service.ts:317-323`) i napravi nova. Dok je ne opozovete, ona drži mesto u limitu (`installations.service.ts:112-117`).

2. ~~Nema brzog produženja za pretplatu koja je u redu.~~ Rešeno: aktivna pretplata kojoj period traje ima dugme „Produži za period“ sa prozorom „Sada“ i „Posle“, a server odbija ponovljen klik sa 409 `period_changed` (vidi odeljak 4, „Produženje u ekranu“).

3. ~~„Produži“ na suspendovanoj pretplati kojoj period još traje dodaje ceo period.~~ Rešeno: u tom stanju ekran nudi „Vrati“, koje samo vraća status i ne dira kraj perioda. Server odbija pomeranje kraja unapred dok je pretplata suspendovana ili kasni a period traje (409 `extend_requires_active`). Vraćanje i produženje su dva koraka (vidi odeljak 5, „Vraćanje posle suspenzije“).

4. ~~Ekran ne kaže u kom je stanju licenca.~~ Rešeno: stranica instalacije ima karticu „Stanje licence“ (vidi „Gde se vidi stanje licence“ iznad). Ostaje samo to što server ne zna koju reviziju gateway drži, vidi nalaz 9.

5. ~~Nema liste svih instalacija.~~ Rešeno: meni „Instalacije“ otvara listu sa filterima (vidi „Gde se vidi stanje licence“ iznad).

6. Opoziv se ne može poništiti. Ekran nudi samo „Opozovi“ (`installations/[id]/page.tsx:88-92`) i prozor to otvoreno kaže (`apps/admin-web/components/RevokeDialog.tsx:16-21`). U API-ju nema rute za vraćanje: kontroler ima samo `POST /admin/v1/installations/:id/revoke` (`installations.controller.ts:27-33`). Isto kaže matrica stanja (license-state-matrix.md, red „installation revoked“).

7. Nema pregleda ni opoziva pozivnica za vlasnika lokala. Ekran izdaje samo novu, koja poništava prethodnu (`apps/admin-web/components/OwnerInviteDialog.tsx:20-37`). Ruta je jedna: `POST /admin/v1/subscriptions/:subscriptionId/owner-invite` (`apps/admin-api/src/subscriptions/owner-invite.controller.ts:14-16`). Isto je otvorena stavka 3 u owner-daily-flow.md.

8. ~~Suspenzija, vraćanje i otkazivanje nemaju polje za razlog.~~ Rešeno: forma pretplate traži razlog kad se promeni status (obavezan pri suspendovanju i otkazivanju, opcion pri vraćanju), a stranica Revizija ga pokazuje kao „Razlog: …“ (vidi odeljke „Suspenzija“ i „Otkazivanje je konačno“ iznad). Razlog ne ide u licencu ni u ono što gateway dobija.

9. Vlasnik ne može na ekranu da potvrdi da je nova licenca stigla do gateway-a. Panel „Zdravlje“ (`apps/admin-web/components/HeartbeatPanel.tsx`) pokazuje verziju, backup i dostupnost. Heartbeat ne nosi reviziju licence koju instalacija drži (`docs/installation-api.md`, tabela polja heartbeata), pa server to i ne zna. Jedini nagoveštaj je upozorenje „Ističe zakup“ na ekranu Flota. Rute koje postoje: `GET /admin/v1/fleet/:installationId` i `GET /admin/v1/installations/:id/heartbeats` (`apps/admin-api/src/fleet/fleet.controller.ts:18` i `:24`).

Predlozi za nalaze 1, 6 i 9, sa pretnjama, opcijama i tabelom odluka: [proposals/ekran-nalazi-1-6-9.md](../proposals/ekran-nalazi-1-6-9.md).

## Šta nije proveravano

Ekrani nisu pokretani, a snimci nisu pravljeni, jer je disk zakrčen i CI na GitHub-u je dokaz da kod radi. Nazivi dugmadi i polja su čitani iz izvornog koda.

Nije proveren ni POS gateway ni hotelski hub: ritam od pet minuta i jednog sata, poruka zaključavanja na kasi, način na koji se kod unosi u hub, (nazivi promenljivih su sada pročitani u kodu, vidi go-live.md). Ostalo dolazi iz plana faze 2, ugovora API-ja i go-live.md, gde je isto označeno kao nepotvrđeno.

Nije proveravano ni ponašanje workera i servera na živom okruženju: „nekoliko sekundi“ za novu reviziju je iz owner-daily-flow.md, a petominutni ciklus provere isteka iz `apps/admin-worker/src/jobs.ts:34`.

Srodni dokumenti: [owner-daily-flow.md](../owner-daily-flow.md) sa snimcima, [go-live.md](../go-live.md), koraci 6, 7 i 9, [runbooks/hotel-license-renewal.md](../runbooks/hotel-license-renewal.md), [license-state-matrix.md](../license-state-matrix.md) i [installation-api.md](../installation-api.md).
