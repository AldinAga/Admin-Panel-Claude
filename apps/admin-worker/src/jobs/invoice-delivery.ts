import type { Tx } from '../../../admin-api/src/db/database.module';
import type { JobOutcome } from '../jobs';

// Claim, send, record (B17): claims rows inside the lock and returns an afterCommit that calls the providers.
// Task 4 (lane delivery) replaces this stub.
export async function sweepInvoiceDelivery(_tx: Tx, _env: NodeJS.ProcessEnv): Promise<JobOutcome> {
  throw new Error('not implemented: phase 4 task 4');
}
