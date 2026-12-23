# Spoljni nadzor: ko javlja kad padne i sam alarm

Za vlasnika. Telegram upozorenja ([telegram-alert-bot.md](telegram-alert-bot.md)) rade unutar sistema: alarm "worker ćuti" živi u API-ju, a ostali (utihnula instalacija, zaglavljen outbox, istek) u workeru. Ako padnu oba procesa, baza ili ceo NAS, niko nikoga ne obaveštava. Zato postoje dva spoljna monitora koje drži usluga van našeg servera.

Tim ne pravi nalog ni monitore. Ti otvoriš nalog kod usluge po izboru (ovde je primer u stilu healthchecks.io i bilo kog uptime servisa) i pošalješ nam samo da je gotovo. Adrese za ping su tajne: lepe se samo u `app.env` na serveru (mod 600), ne u git, čet, mejl ni snimak ekrana. Bilo ko sa adresom može da pošalje lažno "živ sam".

## Monitor 1: worker heartbeat (dead-man's switch)

Usluga čeka ping i javlja kad ga nema. Worker ga šalje sam, samo dok je zdrav: baza odgovara i njegov poslednji otkucaj (`worker_heartbeat`) nije stariji od 180 sekundi, isto pravilo kao `GET /health/worker`. Mrtav worker, mrtva baza ili mrtav server prestaju da šalju, pa usluga javlja.

U usluzi napravi proveru tipa "ping prima HTTP GET":

- period 5 minuta
- grace (tolerancija) 10 minuta
- obaveštenje na mejl i/ili Telegram koji nije isti kanal kao naš bot (ako Telegram padne, ovo mora da stigne drugim putem)

U `app.env` dodaj:

```
HEARTBEAT_PING_URL=<adresa za ping iz usluge>
HEARTBEAT_PING_INTERVAL_SECONDS=300
```

`HEARTBEAT_PING_INTERVAL_SECONDS` je opciono: podrazumevano 300, najmanje 60, najviše 3600 (vrednost van opsega se ispravlja, ne zaustavlja start). Period u usluzi mora biti veći od ovog intervala. Bez `HEARTBEAT_PING_URL` ništa se ne šalje. Pa ponovo pokreni worker. Neuspeo ping se samo upisuje u log (bez adrese) i ne zaustavlja worker.

Provera: u usluzi proveri da je status "up" posle nekoliko minuta. Zaustavi worker na 15 minuta: usluga mora da javi. Pokreni ga: mora da javi oporavak.

## Monitor 2: uptime probe na `GET /v1/keys`

Javna adresa na kojoj klijenti preuzimaju skup ključeva: `https://admin.ald1n.com/v1/keys`. Ako ona ne odgovara, instalacije ne mogu da provere licence, a to proverava ceo lanac (Cloudflare tunel, proxy, API, baza).

- interval 1 do 5 minuta, GET, bez zaglavlja za prijavu
- pre prvog objavljenog skupa ključeva odgovor je 200 ili `503` sa `{"code":"no_key_set"}`: oba su u redu
- posle prvog skupa ključeva sve osim 200 je alarm (pa i 503). Kad se prvi ključ objavi, promeni pravilo u usluzi na "samo 200"
- alarm posle 2 uzastopna neuspeha, ne posle jednog

Cloudflare Access ne postoji ispred admina (odluka vlasnika 2026-12-23), pa nema ni Bypass pravila: `/v1/*` stiže do API-ja kroz tunel po pravilu `^/v1/`, bez prijave, i spoljna usluga prolazi bez tokena. Ako probe vrati HTML stranicu, 302 ili 403 sa Cloudflare-a, ili 404 sa Next-a, pravilo tunela `^/v1/` je izgubljeno ili pogrešno: to je problem, ne lažna uzbuna. Proveru uradi kad se ovo prvi put podesi; ovaj dokument nije proveren na živom serveru.

## Mreža: kojim putem worker izlazi napolje

Ping i Telegram upozorenja iz workera idu preko mreže `egress` (`infra/production/docker-compose.yml`). Pregled:

| Servis | Mreže | Izlaz na internet |
|---|---|---|
| `postgres` | `data` (internal) | ne |
| `admin-worker` | `data`, `egress` | da, samo preko `egress` |
| `admin-api` | `edge`, `data` | da, preko `edge` |
| `admin-web`, `cloudflared` | `edge` | da |

Pre ove izmene worker je bio samo na `data` (`internal: true`), pa ping i upozorenja iz workera (utihnula instalacija, zaglavljen outbox, istek) nisu mogli da izađu. Na `egress` nema baze ni objavljenih portova; baza ostaje samo na `data`.

DNS iz kontejnera ide preko hosta, dakle preko Pi-hole-a (`192.168.1.199`). Na whitelist moraju da budu `api.telegram.org` i domen iz `HEARTBEAT_PING_URL`. Kad ping ne prolazi, a URL je ispravan, prvo proveri razrešavanje iz kontejnera workera: `docker exec <kontejner admin-worker> getent hosts <domen monitora>` (komanda nije proverena u produkcionoj slici). Ne menjaj DNS ni mrežna podešavanja; javi tačne domene za whitelist.

Na `egress` se podmreža bira iz Dockerovog opsega. Ako se sudara sa nečim na NAS-u, proveri `docker network inspect admin-prod_egress`. Provera: nepotvrđeno, compose nije pokretan na NAS-u.

Ping je poslednji u listi poslova workera, pa spor ili nedostupan monitor ne odlaže ostale poslove.

## Šta ovo pokriva, a šta ne

Monitor 1 hvata: pao worker, pala baza, pao NAS, nestalo struje, prekinut izlaz na internet. Monitor 2 hvata: pao API, tunel ili Cloudflare put do klijenata. Oba zajedno hvataju slučaj kad su pali i API i worker. Ne hvataju: logičku grešku u jednom poslu (to rade Telegram upozorenja), niti problem u samoj usluzi za nadzor (zato dva kanala).
