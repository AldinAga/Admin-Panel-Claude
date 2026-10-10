# Admin Panel

Centralna platforma za licenciranje svih proizvoda: klijenti, proizvodi, planovi,
pretplate, uključivanje i isključivanje modula, aktivacija instalacija, potpisane
licence, naplata, nadzor instalacija, daljinska ažuriranja, operateri i audit.

Prvi klijenti su Ugostiteljski POS i Hotelski sistem. Admin Panel ne sadrži znanje
ni o jednom konkretnom proizvodu: proizvod je podatak, a module i limite svaki
proizvod objavljuje kroz svoj manifest.

## Povezani repoi

| Repo | Uloga |
|---|---|
| [Platform-Kit-Claude](https://github.com/AldinAga/Platform-Kit-Claude) | `@platform/licensing` (format licence, potpis, verifikacija) i `@platform/money` |
| [Ugostiteljski-POS-Claude](https://github.com/AldinAga/Ugostiteljski-POS-Claude) | Prvi klijent Admin Panela |
| [Hotelski-System-Claude](https://github.com/AldinAga/Hotelski-System-Claude) | Drugi klijent Admin Panela |

Paketi `@platform/*` se instaliraju sa privatnog registra na NAS-u
(`http://192.168.1.199:4873`, samo lokalna mreža).

## Dokumentacija

- Dizajn: [docs/specs/2026-10-10-licensing-platform-design.md](docs/specs/2026-10-10-licensing-platform-design.md)
  (faze u §15; faza 0 je završena u Platform Kit-u, sledeća je faza 1 — jezgro Admin Panela).
