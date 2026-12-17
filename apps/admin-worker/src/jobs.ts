import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { safeErrorText } from '../../admin-api/src/common/errors';
import { WORKER_JOBS_LOCK } from '../../admin-api/src/common/worker-locks';
import { Db, Tx, withTransaction } from '../../admin-api/src/db/database.module';
import { sweepCrashReportRetention } from './jobs/crash-report-retention';
import { sweepHeartbeatRetention } from './jobs/heartbeat-retention';
import { sweepSilentInstallations } from './jobs/silent-installations';
import { sweepSubscriptionExpiry } from './jobs/subscription-expiry';
import { pruneNonces } from './prune-nonces';

const logger = new Logger('WorkerJobs');

export interface Job {
  name: string;
  // Minimum time between two runs; 0 runs on every tick.
  everyMs: number;
  // Returns the number of rows it changed.
  run(tx: Tx, env: NodeJS.ProcessEnv): Promise<number>;
}

export const JOBS: Job[] = [
  { name: 'prune-nonces', everyMs: 0, run: (tx) => pruneNonces(tx) },
  { name: 'subscription-expiry', everyMs: 300_000, run: sweepSubscriptionExpiry },
  { name: 'silent-installations', everyMs: 60_000, run: sweepSilentInstallations },
  { name: 'heartbeat-retention', everyMs: 3_600_000, run: sweepHeartbeatRetention },
  { name: 'crash-report-retention', everyMs: 3_600_000, run: sweepCrashReportRetention },
];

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
): Promise<Record<string, number>> {
  const results: Record<string, number> = {};
  for (const job of jobs) {
    const last = lastRun.get(job.name);
    if (last !== undefined && now - last < job.everyMs) continue;
    try {
      const outcome = await withTransaction(db, async (tx) => {
        const { rows } = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(${WORKER_JOBS_LOCK}) AS locked`);
        if (!rows[0].locked) return null;
        return job.run(tx, env);
      });
      if (outcome === null) continue;
      results[job.name] = outcome;
      lastRun.set(job.name, now);
    } catch (err) {
      logger.error(`Job ${job.name} failed: ${safeErrorText(err)}`);
      lastRun.set(job.name, now);
    }
  }
  return results;
}
