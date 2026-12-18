import { claimCreditNotes, deliverCreditNotes, failStaleCreditNotes } from '../../../admin-api/src/billing/credit-note-delivery';
import { providersFrom, type Providers } from '../../../admin-api/src/billing/providers/providers';
import { NoopSefProvider } from '../../../admin-api/src/billing/providers/sef-provider';
import { parseBillingConfig } from '../../../admin-api/src/config';
import type { Tx } from '../../../admin-api/src/db/database.module';
import type { JobOutcome } from '../jobs';

// Claim, send, record, like invoice delivery (B17): retries failed credit notes with backoff and a bounded number of
// attempts, and turns a note stuck in `sending` into outcome_unknown. Nothing is claimed or sent while BILLING_SEF_MODE
// is off or the SEF adapter is the Noop one. `providers` is a seam for tests only.
export async function sweepCreditNoteDelivery(tx: Tx, env: NodeJS.ProcessEnv, providers?: Providers, timeoutMs?: number): Promise<JobOutcome> {
  const config = parseBillingConfig(env);
  const p = providers ?? providersFrom(config);
  const stale = await failStaleCreditNotes(tx);
  const claims = config.sefMode === 'on' && !(p.sef instanceof NoopSefProvider) ? await claimCreditNotes(tx, 10) : [];
  return {
    changed: stale + claims.length,
    afterCommit: async (db) => {
      await deliverCreditNotes(db, claims, p, timeoutMs);
    },
  };
}
