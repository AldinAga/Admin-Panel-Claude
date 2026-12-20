# Production deploy plan (admin.ald1n.com)

Status: plan only. Nothing here has been run. No DNS, NAS, server or deploy was touched while writing it.
Date: 2026-12-18. Written against `origin/master` at `434c40d` (PR #22).

It is built from `infra/staging/` (compose, Dockerfile, `deploy.sh`, read only), [staging-runbook.md](staging-runbook.md),
[ci.md](ci.md), [billing.md](billing.md), [credit-notes.md](credit-notes.md), [worker.md](worker.md),
[installation-api.md](installation-api.md), `apps/admin-api/src/config.ts`, `.env.example` and the `keys` module.
Whatever the repo cannot confirm is marked **Assumption**. Commands marked "to verify" were not run anywhere.

Who does what: **OWNER** holds the registrar, DNS, the hosting account, the server login and every secret. **CLAUDE**
changes the repo and checks results. A step with both names needs both.

## 0. What goes to production

Four containers behind one reverse proxy, on one host:

| Part | Image command | Port (internal) | State |
| --- | --- | --- | --- |
| `caddy` | Caddy with a DNS plugin | 80, 443 (the only published ports) | ACME account and certificates |
| `postgres` | `postgres:16-alpine` | 5432, no published port | database `admin_panel` |
| `admin-api` | `node dist/db/migrate-cli.js && exec node dist/main.js` | 4100 | keys volume, shared with the worker |
| `admin-web` | `node server.js` (Next.js behind its BFF) | 3100 | none |
| `admin-worker` | `node dist/admin-worker/src/main.js` | none | keys volume, shared with the API |

State to protect: the database and the signing keys directory. A backup of one without the other is not a backup
(staging-runbook, "Backup and restore").

What the public internet may reach: only `/v1/*` (installations, hosted services, product publishers, `GET /v1/keys`) and
the operator web UI. `/admin/v1/*` (the operator API) is reached only by `admin-web` over the internal network, so the
proxy never forwards it. `/health` is internal as well.

## 1. Hosting target

| | Small VPS (recommended) | The NAS (a second compose project) |
| --- | --- | --- |
| Public address | Fixed IPv4, no home router | Home or office line; dynamic address or CGNAT possible |
| Inbound 443 | Open on the host firewall | Port forward on the router; **Assumption:** the ISP allows it |
| Availability | Provider network and power | One power supply, one HDD volume, shared with other containers |
| Container Manager mails | none | "stopped unexpectedly" for every stop, including each deploy |
| Blast radius | Nothing else on the host | Shares disk, Docker daemon and the LAN with staging and other projects |
| Staging stays untouched | Yes, a different machine | Only if nothing is shared: separate project, volumes, ports, subnet |
| Backups | Off-site by design | Backups on the same box as the data until a copy leaves |
| Build on the host | Normal Docker with buildx | The NAS Docker has no buildx and runs compose v2.20 (see `Dockerfile` header) |

Recommendation: a small EU VPS, Debian 12 or Ubuntu 24.04 LTS, 2 vCPU, 4 GB RAM, 40 GB SSD, with provider snapshots
off (they do not replace section 7). Reasons: restaurants and hotels call the centre from their own networks and the
operator UI should work when the office line is down; the NAS is the staging host and must keep being a safe place to
try things; a VPS needs no router changes. Provider, region and price are the OWNER's call (**open decision 1**);
prices were not checked.

Installations survive a short outage on their licence (lease plus grace, default 30 + 7 days per the key rotation code),
so a bad hour of downtime does not stop a restaurant. Longer than that does.

Steps:

1. OWNER: create the VPS, add an SSH key for the OWNER and one for CLAUDE's maintenance sessions if wanted, disable
   password login. Send CLAUDE the IPv4 address and the OS version, never a key or password.
2. OWNER or CLAUDE (over SSH, as agreed): harden the host.
   ```
   apt update && apt -y upgrade
   apt -y install ufw unattended-upgrades chrony age rclone postgresql-client curl jq
   ufw default deny incoming && ufw default allow outgoing
   ufw allow 22/tcp && ufw allow 80/tcp && ufw allow 443/tcp && ufw --force enable
   timedatectl set-timezone UTC && chronyc tracking
   ```
   Clock sync matters: the API accepts a signed request only within 5 minutes of its own clock (worker.md,
   `prune-nonces`). Docker publishes ports around `ufw`, so the rule is that **only Caddy publishes a port** (section 5).
3. OWNER or CLAUDE: install Docker Engine and the compose plugin from Docker's apt repository (follow Docker's current
   instructions), then limit container logs:
   ```
   printf '{"log-driver":"json-file","log-opts":{"max-size":"10m","max-file":"5"}}\n' > /etc/docker/daemon.json
   systemctl restart docker
   ```
4. OWNER: create `/opt/admin-panel` as root, mode 750. Everything below lives there.

## 2. Domain and TLS (ACME DNS-01)

Name: `admin.ald1n.com`, one certificate for that name. No wildcard: nothing else needs one, and a wildcard certificate
is one more thing to lose. **Assumption:** `ald1n.com` is served by other sites, so HSTS never uses `includeSubDomains`
or `preload` (section 4).

Why DNS-01: no port 80 dependency for issuing, works before the DNS record points at the server, and the certificate
can be issued during the rehearsal. Caddy needs a build with the DNS provider's plugin (section 5, step 3).

**Assumption:** the DNS zone for `ald1n.com` is at Cloudflare. The repo does not say. If it is another provider the
steps are the same with that provider's Caddy module (`caddy-dns/<provider>`) and its own token type (**open decision 2**).

Steps for Cloudflare:

1. OWNER: in the Cloudflare dashboard create an API token (My Profile, API Tokens, Create Token, "Edit zone DNS" template).
   Permissions: Zone, DNS, Edit. Zone Resources: Include, Specific zone, `ald1n.com`. Add an IP filter with the VPS address if
   wanted. Name it `admin-prod-acme`. Cloudflare cannot limit a token to one record, so this token can edit every record
   in the zone: treat it like a password.
2. OWNER: store it in the password manager, then on the server only:
   ```
   install -m 600 /dev/null /opt/admin-panel/prod.env
   nano /opt/admin-panel/prod.env      # add CF_API_TOKEN=<token> (full file layout in section 6)
   ```
   The token never goes into the repo, a compose file, a chat or an image build argument. Rotate it once a year and when
   anyone who saw it leaves.
3. OWNER (registrar or DNS panel): add `A  admin  <VPS IPv4>` with TTL 300 and a CAA record
   `0 issue "letsencrypt.org"` on `ald1n.com` (check first that no other site there needs a different CA). Add no
   `AAAA` record until IPv6 has been tested on the VPS.
4. CLAUDE: after the first start, confirm in `docker compose logs caddy` that the certificate was obtained, then check
   from outside: `curl -sI https://admin.ald1n.com/v1/keys | head -1` (200, or 503 `no_key_set` before the first rotation).
5. Optional hardening, **open decision 3**: delegate the challenge with `CNAME _acme-challenge.admin -> <name in a separate zone>`
   and give the token only that zone. This removes the "token can edit every record" risk.

Renewal: Caddy renews about 30 days before expiry on its own. The certificate store is the `caddy_data` volume, which
must survive redeploys (section 5). Monitoring of expiry is in section 9.

## 3. Staging and production stay apart

| Item | Staging (NAS) | Production (VPS) |
| --- | --- | --- |
| Host | `192.168.1.199`, project `claude-staging` | the VPS, project `admin-prod` |
| Database | `postgres-claude` | its own `postgres`, its own volume |
| Signing keys | its own `keys` volume | its own `keys` volume, generated by the first rotation on the VPS |
| Secrets | `staging.env` on the NAS | `prod.env` and `app.env` on the VPS, different random values |
| Address | `http://192.168.1.199:4100` / `:3100` | `https://admin.ald1n.com` |
| Cookies | `ADMIN_WEB_INSECURE_COOKIES=1` | unset, so cookies are `Secure` |

The licence has no "issuer" field in this repo (searched `apps/admin-api/src/licenses`). A licence is trusted because it
is signed by a key in the key set the product already trusts, and the first key signs itself and is the root a product
pins (`keys.service.ts`, spec 6.4). So the separation is the key pair:

1. Never copy the keys directory, a database dump or `.env` values between staging and production, in either direction.
   Production's first rotation generates its own key pair on the VPS.
2. Product builds for real customers embed the **production** root key set and the production URL. Staging builds keep the
   staging ones. A staging licence is signed by a key that production's set does not list, so it fails with `unknown_key`
   and the key-set walk cannot rescue it, because no set from production vouches for that key.
3. Never restore a staging dump into production. A production dump is restored only into production or a scratch copy.
4. **Assumption:** how the POS and hotel gateways embed the root key set and the central URL lives in their repos
   (`Ugostiteljski-POS-Claude`, `Hotelski-System-Claude`) and was not checked here. CLAUDE verifies it in those repos
   before go-live (checklist item 9).
5. If the OWNER wants a literal `issuer` claim in the licence, that is a change in `@platform/licensing`
   (Platform-Kit repo), not here (**open decision 4**). The key separation above is enough on its own.

## 4. Reverse proxy: Caddy

Choice: Caddy. Reasons: automatic certificates with DNS-01 through a plugin, one short text file that lives in the repo,
runs in the same compose project, sets headers and body limits in a few lines. Traefik would add labels and a
`docker.sock` mount, which hands the proxy control of the Docker daemon. The DSM reverse proxy belongs to the NAS option
and **was not verified** to support DNS-01 for a custom domain.

`infra/production/Caddyfile` (CLAUDE writes it into the repo in a follow-up PR, see section 11):

```
{
	email {$ACME_EMAIL}
	acme_dns cloudflare {$CF_API_TOKEN}
	order rate_limit before basicauth
}

{$DOMAIN} {
	encode zstd gzip

	header {
		# Ramp-up: start with 3600, raise to 31536000 after a week without problems.
		# No includeSubDomains and no preload: other sites live under ald1n.com.
		Strict-Transport-Security "max-age=3600"
		X-Content-Type-Options "nosniff"
		-Server
	}

	# 2 MiB, the same as JSON_BODY_LIMIT ('2mb') in apps/admin-api/src/app.setup.ts.
	# The API answers its own JSON 413 at that size; this stops anything bigger earlier.
	request_body {
		max_size 2MiB
	}

	# Operator login: 20 tries a minute per address, before the app's own throttle.
	handle /api/auth/login {
		rate_limit {
			zone login {
				key    {http.request.remote.host}
				events 20
				window 1m
			}
		}
		reverse_proxy admin-web:3100
	}

	# Installation, hosted-service and publisher traffic. The app limits per installation id and per
	# token; this is a coarse per-address ceiling above the app's 600 a minute.
	handle /v1/* {
		rate_limit {
			zone v1 {
				key    {http.request.remote.host}
				events 1200
				window 1m
			}
		}
		reverse_proxy admin-api:4100
	}

	# Everything else is the operator UI. /admin/v1/* and /health are not forwarded to the API.
	handle {
		reverse_proxy admin-web:3100
	}
}
```

Notes:

- Security headers other than HSTS come from `apps/admin-web/next.config.js` (CSP, `X-Frame-Options: DENY`, `nosniff`,
  `Referrer-Policy`, `Permissions-Policy`). Caddy adds HSTS only, so nothing is sent twice.
- **Assumption:** `caddy-ratelimit` syntax and the `request_body` unit spelling (`2MiB`) are written from memory of the
  current Caddy 2 docs. Check both against the pinned versions in the rehearsal (section 11, step R2).
- The proxy's `/v1/*` limit is shared by every installation behind one public address. A hosted service (the POS cloud-api)
  calls from one address; the app already allows it 600 a minute per token. If the rehearsal shows 429s from Caddy, raise
  `events` before touching the app's limits.
- Caddy replaces any `X-Forwarded-For` it receives from an untrusted client with the real remote address, which is what the
  trust setting below depends on. Do not add `trusted_proxies` to the global options: there is no proxy in front of Caddy.

### Trust proxy and client addresses

Two hops matter, and the first one needs a repo change.

1. `admin-api` (`TRUST_PROXY`, parsed by `parseTrustProxy`: empty/`off`, a hop count 1 to 10, or a comma list of
   addresses/CIDRs) must trust Caddy for `/v1/*`, and must trust `admin-web` for the operator path. Production compose gives
   both fixed addresses in a fixed subnet (the same trick as staging), and sets
   `TRUST_PROXY=172.30.98.10,172.30.98.11` (Caddy, then `admin-web`). Use a subnet that is free on the VPS.
2. `apps/admin-web/server.js` deletes the browser's `X-Forwarded-For` and `X-Real-IP` and uses the socket address
   (`stripClientAddressHeaders`; `bff.ts` `clientAddress`). Behind Caddy that socket address is Caddy's, so every operator
   would share one login throttle bucket and every audit row would carry Caddy's address (billing.md calls this out as
   mandatory in production). **Done (blocker R1, section 11).** `server.js` now reads `TRUSTED_PROXY_ADDRESSES` (same shapes
   as `TRUST_PROXY`: empty/`off`, a hop count 1 to 10, or a comma list of addresses/CIDRs; a bad value stops start-up). Only
   when the socket peer is trusted does it use `X-Forwarded-For`, and then the rightmost entry that is not itself a trusted
   proxy (the same walk as the API); otherwise it behaves as before. `server.js` then sends that single address to the API
   in `X-Forwarded-For`, and the API picks it up because `TRUST_PROXY` trusts `admin-web` (step 1). Both settings are needed:
   `TRUSTED_PROXY_ADDRESSES=<Caddy>` on `admin-web` and `TRUST_PROXY=<Caddy>,<admin-web>` on `admin-api`.

Check after go-live (checklist item 12): log in, then read the audit entry for `operator.login`; its `ip` must be the
OWNER's public address, not `172.30.98.x`.

Rate limits the app already applies (README, "Napomene za produkciju"): `/v1` license and heartbeat 120 a minute per
installation id, `GET /v1/keys` 60 per address, hosted routes 600 per token, manifest publish 60 per token, 600 per address as a
backstop, operator login per address and per e-mail. Counters live in process memory and reset on a restart; never run two
`admin-api` replicas. `THROTTLE_MULTIPLIER` stays unset.

## 5. Production compose and image

Files to add under `infra/production/` (CLAUDE, section 11). Reference layout, copied from the staging compose with the
differences that matter:

```yaml
name: admin-prod

x-app: &app
  image: admin-panel:${IMAGE_TAG:?set in prod.env}
  restart: unless-stopped
  user: '1000:1000'            # Assumption: the node user can write the keys volume; verify in the rehearsal
  env_file: /opt/admin-panel/app.env
  environment: &app-env
    NODE_ENV: production
    DATABASE_URL: postgres://admin_panel:${POSTGRES_PASSWORD:?}@postgres:5432/admin_panel
    SIGNING_KEYS_DIR: /var/lib/admin-panel/keys   # absolute, the same path in API and worker (Ruling R15)
  volumes:
    - keys:/var/lib/admin-panel/keys

services:
  postgres:
    image: postgres:16-alpine
    restart: unless-stopped
    environment:
      POSTGRES_USER: admin_panel
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?}
      POSTGRES_DB: admin_panel
    volumes: [pgdata:/var/lib/postgresql/data]
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U admin_panel -d admin_panel']
      interval: 5s
      timeout: 3s
      retries: 20

  admin-api:
    <<: *app
    working_dir: /app/apps/admin-api
    command: ['sh', '-c', 'node dist/db/migrate-cli.js && exec node dist/main.js']
    environment:
      <<: *app-env
      ADMIN_API_PORT: '4100'
    healthcheck:
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:4100/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
      interval: 10s
      timeout: 3s
      retries: 30
    depends_on: { postgres: { condition: service_healthy } }
    networks: { default: { ipv4_address: 172.30.98.12 } }

  admin-web:
    image: admin-panel:${IMAGE_TAG:?}
    restart: unless-stopped
    user: '1000:1000'
    working_dir: /app/apps/admin-web
    command: ['node', 'server.js']
    environment:
      PORT: '3100'
      ADMIN_API_URL: http://admin-api:4100
      TRUSTED_PROXY_ADDRESSES: 172.30.98.10    # R1; ADMIN_WEB_INSECURE_COOKIES is deliberately absent
      DEMO_API_URL: ${DEMO_API_URL:-}          # internal cloud-api address; empty = demo page says "not configured"
      DEMO_ADMIN_TOKEN: ${DEMO_ADMIN_TOKEN:-}  # set by the owner via gen-secrets, never committed
    depends_on: [admin-api]
    networks: { default: { ipv4_address: 172.30.98.11 } }

  admin-worker:
    <<: *app
    working_dir: /app/apps/admin-worker
    command: ['node', 'dist/admin-worker/src/main.js']
    depends_on: { admin-api: { condition: service_healthy } }

  caddy:
    build: { context: ., dockerfile: Dockerfile.caddy }   # xcaddy with the DNS and rate-limit plugins, versions pinned
    restart: unless-stopped
    env_file: /opt/admin-panel/prod.env                     # reads DOMAIN, ACME_EMAIL, CF_API_TOKEN only
    ports: ['80:80', '443:443']
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on: [admin-api, admin-web]
    networks: { default: { ipv4_address: 172.30.98.10 } }

networks:
  default:
    ipam:
      config:
        - subnet: 172.30.98.0/24
          ip_range: 172.30.98.128/25

volumes: { pgdata: {}, keys: {}, caddy_data: {}, caddy_config: {} }
```

Differences from staging, on purpose: no published ports except Caddy's; non-root user; NODE_ENV set; Caddy added; fixed
addresses for Caddy, `admin-web` and `admin-api`, with dynamic ones only in `.128/25`; no `ADMIN_WEB_INSECURE_COOKIES`.
`admin-api` must stay the only service that migrates (it does at start under an advisory lock, so a restart is harmless).
`admin-worker` waits for a healthy API through `depends_on`; never recreate it with `--no-deps` (staging-runbook, 2026-12-17).
`env_file: prod.env` for Caddy would also expose `POSTGRES_PASSWORD` to it, so keep the Caddy secrets in a file of their own
if CLAUDE prefers (`caddy.env`); that is a layout choice for the PR.

Image: the staging `Dockerfile` copies a tree that `deploy.sh` built in the NAS CI runner, so it cannot be used as it is.
Production needs a multi-stage Dockerfile (R2): `node:20-bookworm-slim`, `corepack prepare pnpm@9.6.0`,
`pnpm install --frozen-lockfile`, build the three apps, copy the result, run as user `node`. `@platform/licensing` is
vendored in `vendor/platform/`, so the build needs no registry and no token. Because the repo is public, build on the
VPS from a clean checkout of a tag (no registry login, no secret) and tag the image `admin-panel:<sha>`. **Assumption:**
the Next.js build and the dependency prune fit in 4 GB of RAM; add 2 GB of swap if the rehearsal says otherwise.

## 6. Environment and secrets

Layout on the VPS, all under `/opt/admin-panel`, owner root:

| File | Mode | Contents |
| --- | --- | --- |
| `prod.env` | 600 | `POSTGRES_PASSWORD`, `IMAGE_TAG`, `DOMAIN=admin.ald1n.com`, `ACME_EMAIL`, `CF_API_TOKEN` |
| `app.env` | 600 | the application variables below, read by `admin-api` and `admin-worker` |
| `backup-recipients.txt` | 644 | public `age` keys only |
| `backup.env` | 600 | the `rclone` remote name and the monitoring ping URLs |

Rules: no secret in git (the repo is **public**), in a compose file, in an image layer or in a build argument; generate
values on the server (`head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'`); keep a copy in the OWNER's password manager;
`docker inspect` shows container environments to anyone in the `docker` group, so that group stays as small as the OWNER.
`git`-tracked files hold names and comments only (`infra/production/*.env.example` with empty example values).

**An empty value is an error, not "unset".** `config.ts` rejects a set but empty `BILLING_ISSUE_DAY` or `ADMIN_API_PORT`.
Leave a variable out of `app.env` rather than writing `NAME=`.

Variables, from `config.ts`, `app.setup.ts`, `worker/src/main.ts`, `bff.ts`, `server.js` and `eur-cash.ts`:

| Variable | Production value | Read by | Notes |
| --- | --- | --- | --- |
| `DATABASE_URL` | built in compose | API, worker, migrate | **required** |
| `SIGNING_KEYS_DIR` | `/var/lib/admin-panel/keys` | API, worker | **required**, must be absolute, same in both |
| `ADMIN_API_PORT` | leave out (4100) | API | 1 to 65535 |
| `WORKER_POLL_MS` | leave out (2000) | worker | 50 to 3600000 |
| `TRUST_PROXY` | `172.30.98.10,172.30.98.11` | API | **required in production** (billing.md); wrong value merges every client into one limiter bucket |
| `SILENT_AFTER_MINUTES` | leave out (30) or set once | API and worker | the same in both, 5 to 10080; one file guarantees it |
| `THROTTLE_MULTIPLIER` | **never set** | API | E2E only |
| `ADMIN_WEB_INSECURE_COOKIES` | **never set** | web | staging only; without `Secure` the session cookie travels in clear |
| `ADMIN_API_URL` | `http://admin-api:4100` | web | |
| `PORT` | `3100` | web | |
| `TRUSTED_PROXY_ADDRESSES` | `172.30.98.10` | web | added by R1 (same shapes as `TRUST_PROXY`) |
| `DEMO_API_URL` | internal POS cloud-api address, e.g. `http://cloud-api:PORT/api/v1` | web | server only, never `NEXT_PUBLIC`; empty or unset = the "Demo restorani" page shows "Demo administracija nije podešena". Never the public URL: Caddy blocks `/api/v1/internal` from outside |
| `DEMO_ADMIN_TOKEN` | **owner sets it via gen-secrets**, at least 32 characters, same value as in cloud-api | web | server only; sent as `x-internal-job-token`; never committed, never logged, never in a response |
| `BILLING_SELLER_NAME`, `_PIB`, `_MB`, `_ADDRESS`, `_ACCOUNT` | real values from the OWNER | API, worker | all five or none; a partial set stops both |
| `BILLING_SELLER_VAT_STATUS` | `payer` or `non_payer`, from the OWNER | API, worker | `non_payer` needs `BILLING_VAT_NOTE` and no `BILLING_VAT_RATE_BP` |
| `BILLING_VAT_RATE_BP`, `BILLING_VAT_NOTE` | default 2000 / OWNER's legal text | API, worker | note required at rate 0 |
| `BILLING_PAYMENT_CODE` | **waits for the accountant** | API, worker | default `221` is a proposal, not confirmed |
| `BILLING_AUTO_INVOICE` | `false` until approved | API, worker | exactly `true` or `false` |
| `BILLING_ISSUE_DAY` | leave out (15) | worker | `BILLING_LEAD_DAYS` must not exist at all |
| `BILLING_SEF_MODE` | `off` | API, worker | |
| `BILLING_EUR_CASH` | **leave out** (off) | API, per request | exactly `true` enables EUR cash; waits for the accountant |
| `SEF_PROVIDER`, `INVOICE_PDF_PROVIDER`, `MAIL_PROVIDER` | `noop` (or leave out) | API, worker | only `noop` exists; any other value stops the process |
| `CF_API_TOKEN`, `ACME_EMAIL`, `DOMAIN` | OWNER | Caddy | not given to the app containers |
| `POSTGRES_PASSWORD`, `IMAGE_TAG` | generated / the deployed sha | compose | |

Steps:

1. OWNER: generate `POSTGRES_PASSWORD` on the VPS and write `prod.env` (mode 600, `chmod 600` before the first write).
2. CLAUDE: provide `infra/production/app.env.example` (names, comments, no values). OWNER copies it to `app.env`, mode 600,
   and fills the seller block in section 12 only when the values are final.
3. CLAUDE: before every deploy, run `docker compose config` on the VPS and check that neither secret is printed into a
   file that is committed or pasted (read the output on screen only).

The signing keys directory holds the secrets that matter most: whoever has it can issue any licence. The app creates it as
`0700` with `0600` files (`key-store.ts`) inside the `keys` volume. Do not mount it anywhere else and do not read it
outside backups.

## 7. Backups and the restore drill

Both the database and the keys directory, always together (staging-runbook).

Targets: database dump every night, 02:30 UTC; a keys archive every night and immediately after every rotation; encrypted
before it leaves the server; one copy off the VPS and off the provider account.

Retention: 14 daily, 8 weekly (Sunday), 12 monthly (the 1st). **Assumption:** a longer period may be required for
invoices and payments under Serbian accounting rules (commonly cited as 10 years, not verified here). The OWNER asks the
accountant and the monthly copies get that retention (**open decision 5**).

Steps:

1. OWNER: pick the off-site store (**open decision 6**; an S3-compatible bucket with versioning or object lock, or an SFTP
   storage box, in another provider's account than the VPS) and give CLAUDE the remote's name for `rclone`, not the keys. OWNER runs
   `rclone config` on the VPS as root (credentials stay in `/root/.config/rclone/rclone.conf`, mode 600).
2. OWNER: create an `age` identity on the OWNER's own computer, `age-keygen -o admin-backup.key`. Store `admin-backup.key`
   in the password manager and as a printed copy in a sealed place. Put only the public line (`age1...`) into
   `/opt/admin-panel/backup-recipients.txt`. A second recipient (a second person or a second device) is better than one.
   A backup nobody can decrypt is the same as no backup.
3. CLAUDE: write `infra/production/backup.sh` (R2) as below and install it with `crontab -e` as root:
   `30 2 * * * /opt/admin-panel/repo/infra/production/backup.sh >> /var/log/admin-backup.log 2>&1`.

```
#!/usr/bin/env bash
set -euo pipefail
umask 077
. /opt/admin-panel/backup.env                       # RCLONE_REMOTE, PING_BACKUP_URL
cd /opt/admin-panel/repo/infra/production
D=/var/backups/admin-panel; mkdir -p "$D"
TS=$(date -u +%Y%m%dT%H%M%SZ)
C="docker compose --env-file /opt/admin-panel/prod.env"
$C exec -T postgres pg_dump -U admin_panel -Fc admin_panel | age -R /opt/admin-panel/backup-recipients.txt > "$D/db-$TS.dump.age"
docker run --rm -v admin-prod_keys:/k:ro alpine tar -C /k -cf - . | age -R /opt/admin-panel/backup-recipients.txt > "$D/keys-$TS.tar.age"
test "$(stat -c %s "$D/db-$TS.dump.age")" -gt 1000     # an empty dump must fail the job
test "$(stat -c %s "$D/keys-$TS.tar.age")" -gt 100
rclone copy "$D" "$RCLONE_REMOTE:admin-prod/daily" --include "*-$TS.*"
[ "$(date -u +%u)" = 7 ] && rclone copy "$D" "$RCLONE_REMOTE:admin-prod/weekly" --include "*-$TS.*"
[ "$(date -u +%d)" = 01 ] && rclone copy "$D" "$RCLONE_REMOTE:admin-prod/monthly" --include "*-$TS.*"
find "$D" -type f -mtime +14 -delete
curl -fsS -m 10 "$PING_BACKUP_URL" >/dev/null       # the dead-man ping, only after everything above worked
```

The off-site retention (weekly 8, monthly 12 or longer, daily 14) is a lifecycle rule on the bucket, or `rclone delete --min-age`
runs added to this script. `pg_dump` runs inside the live container and stops nothing. The keys archive is tiny; its backup
after a rotation is not optional (section 8). The `admin-prod_keys` name assumes the compose project is called `admin-prod`.

### Restore drill

Run once before go-live on the rehearsal data, then every quarter, and after any change to backup or compose. A restore
nobody has rehearsed is a guess.

Take the newest off-site files, not the local ones, so the copy is proved too.

1. OWNER: on the OWNER's computer or the VPS (the identity file never stays on the VPS), fetch and decrypt:
   ```
   rclone copy <remote>:admin-prod/daily /tmp/restore --include "*<TS>*"
   age -d -i admin-backup.key /tmp/restore/db-<TS>.dump.age > /tmp/restore/db.dump
   age -d -i admin-backup.key /tmp/restore/keys-<TS>.tar.age | tar -C /tmp/restore/keys -xf -
   ```
2. CLAUDE (on the VPS, scratch database in the production Postgres, live data untouched):
   ```
   C="docker compose --env-file /opt/admin-panel/prod.env"
   $C exec -T postgres createdb -U admin_panel admin_panel_restorecheck
   $C exec -T postgres pg_restore -U admin_panel -d admin_panel_restorecheck --no-owner < /tmp/restore/db.dump
   ```
3. CLAUDE: database checks.
   ```
   Q="$C exec -T postgres psql -U admin_panel -d admin_panel_restorecheck -At -c"
   $Q "select count(*) from schema_migrations"          # equals: ls apps/admin-api/src/db/migrations | wc -l
   $Q "select name from schema_migrations order by name desc limit 1"   # the newest file name in the repo
   $Q "select 'operator',count(*) from operator union all select 'client',count(*) from client union all select 'license',count(*) from license union all select 'signing_key',count(*) from signing_key union all select 'key_set',count(*) from key_set union all select 'invoice',count(*) from invoice union all select 'outbox_event',count(*) from outbox_event"
   ```
   Compare with the same query on `admin_panel`; they match up to what happened after the dump (usually the counts of
   `license`, `outbox_event` and `heartbeat`).
4. CLAUDE: keys check. Every `key_id` in `signing_key` has a `<key_id>.pem` file in `/tmp/restore/keys`:
   ```
   $Q "select key_id from signing_key where status in ('active','retiring')" | while read k; do test -s "/tmp/restore/keys/$k.pem" && echo "ok $k" || echo "MISSING $k"; done
   ```
5. CLAUDE: working service check. Start a throwaway API on the restored data, on loopback only:
   ```
   docker volume create restore-keys && docker run --rm -v restore-keys:/k -v /tmp/restore/keys:/src:ro alpine sh -c 'cp /src/* /k/ && chown -R 1000:1000 /k'
   docker run -d --name restore-api --network admin-prod_default -v restore-keys:/var/lib/admin-panel/keys \
     -e SIGNING_KEYS_DIR=/var/lib/admin-panel/keys -e ADMIN_API_PORT=4199 -e NODE_ENV=production \
     -e DATABASE_URL="postgres://admin_panel:$POSTGRES_PASSWORD@postgres:5432/admin_panel_restorecheck" \
     -p 127.0.0.1:4199:4199 -w /app/apps/admin-api admin-panel:$IMAGE_TAG node dist/main.js
   curl -s http://127.0.0.1:4199/v1/keys | jq -S . > /tmp/restore/keys-restored.json
   curl -s https://admin.ald1n.com/v1/keys | jq -S . > /tmp/restore/keys-live.json
   diff /tmp/restore/keys-restored.json /tmp/restore/keys-live.json && echo SAME
   ```
   The API needs the billing variables too if `app.env` sets them; add `--env-file /opt/admin-panel/app.env` for a full match.
6. OWNER: log in to the restored API once, `POST http://127.0.0.1:4199/admin/v1/auth/login` with the OWNER's e-mail, password
   and a fresh TOTP code, and expect a `token`. (The restored copy has its own `totp_last_step`, so the live account is not
   affected.)
7. CLAUDE: clean up. `docker rm -f restore-api; docker volume rm restore-keys; $C exec -T postgres dropdb -U admin_panel admin_panel_restorecheck; shred -u /tmp/restore/db.dump; rm -rf /tmp/restore`.

Success criteria, all of them:

- `schema_migrations` has as many rows as the repo has migration files, and the newest name matches.
- Row counts match the live database within the activity since the dump.
- Every active and retiring key has its `.pem` file.
- The restored `/v1/keys` equals the live one (`SAME`).
- Login with TOTP works.
- The elapsed time from step 1 to step 6 is written down; that is the real recovery time.

If a restore over live data is ever needed: stop `admin-worker`, then `admin-web`, then `admin-api`; leave `postgres` up;
`dropdb`/`createdb`/`pg_restore`; put the keys back into the `keys` volume; start `admin-api` (it migrates a database that
is older than the code), wait for healthy, then `admin-worker` and `admin-web`; check `/v1/keys`, log in, watch the worker
log. What a restore does to installations is in staging-runbook.

## 8. Signing key rotation

Everything here is read from `keys.service.ts`, `key-store.ts`, `keys.controller.ts` and `installation-api.md`.

How the code behaves:

- Rotation is `POST /admin/v1/keys/rotate`: permission `key.rotate` (the `owner` role) and a **fresh TOTP code** (the code of
  the next 30-second step; a repeated one is refused, `totp_last_step`).
- It runs in one transaction under an advisory lock: writes the new private key file first (`wx`, never overwrites), inserts
  the new key as `active`, turns the old active key into `retiring` with `active_until` = now and `retire_after` = now +
  the largest `lease_days + grace_days` over all products (37 days when there are no products; capped at 90), signs a
  new key set with the **old** key, stores it and writes the audit row `key.rotate`. Any failure rolls the transaction back
  and removes the new file only when the database says no row exists.
- The first rotation on an empty database has no predecessor: the new key signs its own set. That set is the **root** a product pins.
- `GET /v1/keys` is public, `Cache-Control: public, max-age=300`, 60 a minute per address. `?since=<iso>` returns up to 50
  sets, oldest first, for clients that missed rotations.
- A key leaves the published set at the **next** rotation after its `retire_after` has passed (no scheduled retirement), or
  at once through `POST /admin/v1/keys/:keyId/revoke` (see "Compromised key" below).
- There is no "publish now, activate later". The new key becomes the signer the moment the transaction commits, and the new
  set is published in the same commit, so no licence is ever signed with a key that is not in a published set. Old licences
  keep verifying because the old key stays in the set until `retire_after`.

What gateways need: the root key set embedded in their release (production's), the central URL, outbound HTTPS to
`admin.ald1n.com:443`, and a system trust store that knows the CA that issued the certificate (Let's Encrypt, ISRG Root X1).
On an `unknown_key` they walk `GET /v1/keys?since=<their trusted issued_at>` set by set and accept each one in order.
**Assumption:** that the POS and hotel gateways implement this walk is not checked here; CLAUDE checks it in their repos.

First production key (go-live, checklist item 7):

1. CLAUDE: back up the (empty) state, then OWNER logs in to `https://admin.ald1n.com` and rotates (UI, or the two `curl`s
   in the README, "Prva rotacija ključa"). Use a fresh TOTP code for the rotation, not the one from the login.
2. CLAUDE: `curl -s https://admin.ald1n.com/v1/keys | jq .` must show 200 and one key set with one key, `active_until: null`.
3. CLAUDE: run the backup script by hand (the keys archive now exists) and put the output of step 2 into the release notes
   of the POS and hotel builds as their root. Production builds are made **after** this step. Write the **bare form**
   (`issued_at` and `keys`), not the envelope, see "Pinning a gateway after a rotation" below; the first set self-verifies,
   but a pin taken after any later rotation or revoke would not.

Planned rotation (**open decision 7**: cadence; yearly plus on suspicion is the proposal):

1. CLAUDE: check that `admin-worker` is running, `outbox` has no stuck events and the last backup is under 26 hours old.
2. CLAUDE: run `backup.sh` by hand (database and keys together).
3. OWNER: rotate (fresh TOTP). Pick a quiet hour; licence issuing is blocked for the duration of the transaction only.
4. CLAUDE: `GET /v1/keys` shows both keys: the old one with an `active_until`, the new one open-ended. The dashboard shows the new
   `activeKeyId` (`GET /admin/v1/dashboard`, `keys.activeKeyId`).
5. CLAUDE: run `backup.sh` again **now**. The new private key exists only on the VPS until this finishes.
6. CLAUDE: over the following days watch `docker logs admin-worker` for `signing_key_unavailable`. After `retire_after` (the
   `signing_key.retire_after` date), the old key leaves the set at the next rotation; there is nothing to do before that.

Rollback: a rotation cannot be undone through the API. What can go wrong and what to do:

- New key file missing (`signing_key_unavailable`, 503, licences stop issuing): restore the file from the latest keys archive
  into the `keys` volume. This is why step 5 is not optional.
- Bad key but files intact: old licences still verify (old key stays in the set), new ones are signed by the new key. Fix
  forward.
- Restoring the pre-rotation database dump rolls the rotation back, but licences signed with the new key in the meantime stop
  verifying. Only with the OWNER's decision.

### Pinning a gateway after a rotation (bare key set)

> **WARNING: after the first rotation or revoke, do NOT copy the signed envelope from `GET /v1/keys` into a new gateway pin.**
> The POS gateway (`parseRootKeySet`, `CENTRAL_ADMIN_ROOT_KEYSET`) and the hotel API (`parseRootKeySet`, `HOTEL_ROOT_KEYSET`)
> check a pasted envelope against the keys it lists. After a rotation the latest set is signed by the **previous** key, and
> that same set lists the previous key with a non-null `active_until`, so the check ends in `unknown_key`. The POS gateway
> then reports `no_trusted_keys` until it is restarted with a valid pin; the hotel API does not start. Only the very first
> set self-verifies, because it is signed by a key it lists as open-ended.
>
> FIXED IN: <version TBD> (POS chat 3 and hotel chat 1 are fixing it, 19.12.). Until a gateway build with the fix is
> installed, pin the **bare form** below. Once that build is installed the envelope works again, but the bare form stays valid.

The bare form is the payload of the envelope without the signature wrapper. The code accepts it when it has a string
`issued_at` and a non-empty `keys` array, and it skips the self-check.

What `GET /v1/keys` returns (no `since`): one envelope with `format`, `key_id`, `payload`, `signature`.
`payload` is `{ type: "keyset", issued_at, keys }`, and each entry of `keys` is `{ key_id, public_key, active_from, active_until }`.

Take: `payload.issued_at` and `payload.keys`, with every key entry unchanged. Drop: `format`, `key_id`, `signature`,
`payload.type`. Do not edit, sort or filter the keys, and do not pick a single key out of the list.

1. Read the **current** set at install time, not an old copy from release notes. It must be the newest one, because the
   gateway learns every later set by walking `GET /v1/keys?since=<its issued_at>`, and that walk only starts from a set
   it already trusts.
2. Produce the bare form. Any shell with Node 18 or newer (PowerShell and sh alike):
   ```
   node -e "fetch(process.argv[1]).then(r=>r.json()).then(e=>console.log(JSON.stringify({issued_at:e.payload.issued_at,keys:e.payload.keys})))" https://admin.ald1n.com/v1/keys
   ```
   With curl and jq (sh):
   ```
   curl -s https://admin.ald1n.com/v1/keys | jq -c '{issued_at: .payload.issued_at, keys: .payload.keys}'
   ```
   Check by eye that `issued_at` is the one `GET /admin/v1/keys` (operator token) returns as `latestKeySetIssuedAt`.
3. Env files and shells mangle JSON quotes, so prefer base64 (both parsers accept it). Same Node call, base64 output:
   ```
   node -e "fetch(process.argv[1]).then(r=>r.json()).then(e=>console.log(Buffer.from(JSON.stringify({issued_at:e.payload.issued_at,keys:e.payload.keys})).toString('base64')))" https://admin.ald1n.com/v1/keys
   ```
   From the JSON in sh: `... | jq -c '{issued_at: .payload.issued_at, keys: .payload.keys}' | base64 -w0`. From the JSON in PowerShell:
   `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))`.
4. Set the value as one line, no surrounding spaces or line breaks:
   - POS gateway: `CENTRAL_ADMIN_ROOT_KEYSET=<bare JSON or base64>`
   - Hotel API: `HOTEL_ROOT_KEYSET=<bare JSON or base64>`
5. Restart the gateway and check:
   - POS gateway: it starts without `CENTRAL_ADMIN_ROOT_KEYSET nije ispravan skup ključeva` in its log, and its licence status
     no longer says `no_trusted_keys` (after the first `GET /v1/license` it shows the licence as valid).
   - Hotel API: it starts. A bad pin throws `HOTEL_ROOT_KEYSET is not a valid key set (...)` and the process exits.
6. After the next rotation nothing has to be re-pinned: the gateway walks the chain from the pinned set. Re-pin only on a
   fresh install, and then repeat steps 1 to 5 with the then-current set.

The pin holds public keys only, so it is not a secret. Never paste a private key or a `.pem` from the `keys` volume here.

### Compromised key

> **WARNING: after the first rotation or revoke, do NOT copy the signed envelope from `GET /v1/keys` into a new gateway pin.**
> Which set is the latest, and whether the current key signed it, depends on what was published last (step 1 may or may not
> have just rotated), and the gateways' self-check refuses a set signed by a key it lists with an `active_until`. Do not
> rely on it: pin the bare form from "Pinning a gateway after a rotation" above, from the set that exists after the revoke
> (until the gateway fix, `FIXED IN: <version TBD>`).

A plain rotation leaves the old key `retiring` and trusted until `retire_after`, so a leaked key keeps validating licences
(and backdated ones, SPEC 5). To drop it at once:

1. OWNER: rotate (fresh TOTP) if the compromised key is the **current** one. Revoke refuses the current key (`409 key_is_current`).
2. OWNER: `POST /admin/v1/keys/<keyId>/revoke` (permission `key.rotate`, fresh TOTP, a code not used for the rotation). The key
   becomes `retired` with `retire_after` = now, and a new key set without it is published, signed by the current key with
   `issued_at` after the previous set. Audit event `keys.revoke`. Unknown id: `404 key_not_found`. Repeating the call on a
   retired key is a `200` with `alreadyRetired: true` and publishes nothing.
3. CLAUDE: `GET /v1/keys` must list only the surviving keys. Delete the revoked key's `.pem` from the `keys` volume only after
   the incident is closed (the file is kept on purpose; it signs nothing any more).

Consequences: gateways drop the key when they next fetch `/v1/keys` (cache up to 5 minutes), and every licence it signed then
fails with `unknown_key`. The revoke queues one `subscription.changed` outbox event per subscription with an active installation
holding such a licence, so `admin-worker` re-issues each installation's licence under the current key; check that the outbox
drains (no stuck events) and that installations fetch the new revision. Until a gateway fetches the new licence it is
unlicensed. Installations that missed the rotation in step 1 and still trust the leaked key as current can be handed a forged
set until they walk the chain; the revoke does not help them.

## 9. Monitoring and alerts

What exists: `GET /health` runs `SELECT 1` with a 2 second limit and answers `200 {"status":"ok"}`, or
`503 {"status":"unavailable"}` (no error text) when the database is down or slow. `GET /health/worker` answers
`200 {"status":"ok","ageSeconds":n}` while the worker's last beat (written once a minute) is at most 180 seconds old, and
`503 {"status":"stale","ageSeconds":n}` after that (`null` if it never beat). Both are internal like the rest of `/health`.
The worker has no port; it logs only when something happens (worker.md). There is no metrics endpoint. The silent-installation
notifier is `NoopAlertNotifier`: nobody is told when an installation goes silent (worker.md; **open decision 8**, alert channel).

External checks, from outside the VPS (OWNER creates the accounts; **Assumption:** a free monitoring service such as
UptimeRobot or Better Stack for HTTP checks and healthchecks.io for dead-man pings; the OWNER picks, **open decision 6**):

| Check | URL / source | Pass | Alert when |
| --- | --- | --- | --- |
| API through the proxy, with the database | `https://admin.ald1n.com/v1/keys` | 200 and the body contains `"signature"` | down 2 minutes |
| Operator UI | `https://admin.ald1n.com/` | 200 or 3xx | down 2 minutes |
| Certificate expiry | same host | at least 14 days left | under 14 days (Caddy renews at about 30, so this means renewal is failing) |
| Backup freshness | dead-man ping from `backup.sh` | one ping every 24 hours | none for 26 hours |
| Host checks | dead-man ping from `monitor.sh` | one ping every 5 minutes | none for 15 minutes, or an explicit `/fail` |

`monitor.sh` (CLAUDE writes it, cron every 5 minutes) pings its dead-man URL only when all of these pass, and pings `/fail`
with the failing line otherwise:

1. All five containers are `running`; `admin-api` is `healthy`.
2. Disk: `df --output=pcent /` below 80, and the Docker volume partition likewise.
3. Outbox backlog, run in the Postgres container:
   ```
   select count(*) filter (where processed_at is null) as pending,
          coalesce(extract(epoch from now() - min(created_at) filter (where processed_at is null)), 0)::int as oldest_seconds,
          count(*) filter (where processed_at is null and attempts >= 10) as stuck
   from outbox_event;
   ```
   Alert when `oldest_seconds` is above 600 (the worker polls every 2 seconds, so a licence change that waits 10 minutes means
   the worker is down or failing) or `stuck` is above 0. This is also the nearest thing to a worker liveness check.
4. The newest file in `/var/backups/admin-panel` is under 26 hours old.
5. `chronyc tracking` shows a system time offset under 1 second.

6. `curl -fsS http://127.0.0.1:4199/health` (database reachable; this is also the uptime check, instead of `/v1/keys`) and
   `curl -fsS http://127.0.0.1:4199/health/worker` (worker beating). Alert on a non-200 from the second: it catches a hung or
   dead worker even with an empty outbox, which item 3 cannot see. The container healthcheck keeps using `/health` only.

One gap remains: a job that fails on every run (`Job <name> failed` in the log) leaves the beat fresh, so the log alert
below stays necessary.

Logs: `docker logs admin-worker` lines to alert on or grep daily: `Job <name> failed`, `Outbox event ... failed, attempt`,
`N outbox event(s) have failed 10 or more times` (worker.md, "Logs to look for"). Rotation is set in step 3 of section 1.
Application errors never contain statement parameters or key material (`safeErrorText`).

## 10. Release and rollback

Releases are deliberate: no auto deploy. The API is a single replica (in-memory limiters, single-process BFF memory), so
a release is a few seconds of 502 while `admin-api` migrates and restarts. Pick a quiet hour.

Release steps (CLAUDE prepares and runs; OWNER approves the go):

1. CLAUDE: pick a commit on `master` with a green hosted CI run (`gh run list --workflow ci.yml --branch master`). Record
   `<sha>`.
2. CLAUDE: read the migrations between the deployed sha and the new one. Each one must be additive for a rollback to be safe:
   `git diff --stat <old>..<new> -- apps/admin-api/src/db/migrations`.
3. CLAUDE: back up: `/opt/admin-panel/repo/infra/production/backup.sh`, then confirm both new files exist off-site.
4. CLAUDE (on the VPS): `cd /opt/admin-panel/repo && git fetch && git checkout <sha>` and build:
   `docker build -f infra/production/Dockerfile -t admin-panel:<sha> .`
5. CLAUDE: write `IMAGE_TAG=<sha>` into `prod.env` (keep the previous value in the notes), then
   `docker compose --env-file /opt/admin-panel/prod.env -f infra/production/docker-compose.yml up -d --remove-orphans --wait`.
   Never `--no-deps` on the worker. A failed migration keeps the API unhealthy, so `--wait` fails and the worker does not
   start against a half-migrated schema.
6. CLAUDE: verify: `/v1/keys` 200, the operator UI loads, `docker ps` shows every container up and `admin-api` healthy,
   `docker logs --since 5m admin-worker` shows no `Job ... failed`, the outbox query in section 9 returns zero stuck.
7. CLAUDE: keep the three newest `admin-panel:<sha>` images; remove older ones with `docker rmi <tag>` by name (never
   `docker image prune -a`).

Rollback:

1. CLAUDE: if the new version applied no migration (or only additive ones), set `IMAGE_TAG` back to the previous sha and
   run the same `up -d --wait`. The old code then runs against the newer schema; check the migration list from step 2
   first.
2. If a migration was not additive, or data was damaged: stop worker, web and API; restore the pre-release database dump
   (section 7, restore over live data); set the old `IMAGE_TAG`; start. Everything written after the backup is lost
   (licence revisions, invoices, payments), so say so to the OWNER before doing it.
3. There are no down migrations in this repo. A migration is forward-only.

`IMAGE_TAG` and the last good sha are written into a log line in `/opt/admin-panel/releases.log` on every release (date,
sha, who, outcome).

## 11. Repo changes that precede go-live (CLAUDE)

Each one is a separate small PR to `master` with tests where code changes. None is done by this PR.

| # | Change | Why | Blocks go-live |
| --- | --- | --- | --- |
| R1 | `apps/admin-web/server.js` trusts a configured proxy (`TRUSTED_PROXY_ADDRESSES`) and keeps its `X-Forwarded-For`, with a spec | Without it every operator shares one login throttle bucket and the audit shows the proxy's address | **Yes**. Done in PR `web-trust-proxy` |
| R2 | `infra/production/`: multi-stage `Dockerfile` (non-root), `docker-compose.yml`, `Dockerfile.caddy` (pinned Caddy, the DNS module, `caddy-ratelimit`), `Caddyfile`, `app.env.example`, `prod.env.example`, `backup.sh`, `monitor.sh`, `release.sh`; a CI step that builds the image | Staging's image cannot be reused (section 5); all scripts must be reviewed in git, not typed on the server | **Yes** |
| R3 | A web healthcheck in compose (`fetch` of `/` on 3100), a `.dockerignore` check that `.env*` and `.keys*` never enter the image context | Staging has no web healthcheck | No |
| R4 | A worker heartbeat (`worker_heartbeat` row, `GET /health/worker`) and a check for it in `monitor.sh` | Code done; the `monitor.sh` check is item 6 of section 9 | Done in code |
| R5 | An audited owner endpoint to drop a compromised key at once (fresh TOTP), with a spec | Section 8: done, `POST /admin/v1/keys/:keyId/revoke` | Done |
| R6 | A readiness route that runs `select 1`, used by the uptime check instead of `/v1/keys` | Done: `/health` runs `SELECT 1` and answers 503 when it fails | Done |
| R7 | After a real deploy, turn this plan into `docs/production-runbook.md` with what was actually rehearsed | A plan is not a runbook | After go-live |

The rehearsal (step R2 above) means: build the images and run the whole stack on a throwaway VPS or a laptop with a test
domain, with a staging-only Cloudflare token, and walk sections 5, 7 and 8 end to end before the real VPS gets anything.
The rehearsal is a **separate** domain name and never uses production keys or data.

## 12. Go-live checklist

Order matters. Tick each with the date and who did it.

1. OWNER: decisions 1 to 3 answered, VPS and DNS token created (sections 1 and 2).
2. CLAUDE: R1 and R2 merged; the rehearsal on a throwaway host passed, including the restore drill with its success criteria.
3. OWNER: `prod.env` and `app.env` written on the VPS, mode 600; `docker compose config` shows no errors.
4. CLAUDE: first start. `docker compose up -d --wait`; certificate obtained; `curl -sI https://admin.ald1n.com/v1/keys`
   answers 503 `no_key_set` (no key yet) over valid TLS.
5. OWNER: **billing values from the OWNER, real, not placeholders**: `BILLING_SELLER_NAME`, `_PIB`, `_MB`, `_ADDRESS`, `_ACCOUNT`,
   `BILLING_SELLER_VAT_STATUS` (is the company in the VAT system?), and for a non-payer `BILLING_VAT_NOTE` with the exact
   legal wording from the accountant. Until they are final, leave all five seller variables out (manual issuing then
   answers `422 seller_not_configured`, which is the safe state).
6. OWNER, with the accountant: **the EUR cash flag `BILLING_EUR_CASH` stays unset (off)** until the accountant answers the
   questions in billing.md. `BILLING_PAYMENT_CODE` stays at the default `221` only as a proposal; replace it when the
   accountant confirms. `BILLING_SEF_MODE=off`, `SEF_PROVIDER=noop`, `INVOICE_PDF_PROVIDER=noop`.
7. First key: section 8, "First production key". Production product builds are made after this.
8. Mail: `MAIL_PROVIDER=noop`. A real mailer does not exist in the code (only `noop` is accepted). Consequences with `noop`:
   invoice e-mails and overdue reminders end `failed` with `email_not_configured`, and silent-installation alerts reach nobody.
   An owner invite is not e-mailed either: the code is shown on the subscription page for the OWNER to hand over (72 hours).
   A real mail provider is new work (**open decision 8**).
9. CLAUDE: check in the POS and hotel repos that production builds take the production URL and root key set, that they
   walk the key chain, and that the staging URL cannot be reached from a production build (section 3).
   **Warning: after the first rotation or revoke, do NOT copy the signed envelope from `GET /v1/keys` into a new gateway
   pin.** Pin the bare `{ issued_at, keys }` as in section 8, "Pinning a gateway after a rotation", until the gateway
   fix is installed (`FIXED IN: <version TBD>`).
10. OWNER: operator bootstrap, in a terminal on the VPS (the command needs a TTY for the password prompt; the password
    needs 12 characters or more and never goes on a command line):
    ```
    docker compose --env-file /opt/admin-panel/prod.env -f /opt/admin-panel/repo/infra/production/docker-compose.yml \
      exec -w /app/apps/admin-api admin-api node dist/operators/bootstrap-owner.js --email <owner e-mail> --name "<name>"
    ```
    Add the printed `otpauth://` URI to an authenticator app at once (shown once). The command refuses to run when any
    operator already exists. Add a second authenticator device or a recovery plan before leaving the page (**open decision 9**:
    there is no recovery documented for a lost TOTP).
11. OWNER: log in at `https://admin.ald1n.com`, create a second operator for a deputy if the OWNER wants one
    (`operator.manage`, TOTP on both writes).
12. CLAUDE: client address check: read the `operator.login` audit entry; `ip` is the OWNER's public address (R1 worked).
    Send two wrong passwords from another address and confirm a different login bucket.
13. OWNER: first product (`pos`, and the hotel product later) and its service tokens, from the README section "Staging na NAS-u:
    povezivanje POS-a kao deteta", with production values; tokens are shown once and go to the POS production environment,
    never into git or chat. When a gateway is pinned for this product, use the bare key set (section 8), not the envelope.
14. First invite: the first customer, a plan, a subscription, then **Pozivnica za vlasnika** on the subscription page; the
    code is valid for 72 hours and is handed over by the OWNER in person or by phone.
15. CLAUDE: `BILLING_AUTO_INVOICE` stays `false`. It is turned on only after the OWNER approves in writing and the
    steps in billing.md ("Staging first-run checklist") were read against production's real subscriptions: the first tick
    issues an invoice for every eligible subscription at once, and invoice numbers cannot be handed back.
16. CLAUDE: run `backup.sh`, then the restore drill once on the live data; write down the recovery time.
17. CLAUDE: HSTS: after seven days with no mixed-content or TLS complaints, raise `max-age` to 31536000 and redeploy Caddy.
18. CLAUDE: dashboard and monitoring pass; every external check in section 9 is green and one forced failure (stop the
    worker for 15 minutes in the rehearsal) produced an alert.

## 13. Open decisions for the OWNER

Illustrated version for the OWNER, with options, recommendations and a copy-out button: [production-decisions.html](production-decisions.html).

1. Hosting: a small EU VPS (recommended) or the NAS; provider and region; who pays; who may SSH in.
2. Where is the `ald1n.com` DNS zone hosted? Who creates the ACME token (Cloudflare is only an assumption)?
3. Delegate `_acme-challenge` to a separate zone so the token cannot edit the main zone, or accept a zone-wide token?
4. Is key separation enough, or does the licence need a literal `issuer` claim (Platform-Kit change)?
5. How long must invoices, payments and bank imports be kept (accountant), and so how long the monthly backups?
6. Off-site backup store and monitoring services (bucket or SFTP; UptimeRobot / Better Stack / healthchecks.io or others).
7. Key rotation cadence (yearly plus on suspicion is the proposal) and who is allowed to rotate.
8. Alert channel for silent installations and for the monitor (e-mail, Telegram, other), and whether a real mail provider
   is built before or after go-live.
9. TOTP recovery: a second authenticator device or a second owner operator, because no recovery path exists in the docs.
10. Billing data: seller name, PIB, MB, address, bank account, VAT status, the VAT exemption wording, the payment code,
    and the accountant's answers on EUR cash. SEF stays off until the SEF API key, the adapter and the demo-environment tests
    exist (billing.md, "Switching to a real provider").
11. When `BILLING_AUTO_INVOICE` is switched on, and whether the first batch may be issued unattended.
12. Whether the production POS cloud-api is on this VPS, on another host, or on the LAN, because it decides where the
    hosted-service tokens are used from and whether `/v1/*` rate limits suit it.
13. Maintenance window for releases and what an acceptable outage is.

## 14. Assumptions in this plan

- The `ald1n.com` zone is at Cloudflare; the registrar and DNS panel can add an A record and a CAA record.
- A 2 vCPU / 4 GB / 40 GB VPS is enough for the Next.js build, Postgres and three Node processes; no load was measured.
- Prices, provider names and the current Caddy, `caddy-dns` and `caddy-ratelimit` syntax and versions were not checked.
- `user: 1000:1000` can write the keys volume and Next.js starts as a non-root user without write access to `.next`; to verify in the rehearsal.
- The multi-stage production image can be built on the VPS from the public repo without any registry login.
- Docker's userland proxy keeps the real client address on IPv4 for published ports 80 and 443.
- The POS and hotel gateways embed the root key set, walk the key chain with `?since=` and trust Let's Encrypt; not checked in their repos.
- Serbian accounting retention (10 years) and the legal wording of the VAT note are the accountant's to confirm.
- The immediate key drop (`POST /admin/v1/keys/:keyId/revoke`) is covered by e2e specs; rehearse it on staging before production.
- Nothing in this document was executed; no server, DNS record, NAS container or GitHub setting was changed.
