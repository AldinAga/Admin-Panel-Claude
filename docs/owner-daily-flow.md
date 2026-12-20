# Svakodnevni tok vlasnika: od novog klijenta do produžene licence

Ovaj dokument prati ceo put jednog klijenta kroz Centralni admin, korak po korak, onako kako ga prolazi vlasnik. Isti put izvodi automatski test `apps/admin-web/e2e/owner-daily-flow.spec.ts` (pravi admin-api, pravi worker, pravi veb; bez Telegrama, pošte i NAS-a). Snimci ekrana nastaju u tom testu, u svetloj i tamnoj temi, širine 1280, sa izmišljenim podacima (restoran „Restoran Test Dorćol“). Lozinke, TOTP kodovi, aktivacioni kodovi, pozivnice i tokeni na slikama su prekriveni sivim poljem i nigde nisu upisani u ovaj dokument.

Snimci su u `docs/assets/uputstvo-licence/`. Ime fajla je `redni broj-korak-tema.png`, na primer `04-pretplata-moduli-dark.png`.

## Ko šta vidi

Vlasnik vidi sve ekrane ispod. Drugi operater vidi samo ono što mu uloga dozvoljava:

- bez prava za pretplate nema dugmeta „Produži“, nema „Pozivnica za vlasnika“, a forma pretplate je samo za čitanje;
- bez prava za instalacije nema liste instalacija na pretplati;
- bez prava za proizvode i planove nema dugmadi „Novi plan“ i „Novi token“.

Ako ekran uopšte nije dostupan, stranica piše „Nemate dozvolu“ i kome da se obrati, umesto da izgleda kao prazna lista.

## Tok

### 1. Prijava
Adresa, lozinka i šestocifreni kod iz aplikacije za autentifikaciju. Isti kod se ne može iskoristiti dvaput, pa za svaku osetljivu radnju (novi token, pozivnica) treba sačekati sledeći kod.
Snimak: `01-prijava`.

### 2. Proizvod, katalog i plan (jednom po proizvodu)
Proizvod ima ključ, režim isteka, zakup i odlaganje. Katalog modula i limita dolazi iz manifesta koji proizvod objavljuje servisnim tokenom (uloga „Izdavač proizvoda“). Plan bira module i limite iz kataloga i ima cenu.

Prazna stanja, kako ih sada piše aplikacija:
- bez manifesta: „Manifest još nije objavljen“ uz objašnjenje da ga objavljuje proizvod servisnim tokenom i gde se token pravi;
- bez planova: „Proizvod nema planova“ uz uputstvo da se plan pravi dugmetom „Novi plan“ i da bez njega klijent ne može dobiti pretplatu.

Režim isteka ima objašnjenje i u formi i na stranici proizvoda:
- **Zaključavanje (hard-lock):** kad licenca istekne i prođe odlaganje, program odbija poslovne akcije. Skida se produžavanjem pretplate. Nova licenca otključava program pri sledećem osvežavanju.
- **Siguran režim:** posle isteka program dozvoljava samo radnje koje proizvod izričito označi kao bezbedne (na primer pregled i izvoz). Skida se istim produžavanjem.

Snimak: `02-proizvod-prazna-stanja`.

### 3. Novi klijent
Klijenti, „Novi klijent“, naziv i po želji pravni podaci. Na stranici novog klijenta piše „Klijent nema pretplata“ i koje dugme sledi („Nova pretplata“). Ako izabrani proizvod nema nijedan aktivan plan, nova pretplata ne nudi praznu formu nego objašnjenje i vezu na stranicu proizvoda.
Snimak: `03-novi-klijent`.

### 4. Pretplata na plan, moduli i limiti
Nova pretplata: proizvod, plan, status, početak i kraj perioda. Kraj perioda se sam predlaže prema periodu plana. Prekidačima se uključuju dodatni moduli ili isključuju moduli plana, a limiti se menjaju upisom broja ili „Neograničeno“; prazno polje znači da važi limit plana, i pored polja piše koji je to broj.

Pre čuvanja panel „Pregled prava“ pokazuje šta se menja: dodati i uklonjeni moduli, promenjeni limiti i broj pogođenih instalacija. Ako izmena nije dozvoljena (na primer modul koji zavisi od isključenog), panel kaže zašto i „Sačuvaj“ je isključen.
Snimak: `04-pretplata-moduli`.

### 5. Izdavanje licence
Na pretplati „Nova instalacija“ daje aktivacioni kod, koji se prikazuje samo jednom. Kod se unosi u program na lokaciji klijenta. Dok se to ne desi, stranica instalacije piše „Instalacija još nema izdatih licenci“. Posle aktivacije u tabeli „Licence“ stiže revizija 1 sa modulima, statusom pretplate i rokom „Važi do“.
Snimak: `05-licenca-izdata`.

### 6. Produženje
Za pretplatu koja je u redu, produženje je izmena polja „Kraj perioda“ i „Sačuvaj“. Svaka sačuvana izmena pretplate daje novu reviziju licence nekoliko sekundi kasnije (worker obrađuje red).
Snimci: `06-produzenje`, `06-produzenje-licenca`.

### 7. Hard-lock (suspendovana pretplata)
Kad je pretplata suspendovana (ručno, ili je tako postavi provera isteka u workeru), nova revizija licence nosi status „Suspendovana“ i program je tretira kao isteklu. Šta vlasnik vidi:
- na pretplati žuta poruka „Pretplata je suspendovana“ sa objašnjenjem režima isteka i dugmetom **Produži**;
- na instalaciji poruka „Licenca ne važi“ sa dugmetom **Produži pretplatu** koje vodi na pretplatu. Ako je pretplata otkazana, umesto toga stoji veza na klijenta, jer otkazana pretplata se ne menja i treba napraviti novu.
Snimci: `07-hard-lock-pretplata`, `07-hard-lock-instalacija`.

### 8. Skidanje hard-locka
Dugme **Produži** postavlja status na „Aktivna“ i kraj perioda na jedan period plana unapred (od danas, ili od postojećeg kraja ako je još ispred nas). Vlasnik proveri „Pregled prava“ i klikne „Sačuvaj“. Stiže nova revizija sa statusom „Aktivna“ i poruka „Licenca ne važi“ nestaje.
Snimak: `08-licenca-ponovo-vazi`.

### 9. Pozivnica za vlasnika lokala
Na pretplati, kartica „Vlasnik lokala“, „Pozivnica za vlasnika“. Unosi se adresa vlasnika (pogrešan oblik odmah daje „Unesite ispravnu email adresu.“ bez trošenja koda), zatim TOTP kod. Pozivnica se prikazuje jednom, važi 72 sata, može se iskoristiti samo jednom, a nova pozivnica poništava prethodnu; sve to piše u prozoru.
Snimci: `09-pozivnica-adresa`, `09-pozivnica-kod` (kod je prekriven).

### 10. Istekla licenca
Kad je period pretplate prošao, pretplata na vrhu piše „Period pretplate je istekao <datum>“ (ili „Pretplata kasni sa plaćanjem“ kad je provera isteka već promenila status), a instalacija „Licenca ne važi“ sa dugmetom „Produži pretplatu“. Dalje je isto kao u koraku 8.
Snimci: `10-istekla-licenca-pretplata`, `10-istekla-licenca-instalacija`.

## Ćorsokaci nađeni u prolasku

Popravljeni (pokriveni testom):
1. Istekla ili suspendovana pretplata nije pokazivala šta da se radi. Sada ima poruku i dugme „Produži“ (`SubscriptionForm`).
2. Stranica instalacije sa licencom koja ne važi nije imala sledeći korak. Sada ima poruku i vezu „Produži pretplatu“.
3. „Režim isteka“ („Zaključavanje“) nije bio objašnjen nigde. Sada ima tekst u formi i na stranici proizvoda.
4. Prazan katalog („Manifest još nije objavljen“) nije govorio šta uraditi. Sada govori.
5. Proizvod bez planova i nova pretplata bez aktivnog plana davali su praznu formu. Sada daju objašnjenje i vezu.
6. Klijent bez pretplata nije pominjao dugme „Nova pretplata“. Sada ga pominje.

Otvorene stavke (veće od sitne popravke):
1. Licenca čiji je zakup istekao, a pretplata je u redu (instalacija dugo nije bila na mreži), nema posebnu poruku u adminu; poruka postoji samo kad je problem u pretplati. Potrebno je odlučiti šta admin treba da pokaže (na primer „nema osvežavanja od ...“).
2. Režim isteka je podešavanje proizvoda; ne može se menjati po pretplati ili instalaciji. Ako vlasnik želi izuzetak za jednog klijenta, to je promena modela podataka.
3. Admin nema pregled aktivnih pozivnica za vlasnike (ko je pozvan, da li je iskorišćena, opoziv bez nove pozivnice). Postoji samo izdavanje nove, koje poništava staru.
4. „Produži“ se nudi samo kad je pretplata istekla. Rano produženje je ručna izmena datuma. Brz „Produži za period“ i za pretplate koje su u redu bio bi mala dopuna, ali menja izgled stranice pa čeka odluku vlasnika.
5. Status pretplate menja provera isteka u workeru, na svakih pet minuta. Do tada pretplata sa prošlim periodom može još pisati "Aktivna". Poruka "Period pretplate je istekao" to pokriva, ali sam status kasni do pet minuta.
6. Snimci ne prikazuju prozore za unos TOTP koda (namerno, jer bi pokazivali polje sa kodom).

## Kako se test pokreće

`pnpm test:e2e` pokreće ceo paket, uključujući ovaj tok (traje oko jedan i po minut, uz čekanje sledećeg TOTP koraka). Snimci idu u `E2E_SHOTS=<folder>` kad je postavljen, a inače u izlazni folder testa. Za osvežavanje slika u dokumentaciji: postaviti `E2E_SHOTS=docs/assets/uputstvo-licence` i pokrenuti samo `e2e/owner-daily-flow.spec.ts`.
