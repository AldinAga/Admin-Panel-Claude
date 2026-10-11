import { Logger } from '@nestjs/common';
import { safeErrorText } from '../../admin-api/src/common/errors';
import type { Db } from '../../admin-api/src/db/database.module';
import { pruneNonces } from './prune-nonces';
import { IssueFn, processOutboxBatch } from './process-outbox';

export const BATCH_SIZE = 50;

const logger = new Logger('OutboxWorker');

// One iteration of the worker loop. `again` says whether to poll immediately
// instead of sleeping: only when the batch was full of successes. A batch with
// any failure must wait for the poll interval, or a failing event would be
// retried in a hot loop, inflating its attempt count (the SQL backoff is the
// second line of defence).
//
// After the outbox batch, expired request nonces are pruned. It is a separate
// step on purpose: a failure there is logged and must not turn a good outbox
// batch into a failed tick (or the reverse).
export async function tick(
  db: Db,
  issue: IssueFn,
  batchSize = BATCH_SIZE,
): Promise<{ processed: number; failed: number; again: boolean; pruned: number }> {
  const { processed, failed } = await processOutboxBatch(db, issue, batchSize);
  let pruned = 0;
  try {
    pruned = await pruneNonces(db);
  } catch (err) {
    logger.error(`Pruning request nonces failed: ${safeErrorText(err)}`);
  }
  return { processed, failed, again: failed === 0 && processed >= batchSize, pruned };
}
