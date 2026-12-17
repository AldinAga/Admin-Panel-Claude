import type { Db } from '../../admin-api/src/db/database.module';
import { JOBS, Job, runDueJobs } from './jobs';
import { IssueFn, processOutboxBatch } from './process-outbox';

export const BATCH_SIZE = 50;

// One iteration of the worker loop. `again` says whether to poll immediately
// instead of sleeping: only when the batch was full of successes. A batch with
// any failure must wait for the poll interval, or a failing event would be
// retried in a hot loop, inflating its attempt count (the SQL backoff is the
// second line of defence).
//
// After the outbox batch the side jobs run (nonce pruning, expiry, silent
// sweep, retention; see jobs.ts). They are a separate step on purpose: a failure
// there is logged and must not turn a good outbox batch into a failed tick (or
// the reverse). `pruned` is what the nonce job removed.
export async function tick(
  db: Db,
  issue: IssueFn,
  batchSize = BATCH_SIZE,
  lastRun: Map<string, number> = new Map(),
  env: NodeJS.ProcessEnv = process.env,
  jobs: Job[] = JOBS,
): Promise<{ processed: number; failed: number; again: boolean; pruned: number }> {
  const { processed, failed } = await processOutboxBatch(db, issue, batchSize);
  const results = await runDueJobs(db, jobs, lastRun, env);
  const pruned = results['prune-nonces'] ?? 0;
  return { processed, failed, again: failed === 0 && processed >= batchSize, pruned };
}
