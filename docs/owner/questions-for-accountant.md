# Pitanja za računovođu

Trinaest pitanja za razgovor sa računovođom (pitanja 9 do 11 dolaze od hotelskog sistema, 12 i 13 od POS-a i hotela zajedno). Pod „Šta sistem radi do odgovora“ stoji današnje ponašanje (iz `docs/billing.md` i `docs/credit-notes.md`). Ništa ovde nije pravni savet, sve su pitanja.

## 1. Gotovinske uplate u evrima
**Pitanje:** Smemo li da evidentiramo gotovinu primljenu u evrima, i po kom kursu i za koji datum se preračunava u dinare?
**Zašto pitamo:** Fakture su samo u dinarima, a klijent može doneti evre.
**Šta sistem radi do odgovora:** Prekidač `BILLING_EUR_CASH` je isključen, pa se uplata u evrima odbija. Kad se uključi, upisuje se iznos u evrima i srednji kurs NBS, a sistem računa dinare i knjiži ih.
**Odgovor:**

## 2. Automatsko izdavanje faktura
**Pitanje:** Sme li sistem sam da izda fakturu bez našeg pregleda, ako je rok 15. u mesecu pre isteka (pretplata ističe 1. narednog meseca) i brojevi idu bez rupa?
**Zašto pitamo:** Broj iz niza se ne može vratiti, a prvo pokretanje izda sve odjednom (do 100 faktura).
**Šta sistem radi do odgovora:** `BILLING_AUTO_INVOICE` je isključen. Fakture se prave ručno. Kad se uključi, izdaje se od 15. (`BILLING_ISSUE_DAY`), a broj je `GGGG-NNNNN` bez rupa.
**Odgovor:**

## 3. SEF (elektronske fakture)
**Pitanje:** Da li je SEF obavezan za naše klijente, od kog datuma, i kako se knjiži knjižno odobrenje posle fakture poslate u SEF?
**Zašto pitamo:** Od toga zavisi da li fakture bez PIB-a uopšte idu u SEF i kako ispravljamo grešku.
**Šta sistem radi do odgovora:** `BILLING_SEF_MODE` je `off` i ništa se ne šalje. Stvarni SEF adapter ne postoji. Poslata faktura se ne stornira, ispravlja se knjižnim odobrenjem (broj `GGGG-KNNNNN`).
**Odgovor:**

## 4. Podaci prodavca
**Pitanje:** Koji su tačni pravni naziv, PIB, matični broj, adresa i tekući račun koji idu na fakturu, i jesmo li u sistemu PDV-a?
**Zašto pitamo:** Ovi podaci nisu upisani, a bez njih faktura ne može da se izda.
**Šta sistem radi do odgovora:** Promenljive `BILLING_SELLER_NAME`, `BILLING_SELLER_PIB`, `BILLING_SELLER_MB`, `BILLING_SELLER_ADDRESS`, `BILLING_SELLER_ACCOUNT` su prazne i izdavanje se odbija. Status PDV-a je `BILLING_SELLER_VAT_STATUS` (`payer` ili `non_payer`).
**Odgovor:**

## 5. PDV
**Pitanje:** Koja stopa PDV-a važi za pretplatu, kako glasi napomena ako nismo obveznik, i kako se PDV deli na knjižnom odobrenju?
**Zašto pitamo:** Stopa i napomena se štampaju na fakturi i ne mogu se menjati posle izdavanja.
**Šta sistem radi do odgovora:** Stopa je 20 % (`BILLING_VAT_RATE_BP`). Ako nismo obveznik, PDV je 0 i traži se tekst u `BILLING_VAT_NOTE`. Knjižno odobrenje deli osnovicu i PDV srazmerno iznosu, a poslednje uzima tačan ostatak.
**Odgovor:**

## 6. Poziv na broj i šifra plaćanja
**Pitanje:** Da li poziv na broj vezan za klijenta (model 97) i šifra plaćanja 221 za sve klijente, sa PIB-om i bez njega, ispunjavaju pravila za uplatnicu?
**Zašto pitamo:** Banka može da odbije uplatu sa pogrešnom šifrom ili pozivom, a izdata faktura čuva ono što je štampano.
**Šta sistem radi do odgovora:** Poziv na broj je 97 + kontrolni broj + 6 cifara klijenta + broj fakture. Šifra je 221 (`BILLING_PAYMENT_CODE`), ista za sve, označena kao predlog.
**Odgovor:**

## 7. Preplata klijenta
**Pitanje:** Ako klijent uplati više od fakture, smemo li ceo višak da vodimo kao kredit i ručno ga rasporedimo na sledeću fakturu?
**Zašto pitamo:** Treba znati da li je to avans, obaveza ili nešto treće.
**Šta sistem radi do odgovora:** Ceo višak ostaje kao neraspoređen kredit na klijentu. Operater ga raspoređuje ručno, ništa se ne raspoređuje automatski.
**Odgovor:**

## 8. Dugovanja i opomene
**Pitanje:** Sme li sistem sam da šalje klijentima podsetnike o dospelim fakturama mejlom, i koliko puta i kojim tekstom?
**Zašto pitamo:** Opomena može imati pravnu težinu i ne želimo da šaljemo nešto što ne treba.
**Šta sistem radi do odgovora:** `MAIL_PROVIDER` je `noop`, pa se ništa ne šalje. Kad se uključi, šalju se najviše 3 podsetnika po fakturi, na 7 dana, kratkim tekstom „Podsetnik: faktura <broj>“.
**Odgovor:**

## 9. Hotel: fiskalni račun pri odjavi gosta
**Pitanje:** Sme li hotel da odjavi gosta i zatvori folio pre nego što PFR izda fiskalni račun, ako se račun trajno čuva u redu i izda čim uređaj proradi, uz upozorenje recepciji? Šta je zakonski rok za izdavanje posle kvara uređaja?
**Zašto pitamo:** Fiskalni račun se izdaje u trenutku naplate. Vlasnik je izabrao „meku“ odjavu, ali je to pravno osetljivo i nije provereno.
**Šta sistem radi do odgovora:** (predlog) Odjava prolazi, folio se zatvara, a konačni račun ostaje u trajnom redu sa statusom „račun čeka“ na recepciji. Zatvaranje poslovnog dana se odbija dok postoji neizdat račun. Izlaz je ručna akcija fiscal.resolve (vlasnik, razlog obavezan, revizija).
**Odgovor:**

## 10. Hotel: avans, taksa i PDV na računu za boravak
**Pitanje:** Kako se avans iskazuje i zatvara na konačnom računu (više avansa uz jedan referentni broj, razlika kad je avans veći od računa)? Ide li boravišna taksa kao posebna stavka sa sopstvenom oznakom ili van računa? Koje PDV stope i oznake važe za smeštaj, doručak i pansion?
**Zašto pitamo:** Od toga zavisi kako se pišu konačni račun i storno.
**Šta sistem radi do odgovora:** Uplata se evidentira i avansni račun ide u red; konačni račun sa avansima i taksa se ne pišu; stopa bez oznake znači da se fiskalni račun ne izdaje.
**Odgovor:**

## 11. Hotel: razlika PDV-a u izveštaju i storno neparnog iznosa
**Pitanje:** Sme li izveštaj PDV-a da se razlikuje do 1 minor (para) po grupi od zbira izdatih dokumenata, i kako se zaokružuje PDV na storno neparnog iznosa (npr. -3 minor pri 20%, tačno -0,5)?
**Zašto pitamo:** Dokument zaokružuje PDV jednom po stopi na zbiru svojih linija, a izveštaj po grupi (dan, jedinica, vrsta, stopa), pa se zbirovi mogu razlikovati za 1 minor. Storno dodatno zavisi od pravila zaokruživanja negativnog polovinskog iznosa.
**Šta sistem radi do odgovora:** Izveštaj prikazuje PDV po grupi i dozvoljava razliku do 1 minor prema zbiru izdatih dokumenata; kad hotelski fiskalni dokumenti postanu izvor, PDV se računa po dokumentu. Storno neparnog iznosa deli se kao ogledalo apsolutne vrednosti (zaokruživanje od nule).
**Odgovor:**

## 12. Dva PDV modela: POS i hotel
**Pitanje:** Restoranska kasa (POS) računa PDV kao neto cenu plus porez po stavci porudžbine, a hotel izvlači PDV iz bruto iznosa (20/120). Poklapa li se fiskalni račun sa PFR-om u oba modela, do na paru? Koji se model koristi za storno: onaj iz originalnog računa ili jedan zajednički?
**Zašto pitamo:** Dva sistema istu stopu zaokružuju različito, pa račun u našem sistemu i račun koji PFR potvrdi mogu da se razlikuju za 1 minor. Kod storna se ta razlika ponavlja.
**Šta sistem radi do odgovora:** Svaki sistem koristi svoj model i prikazuje iznos koji PFR vrati kao merodavan. Storno se računa istim modelom kao originalni račun.
**Odgovor:**

## 13. Prodaja bez fiskalnog računa kad kasa ne zna da li je izdat
**Pitanje:** Kad kasa u režimu "optional" javi "Ne znamo da li je izdat" (PFR nije odgovorio na vreme), sme li prodaja da se završi bez fiskalnog računa i kako se takav promet evidentira? Šta je potrebno da se kasnije utvrdi da li je račun izdat?
**Zašto pitamo:** Ako PFR zaista izda račun, a kasa ga ne vidi, može doći do duplog računa ili do prometa bez računa.
**Šta sistem radi do odgovora:** Prodaja ostaje otvorena sa statusom "fiskalni račun nepotvrđen", ručno razrešavanje dobija vlasnik uz obavezan razlog i revizijski zapis. Dok je bar jedan takav račun otvoren, dnevni izveštaj se ne zatvara.
**Odgovor:**
