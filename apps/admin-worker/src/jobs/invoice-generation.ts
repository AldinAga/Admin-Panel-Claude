import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { issueDueSql } from '../../../admin-api/src/billing/invoice-schedule';
import { issueInvoice } from '../../../admin-api/src/billing/invoice-issuer';
import { DomainError, safeErrorText } from '../../../admin-api/src/common/errors';
import { parseBillingConfig } from '../../../admin-api/src/config';
import { withTransaction, type Db, type Tx } from '../../../admin-api/src/db/database.module';
import type { JobOutcome } from '../jobs';

const logger = new Logger('InvoiceGeneration');
const BATCH = 100;

// Issues next-period invoices behind BILLING_AUTO_INVOICE (B2, B21). Each subscription gets its own
// transaction: it locks the subscription row, then takes the invoice-number counter, and commits, so the
// counter is held for one invoice only and never while waiting for another subscription (B25, review I1).
// A failure rolls back that subscription's number and invoice, is logged with its id, and the batch goes on
// (phase 3 review finding I1). Runs after the job transaction commits (the runner's afterCommit hook);
// a second worker racing us is harmless: the issuer re-checks the period under the subscription lock.
// F8: a subscription that fails is skipped for a growing pause (15 min, doubling, up to 6 h), so it cannot fill the
// batch and starve the ones behind it. shortcut: in memory, a worker restart forgets it; move to a column if restarts are frequent.
const failures = new Map<string, { n: number; until: number }>();
export const resetGenerationBackoff = () => failures.clear();

// `at` replaces now() for the selection only (tests); the issuer itself always uses the database clock.
export async function generateInvoices(db: Db, env: NodeJS.ProcessEnv, batch = BATCH, at?: Date): Promise<number> {
  const config = parseBillingConfig(env);
  if (!config.autoInvoice) return 0;
  if (!config.seller) {
    logger.warn('Invoice generation is on but the seller is not configured (BILLING_SELLER_*); nothing was issued.');
    return 0;
  }
  // Due: RSD plan with price > 0, billable status, not cancelling before the period ends, not yet invoiced for the
  // next period, the issue day (15th of the month before the next period starts) reached, and the period end not
  // longer ago than the grace days. Older lapsed subscriptions get a manual renew invoice.
  const now = Date.now();
  const clock = at ? sql`${at.toISOString()}::timestamptz` : sql`now()`;
  // A pg array literal as one text parameter: drizzle would spread a JS array into separate parameters.
  const paused = `{${[...failures].filter(([, f]) => f.until > now).map(([id]) => id).join(',')}}`;
  const { rows } = await db.execute<{ id: string }>(sql`
    SELECT s.id
    FROM subscription s
    JOIN plan p ON p.id = s.plan_id
    JOIN product pr ON pr.id = s.product_id
    WHERE p.price_minor > 0
      AND p.currency = 'RSD'
      AND s.status IN ('trial', 'active', 'past_due')
      AND (s.cancel_at IS NULL OR s.cancel_at > s.current_period_end)
      AND s.current_period_end >= ${clock} - make_interval(days => pr.grace_days)
      AND ${issueDueSql(sql`s.current_period_end`, config.issueDay, clock)}
      AND NOT EXISTS (SELECT 1 FROM invoice i WHERE i.subscription_id = s.id AND i.period_start = s.current_period_end)
      AND NOT (s.id = ANY(${paused}::uuid[]))
    ORDER BY s.current_period_end
    LIMIT ${batch}`);
  let issued = 0;
  for (const { id } of rows) {
    try {
      await withTransaction(db, (tx) => issueInvoice(tx, { subscriptionId: id, mode: 'next' }, null, config));
      issued++;
      failures.delete(id);
    } catch (err) {
      // Someone (an operator, another worker) issued it between our select and the lock: nothing to report.
      if (err instanceof DomainError && err.code === 'invoice_exists') continue;
      const n = (failures.get(id)?.n ?? 0) + 1;
      failures.set(id, { n, until: Date.now() + Math.min(15 * 60_000 * 2 ** (n - 1), 6 * 3_600_000) });
      logger.error(`Invoice for subscription ${id} was skipped: ${safeErrorText(err)}`);
    }
  }
  return issued;
}

export async function sweepInvoiceGeneration(_tx: Tx, _env: NodeJS.ProcessEnv): Promise<JobOutcome> {
  return {
    changed: 0,
    afterCommit: async (db, env) => {
      const issued = await generateInvoices(db, env);
      if (issued > 0) logger.log(`Issued ${issued} invoice(s).`);
    },
  };
}
