# Produkcijska slika: admin-api, admin-worker i admin-web u jednoj slici, tri komande (kao staging).
# Compose bira komandu i radni direktorijum za svaku aplikaciju (infra/production/docker-compose.yml).
#
# Gradi se iz stabla izvucenog sa `git archive <ref>`, ne iz radnog stabla (vidi README.md):
#   docker build -f infra/production/Dockerfile -t admin-panel:<sha> .
# Radi i sa starim buildom bez buildx-a (NAS): nema RUN --mount, nema # syntax. Nema tajni ni build argumenata;
# @platform/licensing je u vendor/platform/ (docs/ci.md), pa nije potreban registar ni token.
# Tri faze: build (sve zavisnosti + prevod), deps (samo produkcione zavisnosti), runtime (bez alata za gradnju).
# Pretpostavka: baza `node:20-bookworm-slim` je ista kao u stagingu; digest nije pinovan (provera: nepotvrdjeno).

ARG NODE_IMAGE=node:20-bookworm-slim

FROM ${NODE_IMAGE} AS base
ENV CI=true NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
# pnpm 9.6.0 je u "packageManager" polju korena. corepack ga skida sa npm registra pri gradnji.
RUN corepack enable && corepack prepare pnpm@9.6.0 --activate
# Samo manifesti, da se sloj sa zavisnostima ne gradi ponovo kad se izmeni samo kod.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
COPY apps/admin-api/package.json apps/admin-api/
COPY apps/admin-worker/package.json apps/admin-worker/
COPY apps/admin-web/package.json apps/admin-web/
# admin-mcp ima svoju sliku (apps/admin-mcp/Dockerfile); manifest je ovde samo da frozen instalacija nadje svakog uvoznika iz lockfile-a.
COPY apps/admin-mcp/package.json apps/admin-mcp/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter admin-api build \
 && pnpm --filter admin-worker build \
 && pnpm --filter admin-web build

# Posebna instalacija bez devDependencies (prune): u sliku ne ulaze jest, tsc, tailwind, playwright.
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod
# @playwright/test je devDependency, ali lockfile ga drzi i kao razreseni opcioni peer od `next`, pa ga --prod ipak instalira.
# Produkcioni kod ga ne koristi (samo e2e); brise se zajedno sa pokvarenim linkovima koje posle sebe ostavi.
RUN rm -rf node_modules/.pnpm/@playwright+test@* node_modules/.pnpm/playwright@* node_modules/.pnpm/playwright-core@* \
 && find node_modules apps/*/node_modules -xtype l -delete

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/admin-api/node_modules ./apps/admin-api/node_modules
COPY --from=deps /app/apps/admin-worker/node_modules ./apps/admin-worker/node_modules
COPY --from=deps /app/apps/admin-web/node_modules ./apps/admin-web/node_modules
COPY --from=build /app/apps/admin-api/package.json ./apps/admin-api/package.json
COPY --from=build /app/apps/admin-api/dist ./apps/admin-api/dist
COPY --from=build /app/apps/admin-worker/package.json ./apps/admin-worker/package.json
COPY --from=build /app/apps/admin-worker/dist ./apps/admin-worker/dist
COPY --from=build /app/apps/admin-web/package.json /app/apps/admin-web/server.js /app/apps/admin-web/next.config.js ./apps/admin-web/
# Next upisuje u .next/cache pri radu, pa ga jedini u slici drzi korisnik node.
COPY --from=build --chown=node:node /app/apps/admin-web/.next ./apps/admin-web/.next
# Prazan keys direktorijum sa vlasnikom node: novi imenovani volume nasledjuje vlasnika i dozvole sa ove putanje.
RUN mkdir -p /var/lib/admin-panel/keys && chown node:node /var/lib/admin-panel/keys && chmod 700 /var/lib/admin-panel/keys
USER node
WORKDIR /app/apps/admin-api
EXPOSE 4100
# Podrazumevano je API; compose za admin-web postavlja svoj healthcheck, a za worker ga iskljucuje
# (zdravlje workera pokazuje GET /health/worker na API-ju).
HEALTHCHECK --interval=10s --timeout=3s --start-period=30s --retries=30 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.ADMIN_API_PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Migracije idu pri startu API-ja (advisory lock, vec primenjeni fajlovi se preskacu), kao u stagingu.
CMD ["sh", "-c", "node dist/db/migrate-cli.js && exec node dist/main.js"]
