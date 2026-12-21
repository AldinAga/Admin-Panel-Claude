# Staging licence seed (TEST clients)

`scripts/staging-seed-licenses.mjs` creates three TEST clients on staging, each with one subscription and one installation, so the POS, KDS, hotel hub and owner app can be checked against an ACTIVE, an EXPIRED and a SUSPENDED licence. It calls the real admin API as an operator, so every licence goes through `issueLicense` and is signed with the active key. No SQL is involved.

It changes staging data. Do not run it without the owner's go-ahead. It was written and dry-run only; it has never been run against staging (see "Not verified").

## What it creates

| Client                   | Installation       | Subscription state                                                                                        |
| ------------------------ | ------------------ | --------------------------------------------------------------------------------------------------------- |
| `TEST-License-ACTIVE`    | `TEST-POS-ACTIVE`    | `active`, period ends in 365 days                                                                       |
| `TEST-License-EXPIRED`   | `TEST-POS-EXPIRED`   | `active`, period ended (product `graceDays` + 2) days ago, so the licence is past grace when issued    |
| `TEST-License-SUSPENDED` | `TEST-POS-SUSPENDED` | created `active`, then `suspended` by the script once the installation has been activated             |

All three use the same product and plan (first active plan unless `STAGING_SEED_PLAN_ID` is set) and kind `on_prem` unless `STAGING_SEED_KIND` says otherwise. Why three clients and not three installations of one: a subscription holds one status and all its installations follow it, and the API allows one live subscription per client and product. Three states need three subscriptions, so three clients.

Why the SUSPENDED client is finished in a second step: an installation can only be created and activated while its subscription is `trial` or `active`. The POS has to activate first, then the script suspends. The run prints `WAITING` for that client until then.

`BILLING_EUR_CASH` is not touched. The script never calls a billing route.

## What you must provide

Environment variables only. Nothing goes into the repo and the script never prints them.

| Variable                                                           | Meaning                                                                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `STAGING_API_URL`                                                  | admin-api, for example `http://192.168.1.199:4100` (not the web port 3100)                      |
| `STAGING_OPERATOR_TOKEN`                                           | bearer token of an operator session; or the three variables below                              |
| `STAGING_OPERATOR_EMAIL`, `STAGING_OPERATOR_PASSWORD`, `STAGING_OPERATOR_TOTP` | login; the TOTP code is single-use and valid for about 30 seconds                    |
| `STAGING_ALLOWED_HOST`                                             | optional; one exact host name to allow besides `192.168.1.199`                                 |
| `STAGING_SEED_PRODUCT_KEY`                                         | needed only when staging has more than one active product (the error lists the keys)           |
| `STAGING_SEED_PLAN_ID`, `STAGING_SEED_KIND`                        | optional                                                                                       |

The operator needs `client.write`, `subscription.write`, `installation.create`, and the read permissions for clients, subscriptions, installations, products and plans (the owner role has all of them).

## Guards

- The script refuses unless the host of `STAGING_API_URL` is exactly `192.168.1.199`, or exactly the one name given in `STAGING_ALLOWED_HOST` (for a named staging host; a name that merely contains "staging" is not enough). Trailing dots are removed before any check. Decimal, hex and mixed IPv4 forms of the NAS address (`3232235975`, `0xC0A801C7`) are turned into `192.168.1.199` by the URL parser and so are accepted as that address; IPv6 (`[::1]`) never matches. `STAGING_ALLOWED_HOST` must be a host name: an IP literal there is refused. It refuses anything ending in `ald1n.com` (`admin.ald1n.com`, `pos.ald1n.com`, `staging.ald1n.com`, also with a trailing dot) and any host containing `prod`, even if `STAGING_ALLOWED_HOST` names it. URLs with embedded credentials and non-http(s) schemes are refused. `node scripts/staging-seed-licenses.mjs --self-test` checks this offline, together with the paging limits and the client marker below. Importing the script as a module runs nothing.
- The command is required (no default), extra arguments are an error (`flip` takes exactly two), and an unknown `--` option is an error, so a typo such as `--dryrun` cannot start a real run.
- The client name is not unique in the schema. A client with a TEST name is only touched (unarchived, its subscriptions changed or cancelled, archived) if its notes equal the note the script writes on create. Otherwise the script stops with an error naming the client id; rename or remove that client by hand.
- Paged lists stop with an error on a repeated cursor or after 200 pages. A login response without a `token` field stops the run; the login response is never printed.
- Redirects are never followed, so a token cannot be sent to another host. The token is trimmed, refused if it contains whitespace or control characters, and network errors are reported without the request headers.
- The script does not print the token, password or TOTP code. It does print the activation codes, which is the point.
- Re-running does not duplicate: clients are found by exact name across all result pages, then the live subscription of that client, then the non-revoked installation of that subscription (it is created with the TEST name, but found by subscription). An archived TEST client is unarchived.
- Each activation code is printed right after its installation is created, so a failure on a later client does not lose it.
- `--dry-run` prints the plan and makes no network call. It still needs `STAGING_API_URL` so the host guard runs.

## Run

From the repo root, Node 20 or newer (no install step):

```
node scripts/staging-seed-licenses.mjs seed --dry-run
node scripts/staging-seed-licenses.mjs seed
```

The command is required: `<seed|status|flip|cleanup>`. A bare `node scripts/staging-seed-licenses.mjs --dry-run` is refused.

PowerShell: set the variables with `$env:STAGING_API_URL = '...'` and so on; bash: `export`.

## Read the ids and codes

`seed` prints, per client: client id, subscription id, status and period end, installation id and status, and the activation code with its expiry. The code is stored only as a hash, so it is shown once, in the run that created the installation (valid 72 hours). Copy the three installation ids and codes from that output. `status` lists the same without codes:

```
node scripts/staging-seed-licenses.mjs status
```

Then, on each device or POS gateway under test, activate with its code. Once the SUSPENDED installation shows `status=active`, rerun `seed`; it suspends that subscription. The worker reissues the licence from the outbox, and the POS gets it on its next licence fetch.

## Flip states

```
node scripts/staging-seed-licenses.mjs flip <client> <state>     # exactly two arguments, each: active | expired | suspended
node scripts/staging-seed-licenses.mjs flip suspended active     # lift the suspension
node scripts/staging-seed-licenses.mjs flip active expired       # push the ACTIVE client into expiry
```

`active` sets status `active` with a period ending in a year; `expired` sets status `active` with a period that ended beyond grace; `suspended` sets status `suspended`. These are ordinary subscription edits in the admin API.

Note on EXPIRED: the worker's expiry sweep moves a subscription whose period ended to `past_due` and, after the grace days, to `suspended`. So within a few sweeps the EXPIRED client's subscription will read `suspended` too. What still tells the two apart is the licence itself: the EXPIRED licence has `valid_until` in the past, the SUSPENDED one has `valid_until` in the future with `subscription_status: suspended`. Check the licence, not the subscription status, when verifying.

## Lost code

The code cannot be shown again. Revoke the installation in the operator UI (revoking needs a fresh TOTP), then run `seed`; it creates a new installation with a new code for that client.

## Clean up

```
node scripts/staging-seed-licenses.mjs cleanup
```

Cancels every live subscription of the three TEST clients and archives them. There is no delete in the API, so the rows stay, archived. The script does not revoke installations because revoking asks for a fresh TOTP per call; revoke the three in the operator UI if the devices should stop at once. A later `seed` unarchives the clients and creates new subscriptions and installations.

## Not verified

Written from the code of `apps/admin-api`. It has not been run against staging or a local API, so the response shapes, the product and plan it picks, and the worker reissue timing are untested. `DEMO_ADMIN_TOKEN` and the "Demo restorani" page belong to the POS cloud-api demo tenants and have nothing to do with licences, so they are not used.
