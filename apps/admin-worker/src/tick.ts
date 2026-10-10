import type { Db } from '../../admin-api/src/db/database.module';
import { IssueFn, processOutboxBatch } from './process-outbox';

export const BATCH_SIZE = 50;

// One iteration of the worker loop. `again` says whether to poll immediately
// instead of sleeping: only when the batch was full of successes. A batch with
// any failure must wait for the poll interval, or a failing event would be
// retried in a hot loop and burn its attempt budget (the SQL backoff is the
// second line of defence).
export async function tick(
  db: Db,
  issue: IssueFn,
  batchSize = BATCH_SIZE,
): Promise<{ processed: number; failed: number; again: boolean }> {
  const { processed, failed } = await processOutboxBatch(db, issue, batchSize);
  return { processed, failed, again: failed === 0 && processed >= batchSize };
}
