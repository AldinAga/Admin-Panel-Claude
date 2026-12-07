import { claimDeliveries, deliverClaims, failStaleSending } from '../../../admin-api/src/billing/delivery';
import { providersFrom, type Providers } from '../../../admin-api/src/billing/providers/providers';
import { parseBillingConfig } from '../../../admin-api/src/config';
import type { Tx } from '../../../admin-api/src/db/database.module';
import type { JobOutcome } from '../jobs';

// Claim, send, record (B17): the claim commits inside the job lock; the provider calls run in
// afterCommit, after the lock is released. `providers` is a seam for tests only.
export async function sweepInvoiceDelivery(tx: Tx, env: NodeJS.ProcessEnv, providers?: Providers, timeoutMs?: number): Promise<JobOutcome> {
  const stale = await failStaleSending(tx);
  const claims = await claimDeliveries(tx, 10);
  return {
    changed: stale + claims.length,
    afterCommit: async (db, afterEnv) => {
      await deliverClaims(db, claims, providers ?? providersFrom(parseBillingConfig(afterEnv)), timeoutMs);
    },
  };
}
