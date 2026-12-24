# Slika za admin-mcp (MCP server za Centralni Admin). Gradi se iz korena repoa, iz stabla izvucenog sa `git archive <ref>`:
#   docker build -f apps/admin-mcp/Dockerfile -t admin-mcp:<sha> .
# Isti obrazac kao infra/production/Dockerfile: bez buildx-a (nema RUN --mount, nema # syntax), bez tajni i build argumenata.
# Tri faze: build (sve zavisnosti admin-mcp + prevod), deps (samo produkcione zavisnosti), runtime (bez alata za gradnju).
# Pretpostavka: baza `node:20-bookworm-slim` je ista kao u ostalim slikama. Slika nije gradjena ni pokretana nigde (proveri pri deployu).

ARG NODE_IMAGE=node:20-bookworm-slim

FROM ${NODE_IMAGE} AS base
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@9.6.0 --activate
# Manifesti svih aplikacija: pnpm-lock.yaml ima uvoznika za svaku, pa frozen instalacija trazi njihove package.json.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY vendor ./vendor
COPY apps/admin-api/package.json apps/admin-api/
COPY apps/admin-worker/package.json apps/admin-worker/
COPY apps/admin-web/package.json apps/admin-web/
COPY apps/admin-mcp/package.json apps/admin-mcp/

FROM base AS build
RUN pnpm install --frozen-lockfile --filter admin-mcp
COPY apps/admin-mcp ./apps/admin-mcp
RUN pnpm --filter admin-mcp build

# Posebna instalacija bez devDependencies: u sliku ne ulaze jest, tsc ni ts-jest.
FROM base AS deps
RUN pnpm install --frozen-lockfile --prod --filter admin-mcp

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/admin-mcp/node_modules ./apps/admin-mcp/node_modules
COPY --from=build /app/apps/admin-mcp/package.json ./apps/admin-mcp/package.json
COPY --from=build /app/apps/admin-mcp/dist ./apps/admin-mcp/dist
# Korisnik node (uid 1000), bez prava upisa u kod; server ne pise nista na disk.
USER node
WORKDIR /app/apps/admin-mcp
EXPOSE 4200
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=10 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.ADMIN_MCP_PORT||4200)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/main.js"]
