# Pitanja za knjigovođu: fakturisanje pretplate

Pripremamo izdavanje faktura za pretplatu na naš softver. Pre nego što uključimo slanje faktura državnom sistemu i prijem gotovine u evrima, treba nam vaš odgovor na šest pitanja. Odgovore upišite ispod svakog pitanja ili nam ih pošaljite mejlom.

Šta već znamo. Pretplate i fakture izdajemo samo u dinarima. Klijent plaća uplatom na račun ili gotovinom. Brojevi faktura idu redom u obliku 2026-00001.

Datum: ____________________   Knjigovođa: ____________________

## 1. PDV i e-fakture

Da li je naša firma u sistemu PDV-a? Da li smo u obavezi da fakture drugim firmama izdajemo preko SEF-a (e-fakture), ili to možemo da biramo? Ako nismo u sistemu PDV-a, koji tekst treba da stoji na fakturi?

Zašto pitamo: od toga zavisi da li fakture šaljemo na SEF, da li obračunavamo PDV i šta piše na fakturi.

Naš predlog: program podržava obe varijante (obveznik i neobveznik PDV-a, SEF uključen ili isključen) i biramo je podešavanjem. SEF šaljemo samo pravnim licima sa PIB-om.

Odgovor:

&nbsp;

&nbsp;

## 2. Gotovina u evrima za fakturu u dinarima

Da li možemo da primimo gotovinu u evrima od domaćeg klijenta za fakturu izdatu u dinarima? Po kom kursu se preračunava (srednji kurs NBS na koji dan)? Koji dokument izdajemo za tu uplatu: fiskalni račun, priznanicu ili nešto drugo?

Zašto pitamo: dok ne dobijemo odgovor, ne puštamo prijem gotovine u evrima u rad, jer ne znamo da li je to dozvoljeno i kako se knjiži.

Naš predlog: gotovinu u evrima samo evidentiramo, bez fiskalizacije u našem programu. Operater upisuje srednji kurs NBS, a uplata se knjiži na dinarsku fakturu u dinarskom iznosu, zaokruženom na paru naviše.

Odgovor:

&nbsp;

&nbsp;

## 3. Ispravka fakture koja je već na SEF-u

Kada je faktura već poslata na SEF i u njoj je greška, kako je ispravljamo: knjižnim odobrenjem ili storniranjem na SEF-u? Da li je razlika u zavisnosti od toga da li je kupac već prihvatio fakturu?

Zašto pitamo: faktura na SEF-u se ne briše, pa moramo da znamo koji postupak da ugradimo u program.

Naš predlog: knjižno odobrenje kao poseban dokument, sa sopstvenim brojevima i pozivom na originalnu fakturu.

Odgovor:

&nbsp;

&nbsp;

## 4. Šifra plaćanja na nalogu i QR kodu

Koju šifru plaćanja (šifra plaćanja) upisujemo na nalog za uplatu i u IPS QR kod, kada pravno lice plaća pretplatu na softver? Znamo da su šifre 189 i 289 za fizička lica. Da li za firme ide 121, 221 ili neka druga?

Zašto pitamo: bez ispravne šifre banka klijenta može da odbije nalog ili da ga pogrešno razvrsta.

Naš predlog: za sada upisujemo 221, ali to nismo potvrdili. Šifra je podešavanje i menjamo je čim nam odgovorite. Poziv na broj pravimo po klijentu (model 97, broj klijenta i redni broj fakture).

Odgovor:

&nbsp;

&nbsp;

## 5. Brojevi faktura i rok za izdavanje

Da li brojevi faktura smeju da imaju rupe? Mi koristimo oblik 2026-00001, svake godine ispočetka, i stornirana faktura zadržava svoj broj. Koliko dana nakon početka usluge ili obračunskog perioda najkasnije moramo da izdamo fakturu?

Zašto pitamo: program izdaje fakture unapred i unosi rok u pravila, pa nam treba tačan rok i potvrda da je naše brojanje u redu.

Naš predlog: brojevi bez rupa. Fakturu za period koji počinje prvog u narednom mesecu izdajemo 15. u tekućem mesecu.

Odgovor:

&nbsp;

&nbsp;

## 6. Podela računa po stavkama u ugostiteljskoj kasi

Kada gosti za istim stolom dele račun, da li za sto izdajemo JEDAN fiskalni račun sa više načina plaćanja (na primer gotovina i kartica), ili poseban fiskalni račun za svakog gosta? Šta radimo kada gost plaća samo deo jedne stavke (na primer trećinu jedne pice)? Kako fiskalizujemo bakšiš?

Zašto pitamo: ovo se tiče naše ugostiteljske kase, ne fakturisanja pretplate. Danas kasa izdaje jedan fiskalni račun za ceo sto, sa svim načinima plaćanja na njemu. Deo računa gost plaća iznosom, a ne po stavkama. Poseban račun za svakog gosta menja numeraciju računa, PDV po stavci, pozive fiskalnom uređaju i postupak refundacije.

Naš predlog (predlog, ne pravno tumačenje): zadržavamo jedan fiskalni račun po stolu sa više načina plaćanja, osim ako kažete da je poseban račun za svakog gosta obavezan. Delimično plaćanje stavke dozvoljavamo kao razlomak te stavke samo ako je to dozvoljeno. Bakšiš vodimo van fiskalnog računa, kao posebnu nefiskalnu stavku, samo ako potvrdite da on nije promet.

Odgovor:

&nbsp;

&nbsp;
