# Go-live: Central Admin on admin.ald1n.com

Day-one order, from an empty NAS to a verified first licence. This is a procedure. Nothing in it has been run, and running it is a
separate decision. The details live in the linked documents (several are in Serbian); this page fixes the order and says how to
check each step and how to undo it.

Decisions this page assumes (owner, locked): Central Admin at `admin.ald1n.com` through a Cloudflare Tunnel on the NAS with Cloudflare
Access in front, DNS zone in Cloudflare; POS restaurant admin-web at `pos.ald1n.com`; alerts through Telegram; off-site backup to
Google Drive; key rotation by the owner only, TOTP in Google Authenticator. Billing stays off until the accountant answers.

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

1. There is no production `Dockerfile` in the repo and the compose file needs the image `admin-panel:<sha>`. Where it is built is
   an open decision (plan, section 5 and open decision 2). Step 1 cannot start without that image.
2. `infra/production/` has no `backup.sh`, `monitor.sh`, `notify.sh` or `release.sh` (plan, R2). The backup scripts that exist are in
   `infra/backup/` and were written for staging container names (step 9).
3. A Telegram message when a backup fails does not exist (`FAIL_CMD` needs a script nobody has written). Backup alarms come from the
   dead-man `PING_URL` service, which is mandatory (step 9).

## The table

| # | Step | Who | Command or UI path | Expected result | How to verify | Rollback |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Deploy stack, tunnel and Access | Owner (Cloudflare, NAS files) then Claude (start, checks) | See [step 1](#step-1-deploy-stack-tunnel-and-access) | Five containers up. `/v1/*` public, everything else behind Access. | `curl -si https://admin.ald1n.com/v1/keys`, `/admin/v1/dashboard`, `/` | `$C down` (never `-v`) |
| 2 | First operator and TOTP | Owner | See [step 2](#step-2-first-operator-and-totp) | One `owner` operator, TOTP in Google Authenticator, login works. | Login at `https://admin.ald1n.com` | Not possible once it exists. Fix inside the app. |
| 3 | Rotate the first production signing key | Owner (TOTP), Claude watches | UI: Keys page, "Rotiraj ključ". See [step 3](#step-3-first-signing-key) | `201 { newKeyId }`. `/v1/keys` goes from 503 to 200. | `curl -s https://admin.ald1n.com/v1/keys` | No un-rotate. See step 3. |
| 4 | Pin the root key set into the gateway and hub builds | Claude builds, owner approves | See [step 4](#step-4-pin-the-root-key-set) | Production builds carry the bare `{issued_at, keys}` and the production address. | Gateway starts, licence status is not `no_trusted_keys` | Re-pin the previous value. A pin is public data. |
| 5 | Product manifests, service tokens, plans | Owner (tokens, plans), product (publishes) | See [step 5](#step-5-manifests-tokens-and-plans) | Product page shows modules and limits. A plan exists. | Product page, "Servisni tokeni" and catalogue | Revoke the token. Archive or edit the plan. |
| 6 | First client and first licence | Owner | Clients, "Novi klijent", then "Nova pretplata", then "Nova instalacija". See [step 6](#step-6-first-client-and-subscription) | A test client with a `trial` subscription and a one-time activation code. | Subscription page shows the installation as pending | Cancel the subscription. |
| 7 | Trial activation of one installation | Owner or product, Claude verifies | See [step 7](#step-7-trial-activation) | Installation `active`, licence revision 1 signed by the active key. | Installation page, `/v1/licenses/check` | Revoke the installation, cancel the subscription. |
| 8 | Telegram test message | Owner (bot), Claude (trigger) | See [step 8](#step-8-telegram-test) | A "worker stale" message, then "Oporavljeno". | Messages in the Telegram chat, API log | `ALERT_PROVIDER=noop`, `$C up -d` |
| 9 | Backup run and restore drill | Owner (age key, Drive, ping), Claude (runs) | See [step 9](#step-9-backup-and-restore-drill) | `BACKUP OK`, then `DRILL OK`. Three `.age` files on Drive. | Exit codes, Drive folders, drill timing | Nothing live is touched. |
| 10 | Final checklist | Owner and Claude | [Final checklist](#final-checklist) | Every box ticked and dated. | Each line has its own check | n/a |

## Step 1: deploy stack, tunnel and Access

Doc: plan sections 2, 5, 6 and 12 (items 1 to 4, 10).

Owner, in Cloudflare (menu names change, so these are **unverified** against the current dashboard):

1. Zero Trust, Networks, Tunnels: create a tunnel `admin-prod` of type Cloudflared. Copy only the token.
2. Public hostnames, most specific first: `admin.ald1n.com` path `^/v1/` to `http://admin-api:4100`, then `admin.ald1n.com` with no path to
   `http://admin-web:3100`. That the path field accepts a regular expression is **unverified**; the checks below prove it.
3. Access: a Self-hosted application on `admin.ald1n.com` with an Allow rule for the owner's email only, for every path except `/v1/*`
   (two applications, or one with a Bypass for `^/v1/`; the exact form is **unverified**). Installations call `/v1/*`, so it stays public.
   Access must be working before the first operator exists.
4. SSL/TLS: Always Use HTTPS on. HSTS at `max-age` 3600 without `includeSubDomains` and `preload`; raise it after a week (step 10).

Owner, on the NAS:

```
install -m 600 /dev/null /volume1/docker/admin-prod/prod.env
install -m 600 /dev/null /volume1/docker/admin-prod/app.env
```

Fill `prod.env` (`POSTGRES_PASSWORD` as hex, `IMAGE_TAG`, `TUNNEL_TOKEN`) and `app.env` from the two `.env.example` files. In `app.env` keep the
billing lines exactly as in the example: `BILLING_AUTO_INVOICE=false`, `BILLING_SEF_MODE=off`, `SEF_PROVIDER=noop`,
`INVOICE_PDF_PROVIDER=noop`, `MAIL_PROVIDER=noop`, and no `BILLING_EUR_CASH`. Generate each secret on the server, never in chat.
Enable NTP in DSM (the API accepts signed requests only within 5 minutes of its own clock).

Claude, start and check (read `$C config` on screen only, it prints expanded values):

```
$C config > /dev/null
$C up -d --remove-orphans --wait
```

| Check | Command | Expected |
| --- | --- | --- |
| Public API through the tunnel | `curl -si https://admin.ald1n.com/v1/keys` | `503` with `no_key_set`, valid TLS |
| Operator path is not public | `curl -si https://admin.ald1n.com/admin/v1/dashboard` | `404` from Next, not `401` from the API |
| UI is behind Access | `curl -si https://admin.ald1n.com/` | Redirect to the Cloudflare Access login |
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
Then sign in at `https://admin.ald1n.com` (Access first, then password and a six-digit code).

Open decision 5 in the plan: there is no TOTP recovery path in the docs. Add a second device now or a second owner operator
(`operator.manage`, TOTP on the write) before leaving the page.

Verify: login succeeds and the audit log shows `operator.login` with the owner's public address, not `172.30.98.x` (plan, item 12). If it shows a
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

Rollback: there is no un-rotate (the controller has only `rotate` and `revoke`). A failed rotation rolls back by itself. `503 signing_key_unavailable`
means a `.pem` is missing: restore it from the key archive, never generate a replacement (runbook, section 7).

Gap: from now until the first backup (step 9) the private key exists only on the NAS. The backup refuses empty `license` and `key_set` tables, so
it cannot pass before step 7. Do steps 3 to 9 in one sitting. If that is not possible, the owner may run one backup earlier with
`BACKUP_ALLOW_EMPTY=1` in `backup.env`. The script documents that flag for a fresh staging only, so using it once on production is an owner decision.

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
| POS gateway | `CENTRAL_ADMIN_ROOT_KEYSET` | **Unverified.** Use the bare form. |

The production builds must also carry `https://admin.ald1n.com` and must not be able to reach the staging address (plan, section 3). That the POS
and hotel code does this, and walks the chain with `?since=`, is **unverified** from this repo; Claude checks it in those repos.

Verify: the gateway starts without a key-set error, the POS licence status is not `no_trusted_keys`, the hotel API starts (a bad pin makes it exit with
`HOTEL_ROOT_KEYSET is not a valid key set`). Rollback: set the previous value and restart. The pin is public data; never paste a `.pem`.

## Step 5: manifests, tokens and plans

Doc: [owner-daily-flow.md](owner-daily-flow.md), part 2; README, "Staging na NAS-u: povezivanje POS-a kao deteta" (staging wording, same steps);
[admin-api.md](admin-api.md), manifests.

1. Owner: Products, "Novi proizvod": key `pos`, expiry `hard_lock`, delivery `hosted` and `on_prem`, default lease and grace. Hotel later, same way.
2. Owner: on the product page, "Servisni tokeni", "Novi token", twice: role `hosted_service` and role `product_publisher`. Each needs its own fresh TOTP code.
   A token is shown once. Store it on the product's server env, never in git or chat. The variable names in the production POS environment are **unverified**;
   staging uses `CENTRAL_ADMIN_SERVICE_TOKEN` and `CENTRAL_ADMIN_PUBLISHER_TOKEN`.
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

Doc: [alerts.md](alerts.md). Owner creates the bot with `@BotFather`, sends it one message, and writes the token and chat id into `app.env` on the server (mode 600):

```
ALERT_PROVIDER=telegram
TELEGRAM_BOT_TOKEN=<set on the server only>
TELEGRAM_CHAT_ID=<chat id>
```

`app.env.example` does not list these lines, so add them by hand. Misspelling the provider or leaving a token empty stops the API and worker at start, and the
message names the variable, not the value. Pi-hole may block `api.telegram.org`; if the log shows `telegram_network`, compare
`Resolve-DnsName api.telegram.org -Server 192.168.1.199` with `-Server 1.1.1.1` and send the owner the exact domain for the whitelist.

Claude, trigger (the worker heartbeat alert fires when the last heartbeat is older than three minutes; the API checks every minute):

```
$C up -d                      # recreates api and worker with the new env
$C stop admin-worker          # wait about 4 minutes
$C start admin-worker
```

Expected: one worker-stale message in the chat, then one "Oporavljeno: worker ponovo javlja signal." after the worker restarts. Verify in `docker logs`
for `admin-api` (line `Worker heartbeat alert: 1 sent`) and in the chat. The stale-installation alert needs 48 hours of silence, so it cannot be tested on day one.

If the first token was wrong, the alert gives up (`gave_up`) and a corrected token does not wake it. Clear the state as described in alerts.md,
"Rucno brisanje stanja" (`DELETE FROM alert_state;`, which resends every alert for problems that still exist). Rollback: `ALERT_PROVIDER=noop` and `$C up -d`.
Real Telegram delivery has never been tried in this repo (alerts.md, "Nije pokriveno"), so this is its first live run.

## Step 9: backup and restore drill

Doc: [backup-restore.md](backup-restore.md); plan section 7. Scripts: `infra/backup/backup.sh`, `restore-drill.sh`.

Owner, once: `age-keygen` on the owner's own computer (private key on paper, only the public `age1...` line goes to the NAS in `backup-recipients.txt`);
`rclone config` on the NAS with a `gdrive` remote, scope `drive.file`, OAuth screen "In production" (in "Testing" the token expires in 7 days);
a dead-man check at healthchecks.io or similar (period 1 day, grace 3 hours) whose ping URL goes in `PING_URL`. That service choice is open decision 4.

Then `backup.env` from `infra/backup/backup.env.example`, with the production names, not the staging defaults. Expected container names from compose
project `admin-prod` are `admin-prod-postgres-1` and `admin-prod-admin-api-1` (**unverified**; check `docker ps`). Set `PG_CONTAINER`, `KEYS_CONTAINER`, `RCLONE_REMOTE`
(for example `gdrive:admin-prod-backup`) and the paths. Schedule it in DSM Task Scheduler at 02:30 as in backup-restore.md.

Claude, first run and drill (needs the licence from step 7, because the backup refuses empty `operator`, `license`, `signing_key`, `key_set`):

```
BACKUP_ENV=<path to backup.env> <repo>/infra/backup/backup.sh; echo "exit: $?"
umask 077; read -rs k; printf '%s\n' "$k" > /tmp/id.txt; unset k      # owner pastes the age secret line
AGE_IDENTITY=/tmp/id.txt BACKUP_ENV=<path to backup.env> <repo>/infra/backup/restore-drill.sh; echo "exit: $?"
shred -u /tmp/id.txt 2>/dev/null || rm -f /tmp/id.txt
```

Expected: `BACKUP OK`, exit `0`, a `daily/` folder on Drive with three `.age` files (database, keys, manifest). Then `DRILL OK` and the printed duration, which is the real recovery
time; write it down. The drill restores into `admin_panel_restorecheck` only and never touches the live database.

The drill does not prove the API issues licences from restored data. Do plan section 7, "Restore drill", steps 5 and 6 once (a throwaway API on the restored data, `GET /v1/keys` equal to the live one, login with TOTP).

Rollback: nothing live changes. If the backup fails, fix and rerun; the dead-man ping stays silent and the monitor raises the alarm after the grace period. Never leave the age
identity on the NAS. Run the backup again after every rotation.

## Final checklist

Date and initial each line.

- [ ] Five containers up, `admin-api` healthy, `docker logs admin-worker` has no `Job ... failed`.
- [ ] `/v1/keys` public and valid TLS; `/admin/v1/*` is not reachable from outside; `/` is behind Access.
- [ ] Owner operator works with TOTP; recovery device or second owner exists (open decision 5).
- [ ] One active signing key; `activeKeyId` on the dashboard matches `/v1/keys`.
- [ ] Production gateway and hub builds pin the bare key set and the production address.
- [ ] Manifest published, plan exists, both service tokens stored on the product server only.
- [ ] Trial installation activated; signed licence check returns the active `key_id`.
- [ ] Telegram stale and recovery messages received.
- [ ] `BACKUP OK` after the latest rotation; `DRILL OK`; recovery time recorded; ping service green.
- [ ] Audit `operator.login` shows the owner's real public address.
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
| `ALERT_PROVIDER` | `noop` until step 8 | Then `telegram`. |
| HSTS `includeSubDomains`, `preload` | off | Other sites live under `ald1n.com`. |

## Unverified in this document

- Cloudflare dashboard menu names, the regular expression in the tunnel path field, and the Access Bypass form.
- The production image build (no `Dockerfile`), and that `user: 1000:1000` can write the `keys` volume and that the subnet `172.30.98.0/24` is free.
- Production container names for the backup scripts, and that the DSM busybox runs them (backup-restore.md says the same).
- That Cloudflare appends the visitor address to `X-Forwarded-For` (plan, section 14); step 2 checks it.
- Whether the POS gateway accepts the signed envelope; the bare form is recommended everywhere.
- That POS and hotel gateways walk the chain with `?since=` and trust the Cloudflare certificate authority.
- The service-token variable names in the production POS environment, and the token delete path.
- A Telegram alert for a failed backup, and the external uptime service (both open).
- That Pi-hole lets `*.argotunnel.com` and `api.telegram.org` through.
