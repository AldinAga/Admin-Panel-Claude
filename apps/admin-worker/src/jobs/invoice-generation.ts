import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { issueInvoice } from '../../../admin-api/src/billing/invoice-issuer';
import { safeErrorText } from '../../../admin-api/src/common/errors';
import { parseBillingConfig } from '../../../admin-api/src/config';
import type { Tx } from '../../../admin-api/src/db/database.module';

const logger = new Logger('InvoiceGeneration');
const BATCH = 100;

// Issues next-period invoices behind BILLING_AUTO_INVOICE (B2, B21). Each subscription runs in its own
// savepoint: a failure rolls back that subscription's number and invoice, is logged with its id, and the
// batch goes on (phase 3 review finding I1).
export async function sweepInvoiceGeneration(tx: Tx, env: NodeJS.ProcessEnv): Promise<number> {
  const config = parseBillingConfig(env);
  if (!config.autoInvoice) return 0;
  if (!config.seller) {
    logger.warn('Invoice generation is on but the seller is not configured (BILLING_SELLER_*); nothing was issued.');
    return 0;
  }
  // Due: price > 0, billable status, not cancelling before the period ends, not yet invoiced for the next period,
  // and the period end inside [now - grace, now + lead]. Older lapsed subscriptions get a manual renew invoice.
  const { rows } = await tx.execute<{ id: string }>(sql`
    SELECT s.id
    FROM subscription s
    JOIN plan p ON p.id = s.plan_id
    JOIN product pr ON pr.id = s.product_id
    WHERE p.price_minor > 0
      AND s.status IN ('trial', 'active', 'past_due')
      AND (s.cancel_at IS NULL OR s.cancel_at > s.current_period_end)
      AND s.current_period_end BETWEEN now() - make_interval(days => pr.grace_days) AND now() + make_interval(days => ${config.leadDays}::int)
      AND NOT EXISTS (SELECT 1 FROM invoice i WHERE i.subscription_id = s.id AND i.period_start = s.current_period_end AND i.status <> 'void')
    ORDER BY s.current_period_end
    LIMIT ${BATCH}`);
  let issued = 0;
  for (const { id } of rows) {
    try {
      await tx.transaction((sp) => issueInvoice(sp, { subscriptionId: id, mode: 'next' }, null, config));
      issued++;
    } catch (err) {
      logger.error(`Invoice for subscription ${id} was skipped: ${safeErrorText(err)}`);
    }
  }
  return issued;
}
