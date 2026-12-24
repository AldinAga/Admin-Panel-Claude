# Worker ne sme da uvozi pakete koje nema u svojoj slici

Produkciona slika (`infra/production/Dockerfile`) instalira za worker samo ono što piše u `apps/admin-worker/package.json`. Worker koristi kod iz `apps/admin-api/src` preko relativnih uvoza, pa svaki paket koji taj kod povuče, a worker ga nema, ruši worker pri startu sa `Cannot find module`.

Primer iz prakse: posle PR-a #127 `alerts.ts` je uvezao `LOGIN_EMAIL_LIMIT` iz `operators/login-throttle.ts`, koji uvozi `@nestjs/throttler`. Jest to nije video (testovi rade sa celim workspace-om), a worker u slici je pao pri startu i produkcija je vraćena na prethodnu sliku.

Pravilo: kod koji worker dohvata (od `apps/admin-worker/src/main.ts` i `jobs.ts`) ne uvozi API-only pakete (`@nestjs/throttler`, `@nestjs/core`, express, passport i slično). Ono što worker treba izdvoji se u modul bez framework uvoza, kao `operators/login-limits.ts`.

Proverava test `apps/admin-worker/src/worker-imports.spec.ts`: statički prati uvoze od ulaznih fajlova workera i pada ako dohvati paket koji nije u `dependencies` workera. Ako mora da se doda zavisnost workeru, dodaje se u njegov `package.json` (i lockfile), ne u izuzetke testa.

Test ne pokreće sliku. Posle promene koja dira worker graf, proveri sliku kad god možeš: `docker run --rm <slika> node apps/admin-worker/dist/admin-worker/src/main.js` mora da stigne do poruke o konfiguraciji, ne do `Cannot find module`.
