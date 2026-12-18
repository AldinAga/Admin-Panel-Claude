# Worker (admin-worker)

One Node process, `apps/admin-worker`, started with `pnpm --filter admin-worker start` (staging:
`node dist/admin-worker/src/main.js` in `admin-worker-claude`). It reads the same environment as the API
(`DATABASE_URL`, `SIGNING_KEYS_DIR`, `SILENT_AFTER_MINUTES`) and imports the API's issuing, signing and database code by
relative path, so there is one source for both. It exposes no port. Its liveness is the `worker-heartbeat` job below, which
the API reports at `GET /health/worker` (see "Is the worker alive?").

## The loop

Each turn (`tick`, `apps/admin-worker/src/tick.ts`):

1. Process outbox events, at most 50.
2. Run the side jobs that are due.
3. Sleep `WORKER_POLL_MS`, unless the batch was full of successes: then poll again at once.

A failure in step 2 is logged and never turns a good outbox batch into a failed turn, and the reverse. A database outage is
logged and the next turn retries. `SIGTERM` and `SIGINT` finish the current turn and stop.

`WORKER_POLL_MS`: integer from 50 to 3600000, default 2000. A set but empty or non-numeric value stops the start with a
clear message. A longer interval delays licence issuing after a rights change by that much, and delays every job below.

`LOG_LEVEL` (`debug`, `info`, `warn`, `error`; default `info`, same for the API) decides what is logged: debug lines, such as the "ok in N ms" line of jobs that run more often than hourly, appear only with `debug`. Any other value stops the start.

## Outbox: licences are issued here

An API change that alters rights (a subscription or plan edit, a module switch, a lease change) writes an
`outbox_event` row in the same transaction. The worker turns it into a new licence revision. The API never signs a licence
for a change itself; the one exception is activation and the on-demand renewal in `GET /v1/license`, which share the same
issuer.

Event kinds:

| Kind                   | What the worker does                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `subscription.changed` | Issues a new revision for every `active` installation of the subscription, one by one.                 |
| `installation.revoked` | Nothing to issue (the status already stops licences); the event is marked processed.                   |

Behaviour that matters in operation:

- One event, one transaction, and the event runs in a savepoint. A failure rolls back only that event's licences, records
  the attempt and `last_error`, and leaves the event unprocessed. An event is never marked done to make the queue look healthy.
- `FOR UPDATE SKIP LOCKED` on the single row: two workers (a deploy overlap) never handle the same event.
- An installation revoked between the lookup and the issuing is skipped with a log line; the rest of the event proceeds.
- Retry with back-off and no ceiling: an event is eligible again `min(2^attempts, 3600)` seconds after its last failed
  attempt, so a persistent failure is retried hourly for as long as it takes. A downgrade or revocation that was given up
  on would be a licence that never arrives.
- Stuck: an event with 10 or more failed attempts. The worker logs a warning with the count at start and then every hour.
  Operators see them in `GET /admin/v1/outbox?stuck=true` and on the dashboard. A human fixes the cause (most often a missing
  signing key, `signing_key_unavailable`) or discards the event with `POST /admin/v1/outbox/:seq/discard` (fresh TOTP,
  audited). See `docs/admin-api.md`.
- Processed events are kept; no job deletes them.

## Side jobs

Each job runs in its own transaction behind one advisory try-lock (`WORKER_JOBS_LOCK`). A second worker skips the job and does
not mark it as run. A job that throws is rolled back, logged as `Job <name> failed: ...` and counted as an attempt, so it is
tried again at its next turn and never in a hot loop. A failing job never stops the next one.

| Job                      | Every      | What it does                                                                                          |
| ------------------------ | ---------- | ----------------------------------------------------------------------------------------------------- |
| `worker-heartbeat`       | 1 minute   | Upserts the single row `worker_heartbeat` (`id = 'worker'`) with the database time. It runs inside the same lock as the other jobs, so a second worker that loses the lock does not beat. |
| `prune-nonces`           | each turn  | Deletes request nonces older than 15 minutes (`NONCE_RETENTION_MS`). The API accepts a request only within 5 minutes of its clock, so a captured request is replayable for 10 minutes at most; without this the `request_nonce` table grows with every signed request. |
| `subscription-expiry`    | 5 minutes  | The expiry sweep. Cancels subscriptions whose `cancelAt` has passed. Moves `trial` and `active` past `currentPeriodEnd` to `past_due`, and `past_due` past `currentPeriodEnd` plus the product's `graceDays` to `suspended`. At most 100 rows per step per run, so a row moves one step per run. Each change is audited (`subscription.expire` or `subscription.cancel`, actor system), queues a `subscription.changed` event and writes a change-feed row. |
| `silent-installations`   | 1 minute   | Marks an installation silent (sets `silentSince`, writes a `silent` event and an audit row), clears the mark when a heartbeat has arrived since (a `recovered` event), and clears the mark of installations that are no longer active without an event. Each transition is a conditional update, so two sweeps cannot both emit it. |
| `heartbeat-retention`    | 1 hour     | Summarises raw heartbeats per installation and UTC day, deletes raw rows older than 90 days only once their day is summarised, and deletes daily rows older than 730 days. |
| `crash-report-retention` | 1 hour     | Deletes crash reports older than 90 days.                                                              |
| `invoice-generation`     | 1 hour     | Phase 4. Only when `BILLING_AUTO_INVOICE=true` and the seller is set: issues the next-period invoice for RSD subscriptions from the `BILLING_ISSUE_DAY` (15th) of the month before the period starts, Belgrade time (or whose period ended less than the product's `graceDays` ago). At most 100 per run, one transaction per subscription. Audit `invoice.issue` with actor `system`. |
| `invoice-delivery`       | 1 minute   | Phase 4. Claims up to 10 pending invoices per channel (SEF, PDF, email), calls the provider after the claim commits, records the outcome. A claim stuck in `sending` for 15 minutes becomes `failed` with `outcome_unknown`. With the Noop providers every channel ends `failed`. |
| `credit-note-delivery`   | 1 minute   | Retries credit notes whose SEF delivery is `failed` (up to 5 attempts in all, backoff 60 s doubling to at most 1 h) and claims `pending` ones; a note stuck in `sending` for 15 minutes becomes `failed` with `outcome_unknown`. Sends nothing while `BILLING_SEF_MODE` is `off` or the SEF adapter is Noop. See `docs/credit-notes.md`. |
| `invoice-reminders`      | 24 hours   | Phase 4. For overdue `issued` invoices whose client has an email: at most 3 reminders, at least 7 days apart, one `invoice_notice` row per invoice and Belgrade day. 100 invoices per run. |

Intervals are measured from the last run in the process, so a restart runs every job once on its first turn.

### Silent

`SILENT_AFTER_MINUTES` is an integer from 5 to 10080, default 30. It is read by the API (dashboard, fleet filter) and the worker;
set it identically for both. An installation is silent when it is `active`, of kind `on_prem`, and its last heartbeat (before
the first one: its first licence, or its creation) is older than that. Hosted installations never heartbeat, so they are never
silent. A heartbeat does not clear the mark itself; the worker does within a minute.

The alert for a transition goes through a notifier. Today only `NoopAlertNotifier` exists: the `silent` and `recovered` events
are stored and audited, and nobody is e-mailed or messaged. The alert channel is an open owner decision (audit item 1,
question A7). A notifier that throws is recorded in `silent_event.notify_error` and does not stop the sweep.

## Is the worker alive?

`GET /health/worker` on the API (no login, same port as `/health`, internal only) compares the last beat with the database
clock:

- `200 {"status":"ok","ageSeconds":12}` while the last beat is at most 180 seconds old (three intervals).
- `503 {"status":"stale","ageSeconds":412}` when it is older, and `503 {"status":"stale","ageSeconds":null}` when the worker
  never beat.
- `503 {"status":"unavailable"}` when the database does not answer within 2 seconds.

It never makes `/health` fail: the API stays healthy while the worker is down, so the container healthcheck does not restart
the API for a worker fault. The beat is written only when turns keep coming, so a `WORKER_POLL_MS` above 60000 makes the
worker look stale; keep it below that. One very long turn (a big outbox batch plus slow jobs) can also delay the beat.

## Logs to look for

| Line                                                        | Meaning                                                            |
| ----------------------------------------------------------- | ------------------------------------------------------------------ |
| `Outbox worker started, polling every N ms`                 | Start.                                                             |
| `Batch: X processed, Y failed`                              | Only logged when something happened.                               |
| `Outbox event <id> (<kind>) failed, attempt N: <message>`   | An event failed; the message is also in `outbox_event.last_error`. |
| `N outbox event(s) have failed 10 or more times ...`        | Stuck events; act as above.                                        |
| `Job <name> failed: ...`                                    | A side job threw; it retries at its next turn.                     |
| `Job <name> ok in N ms`                                     | A side job ran. Info for jobs due every hour or less often, debug for the per-minute ones (`invoice-delivery`, `silent-installations`, `credit-note-delivery`) and for `prune-nonces` and `subscription-expiry`. No `ok` line from an hourly or daily job for longer than its interval, and no `failed` line either, means the worker is down or another worker holds the lock. |

Errors are logged through `safeErrorText`: no statement parameters, no key material.
