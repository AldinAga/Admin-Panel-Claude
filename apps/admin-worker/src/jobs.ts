import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { safeErrorText } from '../../admin-api/src/common/errors';
import { WORKER_JOBS_LOCK } from '../../admin-api/src/common/worker-locks';
import { Db, Tx, withTransaction } from '../../admin-api/src/db/database.module';
import { runExpiryAlerts, runJobFailureAlerts, runLoginFailureAlerts, runStaleLicenseAlerts, runStuckOutboxAlerts } from '../../admin-api/src/alerts/alerts-run';
import { heartbeatPingIntervalMs, runExternalHeartbeatPing } from '../../admin-api/src/alerts/external-heartbeat';
import { sweepCrashReportRetention } from './jobs/crash-report-retention';
import { sweepHeartbeatRetention } from './jobs/heartbeat-retention';
import { sweepCreditNoteDelivery } from './jobs/credit-note-delivery';
import { sweepInvoiceDelivery } from './jobs/invoice-delivery';
import { sweepInvoiceGeneration } from './jobs/invoice-generation';
import { sweepInvoiceReminders } from './jobs/invoice-reminders';
import { sweepSilentInstallations } from './jobs/silent-installations';
import { sweepSubscriptionExpiry } from './jobs/subscription-expiry';
import { beatWorkerHeartbeat, WORKER_HEARTBEAT_EVERY_MS } from './jobs/worker-heartbeat';
import { pruneNonces } from './prune-nonces';

const logger = new Logger('WorkerJobs');

// A job returns the number of rows it changed, or that number plus work to run after its
// transaction has committed (claim, send, record: provider calls never run inside the lock, B17).
export type JobOutcome = number | { changed: number; afterCommit?: (db: Db, env: NodeJS.ProcessEnv, tick?: { abandonedKeys: Set<string> }) => Promise<void> };

export interface Job {
  name: string;
  // Minimum time between two runs; 0 runs on every tick.
  everyMs: number;
  run(tx: Tx, env: NodeJS.ProcessEnv): Promise<JobOutcome>;
}

export const JOBS: Job[] = [
  { name: 'worker-heartbeat', everyMs: WORKER_HEARTBEAT_EVERY_MS, run: (tx) => beatWorkerHeartbeat(tx) },
  { name: 'prune-nonces', everyMs: 0, run: (tx) => pruneNonces(tx) },
  { name: 'subscription-expiry', everyMs: 300_000, run: sweepSubscriptionExpiry },
  { name: 'silent-installations', everyMs: 60_000, run: sweepSilentInstallations },
  // Telegram call runs after commit and after the lock is released; state is in alert_state (docs/alerts.md).
  { name: 'stale-license-alerts', everyMs: 60_000, run: async () => ({ changed: 0, afterCommit: runStaleLicenseAlerts }) },
  { name: 'stuck-outbox-alerts', everyMs: 60_000, run: async () => ({ changed: 0, afterCommit: runStuckOutboxAlerts }) },
  { name: 'expiry-alerts', everyMs: 3_600_000, run: async () => ({ changed: 0, afterCommit: runExpiryAlerts }) },
  { name: 'login-failure-alerts', everyMs: 60_000, run: async () => ({ changed: 0, afterCommit: runLoginFailureAlerts }) },
  { name: 'job-failure-alerts', everyMs: 60_000, run: async () => ({ changed: 0, afterCommit: (db, env, tick) => runJobFailureAlerts(db, env, jobFailures, JOBS.map((j) => j.name).filter((n) => !jobSucceeded.has(n)), tick) }) },
  { name: 'heartbeat-retention', everyMs: 3_600_000, run: sweepHeartbeatRetention },
  { name: 'crash-report-retention', everyMs: 3_600_000, run: sweepCrashReportRetention },
  { name: 'invoice-generation', everyMs: 3_600_000, run: sweepInvoiceGeneration },
  { name: 'invoice-delivery', everyMs: 60_000, run: sweepInvoiceDelivery },
  { name: 'credit-note-delivery', everyMs: 60_000, run: sweepCreditNoteDelivery },
  { name: 'invoice-reminders', everyMs: 86_400_000, run: sweepInvoiceReminders },
  // Dead-man's switch for an external monitor (docs/runbooks/external-monitoring.md); no URL = no-op.
  // Stays LAST: jobs run in order, so a slow or unreachable monitor can never delay the jobs above it.
  { name: 'external-heartbeat-ping', everyMs: heartbeatPingIntervalMs(process.env), run: async () => ({ changed: 0, afterCommit: (db, env) => runExternalHeartbeatPing(db, env) }) },
];

// Consecutive failed runs per job (a success clears it; a skipped run changes nothing). In memory like lastRun:
// the 'job-failure-alerts' job turns it into a Telegram alert (docs/alerts.md).
export const jobFailures = new Map<string, number>();
// Jobs that have succeeded at least once since this worker started. After a restart the streak above is empty even for a
// job that is still broken, so the alert holds a job's state (no false "recovered") until it is in this set.
export const jobSucceeded = new Set<string>();

// Runs every job that is due, each in its own transaction behind one advisory
// try-lock (D14): a second worker (deploy overlap) skips the job instead of
// running it twice, and does not mark it as run. A throwing job is logged and
// rolled back; it counts as an attempt so it is not retried in a hot loop, and
// it never stops the next job. Returns rows changed per job that ran
// successfully.
export async function runDueJobs(
  db: Db,
  jobs: Job[],
  lastRun: Map<string, number>,
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
  failures: Map<string, number> = jobFailures,
  succeeded: Set<string> = jobSucceeded,
): Promise<Record<string, number>> {
  const results: Record<string, number> = {};
  const tick = { abandonedKeys: new Set<string>() };
  for (const job of jobs) {
    const last = lastRun.get(job.name);
    if (last !== undefined && now - last < job.everyMs) continue;
    const startedAt = Date.now(); // wall clock for the duration; `now` is the scheduling clock and may be injected
    try {
      const outcome = await withTransaction(db, async (tx) => {
        const { rows } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${WORKER_JOBS_LOCK}) AS locked`);
        if (!rows[0].locked) return null;
        return job.run(tx, env);
      });
      if (outcome === null) continue;
      const changed = typeof outcome === 'number' ? outcome : outcome.changed;
      results[job.name] = changed;
      lastRun.set(job.name, now);
      // After commit and after the advisory lock is released; a failure here must not undo or hide the job.
      if (typeof outcome !== 'number' && outcome.afterCommit) {
        try {
          await outcome.afterCommit(db, env, tick);
        } catch (err) {
          logger.error(`Job ${job.name} afterCommit failed: ${safeErrorText(err)}`);
          failures.set(job.name, (failures.get(job.name) ?? 0) + 1);
          continue;
        }
      }
      failures.delete(job.name);
      succeeded.add(job.name);
      // Name and duration only, never row contents. Jobs due every minute log at debug so they do not flood the log.
      const done = `Job ${job.name} ok in ${Date.now() - startedAt} ms`;
      if (job.everyMs >= 3_600_000) logger.log(done);
      else logger.debug(done);
    } catch (err) {
      logger.error(`Job ${job.name} failed: ${safeErrorText(err)}`);
      failures.set(job.name, (failures.get(job.name) ?? 0) + 1);
      lastRun.set(job.name, now);
    }
  }
  return results;
}
