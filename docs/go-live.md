# Go-live: Central Admin on admin.ald1n.com

Aktuelna lista je [docs/go-live-checklist.md](go-live-checklist.md).

Day-one order, from an empty NAS to a verified first licence. This is a procedure. Nothing in it has been run, and running it is a
separate decision. The details live in the linked documents (several are in Serbian); this page fixes the order and says how to
check each step and how to undo it.

Decisions this page assumes (owner, locked): Central Admin at `admin.ald1n.com` through a Cloudflare Tunnel on the NAS, DNS zone in
Cloudflare; POS restaurant admin-web at `pos.ald1n.com`; alerts through Telegram; off-site backup to
Google Drive; key rotation by the owner only, TOTP in Google Authenticator. Billing stays off until the accountant answers.

Decided by the owner on 2026-12-23: there is NO Cloudflare Access in front of the admin ("Ne, samo prijava sa TOTP kodom"): the admin is
protected by operator login (password and TOTP) and the in-app rate limits only. Open decision 8 of the plan (where the production POS
cloud-api runs) is closed with "Isti NAS, drugi tunel": the POS cloud-api stays on the same NAS behind its own tunnel, and the admin gets
its own second tunnel, `admin-prod`. Because there is no Access policy, both `/v1/*` and the operator web (login page and BFF `/api/*`) are
reachable through the tunnel hostname; `/admin/v1/*` is not routed to the API by the tunnel (it ends at Next with a 404) and is reached only
by `admin-web` over the internal network. What protects the login is listed in the
[checklist, section 2](go-live-checklist.md#2-cloudflare-tunel-i-waf-bez-access-a).

Anything the repo cannot confirm is marked **unverified**. No secret, token or real id appears here; angle brackets are placeholders.

Sources: [production-deploy-plan.md](production-deploy-plan.md) (Serbian, sections 2, 6, 7, 8, 12), [runbooks/key-rotation.md](runbooks/key-rotation.md),
[alerts.md](alerts.md), [backup-restore.md](backup-restore.md), [owner-daily-flow.md](owner-daily-flow.md),
[contracts/signed-license-check.md](contracts/signed-license-check.md), [installation-api.md](installation-api.md),
[admin-api.md](admin-api.md), and `infra/production/` ([docker-compose.yml](../infra/production/docker-compose.yml),
[prod.env.example](../infra/production/prod.env.example), [app.env.example](../infra/production/app.env.example)).

Shorthand used below:

```
C="docker compose --env-file /volume1/docker/admin-prod/prod.env -f <repo>/infra/production/docker-compose.yml"
```

`<repo>` is the checkout on the NAS. The `/volume1/docker/admin-prod` path is an assumption for Synology (compose file header).

## Before step 1: known blockers

1. The production `Dockerfile` exists (`infra/production/Dockerfile`, build steps in `infra/production/README.md`) but has never been
   built or run: no Docker was available when it was written. Where it is built is still an open decision (plan, section 5 and open
   decision 2). Step 1 cannot start until the image `admin-panel:<sha>` exists on the NAS and has passed the first smoke run.
2. `infra/production/` has no `monitor.sh`, `notify.sh` or `release.sh` (plan, R2). The production backup scripts are in
   `infra/production/backup/` (step 10). `infra/backup/` is staging-only (age, staging container names); do not use it on production.
3. The production backup sends a Telegram message on failure only when `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set in `backup.env`,
   and that delivery has never been tried (Pi-hole may block `api.telegram.org`). A night in which the backup does not run at all is caught two
   ways: the API alarm "backup older than 26 h" (needs `BACKUP_STATUS_FILE`, set in `docker-compose.yml`; AP #158) and, once the owner has an
   account, the external dead-man ping `PING_URL` in `backup.env` (step 10, open decision 4). The first works without any outside account.
4. The Telegram bot, its token and the chat id must exist before step 1 starts the stack. In production the API and worker refuse to start
   unless `ALERT_PROVIDER=telegram` and `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set and well-formed (the production gate). Create the bot
   first with [runbooks/telegram-alert-bot.md](runbooks/telegram-alert-bot.md), sections 1 and 2. Step 8 only tests delivery.

## The table

| # | Step | Who | Command or UI path | Expected result | How to verify | Rollback |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Deploy stack and tunnel | Owner (Cloudflare, NAS files) then Claude (start, checks) | See [step 1](#step-1-deploy-stack-and-tunnel) | Five containers up. `/v1/*` reaches the API, everything else reaches the operator web login. No Access policy. | `curl -si https://admin.ald1n.com/v1/keys`, `/admin/v1/dashboard`, `/` | `$C down` (never `-v`) |
| 2 | First operator and TOTP | Owner | See [step 2](#step-2-first-operator-and-totp) | One `owner` operator, TOTP in Google Authenticator, login works. | Login at `https://admin.ald1n.com` | Not possible once it exists. Fix inside the app. |
| 3 | Rotate the first production signing key | Owner (TOTP), Claude watches | UI: Keys page, "Rotiraj ključ". See [step 3](#step-3-first-signing-key) | `201 { newKeyId }`. `/v1/keys` goes from 503 to 200. | `curl -s https://admin.ald1n.com/v1/keys` | No un-rotate. See step 3. |
| 4 | Pin the root key set into the gateway and hub builds | Claude builds, owner approves | See [step 4](#step-4-pin-the-root-key-set) | Production builds carry the bare `{issued_at, keys}` and the production address. | Gateway starts, licence status is not `no_trusted_keys` | Re-pin the previous value. A pin is public data. |
| 5 | Product manifests, service tokens, plans | Owner (tokens, plans), product (publishes) | See [step 5](#step-5-manifests-tokens-and-plans) | Product page shows modules and limits. A plan exists. | Product page, "Servisni tokeni" and catalogue | Revoke the token. Archive or edit the plan. |
| 6 | First client and first licence | Owner | Clients, "Novi klijent", then "Nova pretplata", then "Nova instalacija". See [step 6](#step-6-first-client-and-subscription) | A test client with a `trial` subscription and a one-time activation code. | Subscription page shows the installation as pending | Cancel the subscription. |
| 7 | Trial activation of one installation | Owner or product, Claude verifies | See [step 7](#step-7-trial-activation) | Installation `active`, licence revision 1 signed by the active key. | Installation page, `/v1/licenses/check` | Revoke the installation, cancel the subscription. |
| 8 | Telegram test message | Owner (bot), Claude (trigger) | See [step 8](#step-8-telegram-test) | A "worker stale" message, then "Oporavljeno". | Messages in the Telegram chat, API log | Put the previous token and chat id back in `app.env`, `$C up -d`. Never `noop` or unset: the gate refuses that start. |
| 9 | Hotel hub: pinned key set, service token, activation | Owner (all settings and the activation code), Claude (read-only verification, nothing on production) | See [step 9](#step-9-hotel-hub) | Hub holds the pinned set, the `hosted_service` token and the activation code. Its licence check answers with a verified `signed` block. | `POST /v1/licenses/check` with fresh `nonce` and `installationId`; verify `signed` against `/v1/keys` | Revoke the token, unset the hub variables. See step 9. |
| 10 | Backup run and restore tests | Owner (two age key pairs, Drive, runs the restore tests), Claude (runs the backup only) | See [step 10](#step-10-backup-and-restore-drill) | `BACKUP OK`, then `RESTORE TEST OK` and `KEYS RESTORE TEST OK`. `.age` and `.sha256` files for the database in `daily/` and for the keys in `keys/daily/` on Drive. | Exit codes, Drive folders, test timing | Nothing live is touched. |
| 11 | Final checklist | Owner and Claude | [Final checklist](#final-checklist) | Every box ticked and dated. | Each line has its own check | n/a |

## Step 1: deploy stack and tunnel

Doc: plan sections 2, 5, 6 and 12 (items 1 to 4, 10).

Owner, in Cloudflare (menu names change, so these are **unverified** against the current dashboard):

1. Zero Trust, Networks, Tunnels: create a tunnel `admin-prod` of type Cloudflared (the second tunnel on this NAS, separate from the POS tunnel). Copy only the token.
2. Public hostnames, most specific first: `admin.ald1n.com` path `^/v1/` to `http://admin-api:4100`, then `admin.ald1n.com` with no path to
   `http://admin-web:3100`. That the path field accepts a regular expression is **unverified**; the checks below prove it.
3. No Access application and no Bypass rule: the owner decided against Cloudflare Access. Installations call `/v1/*`, and the operator login is
   protected by password, TOTP and the in-app limits. Optional and recommended, since nothing else sits in front: a WAF rate-limit rule on
   `/api/auth/login` (plan, section 2, item 7).
4. SSL/TLS: Always Use HTTPS on. HSTS at `max-age` 3600 without `includeSubDomains` and `preload`; raise it after a week (step 11).

Owner, on the NAS:

```
install -m 600 /dev/null /volume1/docker/admin-prod/prod.env
install -m 600 /dev/null /volume1/docker/admin-prod/app.env
```

Fill `prod.env` (`POSTGRES_PASSWORD` as hex, `IMAGE_TAG`, `TUNNEL_TOKEN`) and `app.env` from the two `.env.example` files. In `app.env` keep the
billing lines exactly as in the example: `BILLING_AUTO_INVOICE=false`, `BILLING_SEF_MODE=off`, `SEF_PROVIDER=noop`,
`INVOICE_PDF_PROVIDER=noop`, `MAIL_PROVIDER=noop`, and no `BILLING_EUR_CASH`. The alert block is different: `ALERT_PROVIDER=telegram` stays as in the
example and the owner fills `TELEGRAM_BOT_TOKEN` (form `<digits>:<secret>`) and `TELEGRAM_CHAT_ID` (an integer, negative for a group) before the first
`$C up -d`. Left empty, the first start fails (the gate lists the variable names, never the values). Generate each secret on the server, never in chat.
Enable NTP in DSM (the API accepts signed requests only within 5 minutes of its own clock).

Claude, start and check (read `$C config` on screen only, it prints expanded values):

```
$C config > /dev/null
$C up -d --remove-orphans
```

| Check | Command | Expected |
| --- | --- | --- |
| Public API through the tunnel | `curl -si https://admin.ald1n.com/v1/keys` | `503` with `no_key_set`, valid TLS |
| Operator path is not public | `curl -si https://admin.ald1n.com/admin/v1/dashboard` | `404` from Next, not `401` from the API |
| UI serves its own login, no Access | `curl -si https://admin.ald1n.com/` | `200`, or a redirect to the admin-web `/login`; never a Cloudflare Access page |
| Containers | `$C ps` | Five up, `admin-api` healthy |

Rollback: `$C down`. Never `down -v`, which deletes the `keys` and `pgdata` volumes. Remove the public hostname rules in Cloudflare to take the
site offline at once. Container Manager emails "stopped unexpectedly" on every stop (plan, section 1); expect it.

## Step 2: first operator and TOTP

Doc: plan section 12 item 10; README, "Prvi vlasnik". Owner only, in a terminal on the NAS (the command asks for the password on a TTY; 12 or more
characters, never on the command line):

```
$C exec -w /app/apps/admin-api admin-api node dist/operators/bootstrap-owner.js --email <owner email> --name "<owner name>"
```

It prints one `otpauth://` URI. Add it to Google Authenticator at once; it is shown once. The command refuses to run if any operator already exists.
Then sign in at `https://admin.ald1n.com` (password and a six-digit code; there is no Access step).

Open decision 5 (TOTP recovery) is answered by a command in the container, no HTTP route. An operator who lost the device runs, in a terminal on the NAS
(password typed on the TTY, never on the command line):

```
$C exec -w /app/apps/admin-api admin-api node dist/operators/reset-totp.js --email <operator email>
```

It asks for that operator's own password, then replaces the TOTP secret, ends all of that operator's sessions and API keys (new MCP keys needed), and prints a
new `otpauth://` URI once. Wrong password, unknown email and a disabled operator give the same refusal. The audit trail gets `operator.totp_reset`
(actor system, `via: cli`). Keep the authenticator synced to a second device or account as the first line; this command is the last resort.

Verify: login succeeds. The login writes an audit event `operator.login`, and after the first rotation the audit event `key.rotate` as well; either
must show the owner's public address in `ip`, not `172.30.98.x` (plan, item 12). If it shows a
container address, the client-address chain in plan section 4 is not working; stop and fix before going on.

## Step 3: first signing key

Doc: [runbooks/key-rotation.md](runbooks/key-rotation.md) (owner only). Until this step the API has no active key, so `GET /v1/keys` and
`POST /v1/licenses/check` both answer `503` (`no_key_set`, `no_signing_key`; see the deploy note in
[signed-license-check.md](contracts/signed-license-check.md)).

1. Owner: UI, Keys page ("Ključevi"), "Rotiraj ključ", "Nastavi", then a fresh TOTP code that is not the one used to log in. API alternative:
   `curl -s -X POST https://admin.ald1n.com/admin/v1/keys/rotate -H "Authorization: Bearer <TOKEN>" -H "X-TOTP: <CODE>"` (token from `POST /admin/v1/auth/login`).
2. Expected: `201 { newKeyId }`. The first rotation on an empty database has no predecessor; the new key signs its own set. That set is the root
   that products pin in step 4.
3. Verify: `curl -s https://admin.ald1n.com/v1/keys` returns `200`, one set, one key with `active_until: null`. Dashboard `keys.activeKeyId` equals `newKeyId`.
   The audit page shows a `key.rotate` event whose `ip` is the owner's public address (this is the client-address check from step 2).

Rollback: there is no un-rotate (the controller has only `rotate` and `revoke`). A failed rotation rolls back by itself. `503 signing_key_unavailable`
means a `.pem` is missing: restore it from the key archive, never generate a replacement (runbook, section 7).

Gap: from now until the first backup (step 10) the private key exists only on the NAS. The production backup needs at least one `signing_key` row with its
`.pem` in the keys archive, which exists after this step, so the first backup can run right after step 3 (set up `backup.env`, the two recipient files and `age` first). Before step 7 the
database restore test refuses a restore in which `installation`, `subscription` and `license` are all empty; the owner may run it once with `RESTORE_ALLOW_EMPTY=1`.

## Step 4: pin the root key set

Doc: [installation-api.md](installation-api.md), "Pinning the root set"; plan section 8. Claude, in the POS and hotel repos, before any production build.

Pin the **bare form** `{issued_at, keys}` from the current set, not the signed envelope:

```
curl -s https://admin.ald1n.com/v1/keys | jq -c '{issued_at: .payload.issued_at, keys: .payload.keys}'
```

Without `jq`: `node -e "fetch(process.argv[1]).then(r=>r.json()).then(e=>console.log(JSON.stringify({issued_at:e.payload.issued_at,keys:e.payload.keys})))" https://admin.ald1n.com/v1/keys`.
Compare `issued_at` with `latestKeySetIssuedAt` from `GET /admin/v1/keys` (operator token). Put the value on one line (JSON or base64) in:

| Build | Variable | Accepts the envelope? |
| --- | --- | --- |
| Hotel API | `HOTEL_ROOT_KEYSET` | Since commit `17a41b2` (19 Dec 2026). Older builds need the bare form. |
| Hub | `HUB_ROOT_KEYSET` | Since `17a41b2`. |
| POS gateway | `CENTRAL_ADMIN_ROOT_KEYSET` | Parser takes both (`apps/site-gateway/src/licensing/licence-manager.ts:116-143`), but a signed set is refused once it is signed by a key that the same set retires (after a rotation). Use the bare form. |

The production builds must also carry `https://admin.ald1n.com` and must not be able to reach the staging address (plan, section 3). Read in the POS
and hotel code on 2026-12-23: the POS gateway walks the chain with `?since=` (`licence-manager.ts:528-556`) and takes the key set it receives at
activation as a signed envelope (`:393`); the hotel hub walks `?since=` (`apps/hotel-hub/src/licensing/central-admin.client.ts:290-301`) and its production
guard requires exactly `https://admin.ald1n.com`. That the POS gateway build is locked to the production address is **unverified**: the gateway reads
`CENTRAL_ADMIN_URL` from its environment and refuses plain http unless `CENTRAL_ADMIN_ALLOW_INSECURE=1` (`apps/site-gateway/src/config/index.ts:35-39`).

Verify: the gateway starts without a key-set error, the POS licence status is not `no_trusted_keys`, the hotel API starts (a bad pin makes it exit with
`HOTEL_ROOT_KEYSET is not a valid key set`). Rollback: set the previous value and restart. The pin is public data; never paste a `.pem`.

## Step 5: manifests, tokens and plans

Doc: [owner-daily-flow.md](owner-daily-flow.md), part 2; README, "Staging na NAS-u: povezivanje POS-a kao deteta" (staging wording, same steps);
[admin-api.md](admin-api.md), manifests.

1. Owner: Products, "Novi proizvod": key `pos`, expiry `hard_lock`, delivery `hosted` and `on_prem`, default lease and grace. Hotel later, same way.
2. Owner: on the product page, "Servisni tokeni", "Novi token", twice: role `hosted_service` and role `product_publisher`. Each needs its own fresh TOTP code.
   A token is shown once. Store it on the product's server env, never in git or chat. Variable names, read in the POS code (same code on staging and production):
   `CENTRAL_ADMIN_SERVICE_TOKEN` (with `CENTRAL_ADMIN_URL`) in the cloud-api environment (`apps/cloud-api/src/modules/parent-link/parent-link.config.ts:4-5`), and
   `CENTRAL_ADMIN_PUBLISHER_TOKEN` only for the `publish:manifest` run (`apps/cloud-api/src/scripts/publish-manifest.ts:8`), not as a standing server variable.
   Hotel: `HOTEL_PUBLISHER_TOKEN` for `scripts/publish-manifest.mjs`.
3. The product starts with the publisher token and publishes its manifest (`POST /v1/products/<productKey>/manifests`; the version must increase).
4. Owner: on the product page "Novi plan", pick modules and limits, set the price.

Verify: the product page no longer says "Manifest još nije objavljen" and lists modules; the plan exists. Rollback: delete the token under "Servisni tokeni"
(`DELETE /admin/v1/products/<id>/service-tokens/<tokenId>`, **unverified** path; use the UI). A manifest cannot be unpublished; a wrong one is fixed with a newer version.

## Step 6: first client and subscription

Doc: [owner-daily-flow.md](owner-daily-flow.md), parts 3 to 5. Owner. Use a clearly named test client (for example `TEST go-live`), because the API has
no client delete.

1. Clients, "Novi klijent".
2. On the client, "Nova pretplata": product `pos`, the plan from step 5, status `trial`, period start and end.
3. On the subscription, "Nova instalacija". The activation code appears once; keep it for step 7.

Verify: the subscription page shows the installation as pending. Rollback: set the subscription to `cancelled`.

## Step 7: trial activation

Doc: [installation-api.md](installation-api.md), `POST /v1/installations/activate`. The product enters the code (the normal path). Without a product,
activation by hand needs a public Ed25519 key as 32 bytes of base64url; this one-liner makes one and discards the private half, so the installation can never sign
a heartbeat and is only good for this check:

```
node -e "const {publicKey}=require('crypto').generateKeyPairSync('ed25519');console.log(publicKey.export({format:'der',type:'spki'}).subarray(12).toString('base64url'))"
curl -s -X POST https://admin.ald1n.com/v1/installations/activate -H "Content-Type: application/json" -d '{"code":"<ACTIVATION_CODE>","publicKey":"<PUBLIC_KEY>"}'
```

Expected: `200` with `installationId`, `license` and `keySet`. Wrong code is `404 activation_code_unknown`, a used or expired one `409 activation_code_used`.

Verify, Claude:

1. Installation page shows licence revision 1, status `trial`, with a `key_id` equal to the active key from step 3.
2. Signed check, with the `hosted_service` token from step 5 (needs a fresh `nonce` of 16 to 64 characters from `[A-Za-z0-9_-]`):
   `curl -s -X POST https://admin.ald1n.com/v1/licenses/check -H "Authorization: Bearer <HOSTED_SERVICE_TOKEN>" -H "Content-Type: application/json" -d '{"clientId":"<CLIENT_ID>","nonce":"<NONCE>"}'`.
   `signed.key_id` must equal the active key and `signed.payload.nonce` must equal the one sent.
3. Public address in the audit is the real one (it was checked in step 2; look at this call too).

Rollback: Installations, revoke the installation (`POST /admin/v1/installations/<id>/revoke`), set the subscription to `cancelled`. The test client and licence
rows stay, which is why step 6 names them as tests.

## Step 8: Telegram test

This step is MANDATORY before production, and the configuration is NOT done here: it is done in step 1, before the first start. The production gate
refuses to start the API and the worker unless `ALERT_PROVIDER=telegram` and both `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are set and well-formed.
Without alerts there would be no alarm for an outbox event that keeps failing (a suspended subscription could then keep a VALID licence while nobody
knows) and no Telegram alarm for a failed backup. The worker never gives up on such an event; the alarm
(`stuck-outbox-alerts`, after `STUCK_OUTBOX_AFTER_ATTEMPTS`, default 10, about 17 minutes) is the only thing that tells a human. See [alerts.md](alerts.md).
This step proves that a message really arrives.

Doc: [alerts.md](alerts.md). Owner created the bot with `@BotFather` and wrote the token and chat id into `app.env` on the server (mode 600) in step 1. The three lines
are in `infra/production/app.env.example`; the values are set on the server only:

```
ALERT_PROVIDER=telegram
TELEGRAM_BOT_TOKEN=<set on the server only>
TELEGRAM_CHAT_ID=<chat id>
```

The gate checks the shape of the values, not whether Telegram accepts them, so a wrong but well-formed token starts fine and shows up here as `telegram_http_401`.
Pi-hole may block `api.telegram.org`; if the log shows `telegram_network`, compare
`Resolve-DnsName api.telegram.org -Server 192.168.1.199` with `-Server 1.1.1.1` and send the owner the exact domain for the whitelist.

Bot setup and a one-call test message (`POST /admin/v1/alerts/test`, owner only, once a minute): [runbooks/telegram-alert-bot.md](runbooks/telegram-alert-bot.md). Do that first.

Claude, trigger (the worker heartbeat alert fires when the last heartbeat is older than three minutes; the API checks every minute):

```
$C up -d                      # only if app.env changed: recreates api and worker with the new env
$C stop admin-worker          # wait about 4 minutes
$C start admin-worker
```

Expected: one worker-stale message in the chat, then one "Oporavljeno: worker ponovo javlja signal." after the worker restarts. Verify in `docker logs`
for `admin-api` (line `Worker heartbeat alert: 1 sent`) and in the chat. The stale-installation alert needs 48 hours of silence, so it cannot be tested on day one.

If the first token was wrong, the alert is retried on a slower schedule (15, 30, 60 min, then every `ALERT_RETRY_MAX_MINUTES`) and a corrected token delivers it by itself, with a "Alarm kasni" note. To resend at once, clear the state as described in alerts.md,
"Rucno brisanje stanja" (`DELETE FROM alert_state;`, which resends every alert for problems that still exist). Rollback: never switch alerts off. `ALERT_PROVIDER=noop`, an unset provider or `ADMIN_DEPLOY_ENV=staging` all either make the API and worker refuse to start or
disable the gate, so none of them is a rollback. If a token change broke delivery, put the previous token and chat id back in `app.env` (from the owner's password
manager) and run `$C up -d`; if the token is lost or revoked, issue a new one with `/revoke` in `@BotFather` ([runbooks/telegram-alert-bot.md](runbooks/telegram-alert-bot.md), section 8).
If the whole release is the problem, set the previous `IMAGE_TAG` in `prod.env` and run `$C up -d`, with the Telegram lines left in `app.env`.
Real Telegram delivery has never been tried in this repo (alerts.md, "Nije pokriveno"), so this is its first live run.

## Step 9: hotel hub

Doc: [contracts/signed-license-check.md](contracts/signed-license-check.md) (the answer the hub verifies), [installation-api.md](installation-api.md),
"Pinning the root set", [admin-api.md](admin-api.md). The hub is the hotel repo's hub server. The hotel repo is not part of this repository, so every hub
variable name below was read in the hotel repo (`origin/master`, 2026-12-23): `HUB_ROOT_KEYSET`, `HUB_CENTRAL_ADMIN_URL`, `HUB_CENTRAL_ADMIN_TOKEN`
(`apps/hotel-hub/src/licensing/central-admin.client.ts:169-170`, `:272`) and for the hotel API `CENTRAL_ADMIN_URL`, `HOTEL_ROOT_KEYSET`, `HOTEL_SECRET_KEY`
(`apps/hotel-api/src/licensing/licensing.config.ts:64-77`). The Admin Panel side (token role, endpoint, request and answer) is read from this repo.

Delivery order, hard rule: the Admin Panel with PR #45 (signed check) must be live before hub #14 goes out. An older Admin Panel rejects the
unknown request fields `nonce` and `installationId` with `422 unknown_field`, so the hub's very first check would fail. Step 1 deploys the current
`master`; confirm it includes PR #45 before starting this step. The check also needs the active signing key from step 3 (else `503 no_signing_key`).

Owner, on the hub server (nothing here goes in git or chat):

1. `PRODUCTION_ROOT_PUBLIC_KEYS` is not an environment variable: it is a constant in the hotel repo (`packages/hub-protocol/src/production-root.ts`), and the
   production guards of the hotel API and hub refuse a root that is not on it (`apps/hotel-hub/src/production-guard.ts:18`). Fill it from the first production
   signing key: the public part of the active key in `curl -s https://admin.ald1n.com/v1/keys` (step 3), through a hotel repo change. Never the private key, never a `.pem`.
2. Set `HUB_ROOT_KEYSET`, the pinned key set. Use the bare form `{issued_at, keys}` from step 4. The hotel hub also accepts the signed envelope since commit
   `17a41b2`; the bare form stays the recommendation.
3. Create the token: Admin UI, Products, product `hotel`, "Servisni tokeni", "Novi token", role `hosted_service`, with a fresh TOTP code. The API behind it is
   `POST /admin/v1/products/<productId>/service-tokens`. The token is shown once. Store it in the hub server env only. The variable name that holds it is
   `HUB_CENTRAL_ADMIN_TOKEN` (hotel repo, `central-admin.client.ts:170`).
   The product `hotel` must exist first (step 5, "Hotel later, same way"); that its manifest is published is **unverified** for the hub.
4. Set `HUB_CENTRAL_ADMIN_URL=https://admin.ald1n.com`.
5. Set `HOTEL_SECRET_KEY` (canonical base64url of exactly 32 bytes, `apps/hotel-api/src/licensing/secret-box.ts:21`; generate it on the server). Which of the two hotel services need it was not checked for the hub: see the hotel repo's `docs/produkcija-hub.md`.
6. Enter the activation code in the hub. The code is made the way step 6 makes one, for a hotel client (Clients, subscription, "Nova instalacija").
   How the hub UI takes the code, and whether it needs a hotel client with its own subscription, is **unverified**.

Claude does nothing on production. Verification is read-only and uses the hub's own check. The hub sends a fresh `nonce` (16 to 64 characters from
`[A-Za-z0-9_-]`) and the `installationId` with `POST /v1/licenses/check`. The answer carries `signed`. Verify it against `GET /v1/keys`:

| Check | Expected |
| --- | --- |
| `signed.format`, `payload.type` | `1`, `license_check` |
| `signed.key_id` | Equals the active key from step 3 (a rotated key means refetch `/v1/keys` once) |
| Signature | Ed25519 over the RFC 8785 canonical `payload`, base64url, verifies with that key's public part |
| `payload.product`, `client_id`, `installation_id`, `nonce` | Equal what the hub asked, nonce is the fresh one |
| `payload.expires_at` | `issued_at` plus 10 minutes. The hub allows 5 minutes of clock skew. |

How the hub answers each result (hub behaviour as given by the hotel session, not checked against its code):

| Check answer | Meaning | Hub |
| --- | --- | --- |
| `active` | Licence live | Takes modules and limits from `signed.payload` only |
| `none`, `suspended`, `expired` | Legitimate signed answers | Applies them. These are not faults. |
| `error` | Catalogue drift on the Admin Panel (`error_code`); the hub maps it to AdminPanelUnavailable | Keeps the last known state |
| `503 no_signing_key` or `503 signing_key_unavailable` | The Admin Panel has no usable key (step 3 or the key archive) | Keeps the last known state |
| `signed` missing or invalid | Fails closed | Treats the check as failed, never falls back to the unsigned fields |

Verify on the Admin Panel: the installation page shows the hotel installation `active`.

Rollback: delete the token under "Servisni tokeni" (`DELETE /admin/v1/products/<productId>/service-tokens/<tokenId>`, the controller has `GET`, `POST` and `DELETE :tokenId`),
unset the hub variables and restart the hub; with no valid token the hub keeps its last known state. A wrong pin is replaced by setting the previous value. Revoke the hotel
installation and cancel its subscription as in step 7 if the activation itself was wrong. The pinned set is public data.

## Step 10: backup and restore drill

Doc: [infra/production/backup/README.md](../infra/production/backup/README.md) (what each copy is, who holds which key, schedule, restore). Scripts: `infra/production/backup/backup.sh`,
`restore-test.sh`, `restore-test-keys.sh`. The age scripts in `infra/backup/` are staging-only; [backup-restore.md](backup-restore.md) describes them.

Owner, once: on the owner's own computer run `age-keygen` twice (one pair for the database, one for the signing keys). Only the public `age1...` lines go to the NAS, in two recipient
files; the two private keys go to the password manager and never to the NAS, Drive or the repo. Install the `age` binary on the NAS (DSM has no package for it). `rclone config` on the NAS with a `gdrive` remote, scope `drive.file`, OAuth screen "In production"
(in "Testing" the token expires in 7 days). The dead-man check (period 1 day, grace 6 hours, as in the backup README) needs the owner's account (open decision 4); `backup.sh` already pings `PING_URL` from `backup.env` (`/start`, success, `/fail`) and does nothing while it is unset.

First copy the scripts to a root-owned folder. The schedule and both restore tests run only from that copy, never from the repo clone (a clone that a normal user can edit would be root for that user; when run as root the scripts refuse a script, `lib.sh` or folder that is not root-owned and not writable by others). From the clone, once and after every change of the scripts: `sudo install -o root -g root -m 0755 -d /opt/admin-backup`, then `sudo install -o root -g root -m 0755 infra/production/backup/backup.sh infra/production/backup/restore-test.sh infra/production/backup/restore-test-keys.sh infra/production/backup/lib.sh /opt/admin-backup/` (DSM may lack `install`: see the README for the `cp`/`chown`/`chmod` form; unconfirmed). Then `backup.env` from `infra/production/backup/backup.env.example`, with the production names. Expected container names from compose
project `admin-prod` are `admin-prod-postgres-1` and `admin-prod-admin-api-1` (**unverified**; check `docker ps`). Set `PG_CONTAINER`, `KEYS_CONTAINER`, `RCLONE_REMOTE`
(with the colon, for example `gdrive:admin-prod-backup`; without it rclone writes to a local folder and nothing reaches Drive, so the scripts refuse it), `AGE_RECIPIENTS_FILE`, `KEYS_AGE_RECIPIENTS_FILE` and the paths. Schedule `sh /opt/admin-backup/backup.sh` in DSM Task Scheduler at 02:30 as in the README. The restore tests warn (WARN, exit code unchanged) when the newest copy is older than `RESTORE_WARN_AGE_HOURS` (default 48).

Claude, first run (on DSM `docker` usually needs root. Two ways, both unconfirmed on DSM and both root-equivalent: a user in the `docker` group, which is equivalent to root, or a NOPASSWD sudoers rule that names the exact script, with the scripts copied to a root-owned folder; never `sudo env ... sh`, because a NOPASSWD rule for `env` is a root shell. The README has the exact sudoers lines. When run as root the scripts ignore `DOCKER`, `AGE` and `RCLONE` from the environment and refuse tools that are not root-owned). The expected key id for the keys test is the one with `"active_until": null` in `GET /v1/keys`, step 3:

```
sudo env BACKUP_ENV=<path to backup.env> sh /opt/admin-backup/backup.sh; echo "exit: $?"
```

The restore tests need the owner's private keys. They are never given to Claude, never typed in chat and never stored as a file on the NAS. The owner runs both from the owner's own computer,
and the key goes over ssh into stdin (`AGE_IDENTITY=-`, the only form the scripts accept; a file path is refused). Over `sudo` see the README (pinned sudoers rule, `env_keep` for `AGE_IDENTITY`; unconfirmed on DSM). The README shows the exact commands:

```
ssh <nas> 'AGE_IDENTITY=- sudo -n /bin/sh /opt/admin-backup/restore-test.sh' < database-identity.txt
ssh <nas> 'AGE_IDENTITY=- EXPECTED_KEY_ID=<active key_id> sudo -n /bin/sh /opt/admin-backup/restore-test-keys.sh' < keys-identity.txt
```

Expected: `BACKUP OK`, exit `0`, `daily/` on Drive with the database `.dump.age` and `.sha256`, and `keys/daily/` with the keys `.tar.age` and `.sha256`. Then `RESTORE TEST OK`
with a table of row counts, and `KEYS RESTORE TEST OK`. Time the database test; that is the real recovery time. It restores into `<PG_DB>_restoretest` only and never touches the live database.

The tests do not prove the API issues licences from restored data. Do plan section 7, "Restore drill", steps 3 and 4 once (owner only) (a throwaway API on the restored data, `GET /v1/keys` equal to the live one, login with TOTP).

Rollback: nothing live changes. If the backup fails, fix and rerun; a failed run exits non-zero and sends a Telegram message only if the token is set. Never put a private age key on the NAS or on Drive.
Run the backup again after every rotation.

## Final checklist

Date and initial each line.

- [ ] Five containers up, `admin-api` healthy, `docker logs admin-worker` has no `Job ... failed`.
- [ ] `/v1/keys` public and valid TLS; `/admin/v1/*` is not routed to the API from outside (404 from Next); `/` shows the admin-web login, not an Access page.
- [ ] Owner operator works with TOTP; authenticator synced to a second device or account; recovery is the `reset-totp.js` command (step 2).
- [ ] One active signing key; `activeKeyId` on the dashboard matches `/v1/keys`.
- [ ] Production gateway and hub builds pin the bare key set and the production address.
- [ ] Manifest published, plan exists, both service tokens stored on the product server only.
- [ ] Trial installation activated; signed licence check returns the active `key_id`.
- [ ] Hotel hub live after PR #45, holds the bare pinned set and its own `hosted_service` token; a signed check verified.
- [ ] Telegram stale and recovery messages received.
- [ ] The backup failure alarm reached Telegram (one deliberate failing run, for example a wrong PG_CONTAINER in a copy of backup.env; Pi-hole may block api.telegram.org). A night when the backup does not start at all raises the API alarm "backup older than 26 h" about a day later; the faster external dead-man ping (`PING_URL`, step 10) needs the owner's account.
- [ ] External monitoring (task A6, the owner's account): worker dead-man ping `HEARTBEAT_PING_URL` in `app.env`, uptime probe on `GET /v1/keys`, backup `PING_URL` in `backup.env`. Setup and the stop-the-worker test: [runbooks/external-monitoring.md](runbooks/external-monitoring.md). Until then a dead NAS, or a dead API and worker together, raises no alarm anywhere.
- [ ] `BACKUP OK` after the latest rotation; `RESTORE TEST OK` and `KEYS RESTORE TEST OK`; recovery time recorded.
- [ ] Audit `key.rotate` (first rotation) shows the owner's real public address in `ip`.
- [ ] HSTS raised from 3600 to 31536000 after seven quiet days.
- [ ] Release note recorded (date, sha, who) in `/volume1/docker/admin-prod/releases.log` (plan, section 10).
- [ ] Section "What stays OFF" below matches `app.env` line by line.

## What stays OFF, and why

| Setting | Day-one value | Why |
| --- | --- | --- |
| `BILLING_EUR_CASH` | not set | Cash in EUR waits for the accountant's answers ([billing.md](billing.md)). Exactly `true` turns it on. |
| `BILLING_AUTO_INVOICE` | `false` | The first run would issue an invoice for every eligible subscription at once, and invoice numbers cannot be taken back. Owner approves in writing first. |
| `BILLING_SEF_MODE`, `SEF_PROVIDER` | `off`, `noop` | No SEF adapter, key or demo-environment tests exist. |
| `INVOICE_PDF_PROVIDER` | `noop` | Only `noop` exists. |
| `MAIL_PROVIDER` | `noop` | No real mailer exists in the code. Invoice and reminder emails end as `failed` with `email_not_configured`. The owner invitation is shown on the subscription page (valid 72 hours), not mailed. |
| `BILLING_SELLER_*` (five) | not set | All five or none. Until the real values are final, manual invoicing answers `422 seller_not_configured`. |
| `BILLING_PAYMENT_CODE` | default | The default `221` is only a proposal until the accountant confirms. |
| `THROTTLE_MULTIPLIER` | never | Test-only; it loosens every rate limit. |
| `ADMIN_WEB_INSECURE_COOKIES` | never | Without `Secure` the session cookie travels in clear text. |
| `DEMO_API_URL`, `DEMO_ADMIN_TOKEN` | empty | Demo restaurants are optional and need an internal address only. |
| `ALERT_PROVIDER` | `telegram` from the first start (never `noop`) | Not an "off" setting: the production gate refuses to start the API and worker with `noop`, unset or any other provider. Token and chat id go in before step 1. |
| HSTS `includeSubDomains`, `preload` | off | Other sites live under `ald1n.com`. |

## Unverified in this document

- Cloudflare dashboard menu names and the regular expression in the tunnel path field.
- The production image build (no `Dockerfile`), and that `user: 1000:1000` can write the `keys` volume and that the subnet `172.30.98.0/24` is free.
- Production container names for the backup scripts, and that the DSM busybox, the `age` binary (not in DSM, must be installed), `rclone` and `curl` run them (the README in `infra/production/backup/` says the same).
- That Cloudflare appends the visitor address to `X-Forwarded-For` (plan, section 14); step 2 checks it.
- Settled by reading code on 2026-12-23 (not run): the POS gateway parser takes the bare form and the signed envelope but refuses the envelope after a rotation, so the bare form stays the rule; POS and hotel clients walk the chain with `?since=`; the POS and hotel token variable names are in step 5 and step 9. Platform Kit `master` was read, the gateway pins `@platform/licensing` 0.3.0, and that difference was not checked.
- That the clients trust the Cloudflare certificate authority (not looked at), and the token delete path (the controller has `DELETE :tokenId`, UI preferred).
- The hub's handling of each check answer beyond `central-admin.client.ts`, and how the hub takes the activation code.
- That a Telegram alert for a failed backup is delivered, and the external uptime service (the owner's account, A6; both open).
- That Pi-hole lets `*.argotunnel.com` and `api.telegram.org` through.
