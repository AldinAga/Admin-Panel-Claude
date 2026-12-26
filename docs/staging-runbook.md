# Staging runbook (Synology NAS, 192.168.1.199)

Everything here is read from `infra/staging/` (`docker-compose.yml`, `ci-compose.yml`, `deploy.sh`, `Dockerfile`) and `infra/backup/`. Backup
is scripted in `infra/backup/` (nightly encrypted backup, restore into a scratch database, restore drill; see "Scripted backup" below).
Restore over live staging is still a manual procedure written from the compose file. The scripts have been tested only with stand-ins
(`infra/backup/selftest.sh`), not rehearsed on the NAS: run one real drill before relying on them.

## What runs

Compose project `claude-staging`; every container name ends in `-claude` so it cannot be confused with other projects on the NAS.

| Container             | Role                                                         | Port (host)  |
| --------------------- | ------------------------------------------------------------ | ------------ |
| `postgres-claude`     | PostgreSQL 16, database `admin_panel`, user `admin_panel`    | none         |
| `admin-api-claude`    | Migrates, then serves the API. Healthcheck: `GET /health`    | 4100         |
| `admin-web-claude`    | Operator UI (Next.js behind its BFF), fixed address 172.30.99.10 | 3100     |
| `admin-worker-claude` | Outbox and side jobs, see `docs/worker.md`. Waits for a healthy API | none  |

State lives in two named volumes: `pgdata` (the database) and `keys` (`/var/lib/admin-panel/keys`, the private signing keys, mounted
into the API and the worker at the same path). Plain HTTP on the LAN is deliberate for staging (`ADMIN_WEB_INSECURE_COOKIES=1`); the
API trusts exactly one proxy hop, the web container's fixed address.

On the NAS: `/volume1/ci/admin-panel/src` (the last shipped source), `/volume1/ci/admin-panel/staging.env` (`POSTGRES_PASSWORD`,
created once with a random value, mode 600, never in git; a redeploy never changes it), `/volume1/ci/.npmrc` (registry token, mounted
read-only into the CI runner, never in an image).

Two more long-running containers belong to `claude-ci` (`ci-compose.yml`): `ci-runner-claude` (Node 20, runs builds and tests through
`docker exec`) and `postgres-test-claude` (tmpfs, `fsync` off, test databases only). Nothing started by these scripts may exit:
Container Manager e-mails the owner for every container that stops, even with exit 0.

## Deploy

From a machine that holds `~/.ssh/synology_claude_ci`:

```
infra/staging/deploy.sh                  # deploy HEAD
infra/staging/deploy.sh <ref>            # deploy another ref
infra/staging/deploy.sh --test-only      # install, build and run the suite on the NAS; leave staging alone
```

What it does, in order: copies a `git archive` of the ref to the NAS, starts the CI helpers if they are down, installs and builds
the three apps in `ci-runner-claude`, runs `pnpm test && pnpm typecheck` there against `admin_panel_test` on `postgres-test-claude`
(never against the staging database), and only when that is green builds the image `admin-panel-claude:staging` and `:<sha>`, runs
`compose up -d --remove-orphans --wait`, and removes all but the three newest `admin-panel-claude:<sha>` tags. The GitHub CI workflow
(hosted runners, see [ci.md](ci.md)) does not call it. Do not run it from an automated session.

Migrations run when `admin-api-claude` starts (`node dist/db/migrate-cli.js && node dist/main.js`). The runner takes an advisory lock
and skips files already applied, so a restart is harmless. If a migration fails the API never listens, its healthcheck stays red, the
deploy fails at `--wait`, and the worker never starts against a half-migrated schema.

That ordering lives in `depends_on: condition: service_healthy` on `admin-worker-claude`, and compose ignores it when you name
services with `--no-deps` (`up -d --no-deps admin-api-claude admin-worker-claude`). Both containers then start together and the
worker runs its first jobs against the old schema (`relation ... does not exist`, seen on 2026-12-17). To recreate the worker by
hand, wait until `docker ps` shows `admin-api-claude` as `(healthy)` first, or run `compose up -d --wait` without `--no-deps`. A
worker created without the dependency shows an empty `com.docker.compose.depends_on` label in `docker inspect`.

## Is it healthy

```
curl http://192.168.1.199:4100/health          # API
curl http://192.168.1.199:4100/v1/keys         # 200 with a key set; 503 no_key_set until the first rotation
curl -I http://192.168.1.199:3100              # operator UI
docker ps -a --filter label=com.docker.compose.project=claude-staging --format '{{.Names}} {{.Status}}'
docker logs --tail 100 admin-worker-claude     # look for the lines listed in docs/worker.md
```

The NAS Docker path is `/usr/local/bin/docker` and it needs the SSH key above. After a fresh database the first operator and the first
key rotation are manual: see README, "Prvi vlasnik" and "Prva rotacija ključa".

## Demo restorani (admin-web)

The "Demo restorani" page (`/demo-restorani`, owner role only) drives the POS cloud-api over its internal URL. admin-web reads two
server-side variables, both empty by default (then the page says "Demo administracija nije podešena"):

- `DEMO_API_URL`: the internal cloud-api address, for example `http://cloud-api:PORT/api/v1`. Never the public URL.
- `DEMO_ADMIN_TOKEN`: at least 32 characters, the same value as in cloud-api. The owner sets it via gen-secrets in `staging.env` on the NAS;
  it is never committed, never `NEXT_PUBLIC`, and the BFF never logs it or returns it.

After setting them, recreate `admin-web-claude` only. Until the owner sets the token, the contract with cloud-api is covered by tests
against a mock, not by a real call.

## Roll back

`:staging` points at the last deployed image and the two commit tags before it are kept. To go back, retag and recreate:

```
docker tag admin-panel-claude:<older-sha> admin-panel-claude:staging
docker compose -f /volume1/ci/admin-panel/src/infra/staging/docker-compose.yml --env-file /volume1/ci/admin-panel/staging.env up -d --wait
```

The repository has no down migrations. If the newer version applied a migration, the older code runs against the newer schema: check
that the migration was additive before rolling back, or restore the database from a backup taken before the deploy.

## Backup and restore

Two things must be backed up together, and a backup of one without the other is not a backup:

1. The database, `admin_panel` in `postgres-claude`.
2. The signing keys directory `/var/lib/admin-panel/keys`. The database rows say which keys exist; the files are the only copy of the
   private keys. A database restored without them answers licence requests with `signing_key_unavailable` (503) and the worker cannot
   issue licences, and the spec (6.4) has each key set signed by the key that is valid at the time, so the keys are not something to regenerate.

Keep both somewhere other than the NAS volume they came from. The keys directory holds secrets: mode 600 files, never in git, never
in chat.

Scripted backup (`infra/backup/`, staging only; production uses `infra/production/backup/`). `backup.sh` reads `backup.env`
(copy `backup.env.example` to `/volume1/ci/admin-panel/backup.env`, mode 600; default path, override with `BACKUP_ENV`). Each run
dumps the database (`pg_dump -Fc`) and archives the keys directory together with a manifest of row counts, encrypts all three with
`age` to the public recipients only, uploads them with `rclone`, verifies the upload, then prunes old sets (`KEEP_DAILY` 14,
`KEEP_WEEKLY` 8, `KEEP_LOCAL` 3). It exits 0 only on a fully verified backup: `PING_URL` is called only then, `FAIL_URL` / `FAIL_CMD`
on any other exit. Run it by hand with `BACKUP_ENV=/volume1/ci/admin-panel/backup.env infra/backup/backup.sh`. `infra/backup/systemd/`
holds a oneshot service and a timer for 02:30 daily; whether either is installed on the NAS is not verified from the repository.
`restore.sh` decrypts the newest set into a new `*_restorecheck` database (it refuses any other name) and `restore-drill.sh` does that
plus checks against the manifest, printing `DRILL OK` or `DRILL FAILED`; both need `AGE_IDENTITY=/path/to/private-key`, which is never
stored on the NAS. More in [backup-restore.md](backup-restore.md).

The manual commands below do the same without the scripts. Take a backup (no container stops, so no "stopped unexpectedly" mail):

```
docker exec postgres-claude pg_dump -U admin_panel -Fc admin_panel > admin_panel-$(date +%F).dump
docker cp admin-api-claude:/var/lib/admin-panel/keys ./keys-$(date +%F)
```

Check a backup without touching staging by restoring it into a scratch database inside the same server, then dropping it:

```
docker exec postgres-claude createdb -U admin_panel admin_panel_restorecheck
docker exec -i postgres-claude pg_restore -U admin_panel -d admin_panel_restorecheck --no-owner < admin_panel-<date>.dump
docker exec postgres-claude psql -U admin_panel -d admin_panel_restorecheck -c "select count(*) from operator" -c "select count(*) from license"
docker exec postgres-claude dropdb -U admin_panel admin_panel_restorecheck
```

Restore over staging (this stops containers, which makes Container Manager send its "stopped unexpectedly" mail; expect it):

1. Stop `admin-worker-claude`, then `admin-web-claude`, then `admin-api-claude`. Leave `postgres-claude` running.
2. `docker exec postgres-claude dropdb -U admin_panel admin_panel`, then `createdb -U admin_panel admin_panel`, then `pg_restore` the dump into it.
3. Put the keys back: `docker cp ./keys-<date>/. admin-api-claude:/var/lib/admin-panel/keys` (the volume is shared with the worker).
4. Start `admin-api-claude` (it migrates a database that is older than the code), wait for it to be healthy, then start the worker and the web.
5. Check `GET /v1/keys`, log in, and watch `docker logs admin-worker-claude`: the outbox drains and no `signing_key_unavailable` appears.

What a restore does to installations: an installation keeps working on the licence it holds until its lease ends. Heartbeats that arrive
during the outage are simply missing, so installations may be marked silent for a while and recover on their next heartbeat. Anything
the centre issued after the backup (licence revisions, revocations, activations) is gone and has to be redone by an operator.

## Checks the spec asks for (section 14) and what exists

| Check                           | State                                                                                          |
| ------------------------------- | ---------------------------------------------------------------------------------------------- |
| Clean install                   | `deploy.sh` on an empty NAS project does it; the first operator and key rotation are manual.   |
| Upgrade from the previous version | Not scripted. Deploy the previous ref, create data, then deploy the new ref and check the migration and the worker log. |
| Restore from backup             | Restore into a scratch database and the drill are scripted (`restore.sh`, `restore-drill.sh`); restore over live staging is the manual procedure above. |
| Run without WAN                 | Not scripted. Cut the router's WAN (not the LAN) and run a licence refresh and a heartbeat from a test installation; note anything that fails. |
| Activation and expiry           | Activation is covered by the e2e specs and the expiry sweep by the worker specs; the loop with a real POS gateway is manual. Safe mode is decided in the client (Platform Kit), not here. |

Not verified from the repository: whether staging answers right now, and the NAS disk space left for images and dumps.
