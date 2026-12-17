import { sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import type { Tx } from '../db/database.module';
import { enqueueOutbox, recordSubscriptionChange } from '../licenses/outbox';
import type { Actor } from '../operators/operators.service';

const audit = new AuditService();

type Pre = {
  id: string;
  product_id: string;
  client_id: string;
  status: string;
  current_period_start: Date;
  current_period_end: Date;
};

// B10: moves the subscription period to the paid invoice's period. Returns whether anything changed.
// Same writes as the expiry sweep (audit, change feed, outbox), so the licence follows through the existing worker.
// Caller holds the invoice row lock (B25); this takes the subscription lock, then the feed lock.
export async function extendForPaidInvoice(tx: Tx, invoiceId: string, actor: Actor): Promise<boolean> {
  const pre = (
    await tx.execute<Pre>(sql`
      SELECT s.id, s.product_id, s.client_id, s.status, s.current_period_start, s.current_period_end
      FROM subscription s JOIN invoice i ON i.subscription_id = s.id
      WHERE i.id = ${invoiceId}
      FOR NO KEY UPDATE OF s`)
  ).rows[0];
  if (!pre) return false;

  // Period and status move in one conditional UPDATE: a cancelled subscription is never touched, and an
  // invoice for an older period never moves the period back. A period that is already over keeps the status (B28).
  const { rows } = await tx.execute<{ status: string; current_period_start: Date; current_period_end: Date }>(sql`
    UPDATE subscription s SET
      current_period_start = i.period_start,
      current_period_end = i.period_end,
      status = CASE WHEN i.period_end > now() AND s.status IN ('trial', 'past_due', 'suspended') THEN 'active' ELSE s.status END
    FROM invoice i
    WHERE i.id = ${invoiceId} AND s.id = i.subscription_id AND s.status <> 'cancelled' AND s.current_period_end < i.period_end
    RETURNING s.status, s.current_period_start, s.current_period_end`);
  const after = rows[0];
  if (!after) return false;

  await audit.record(tx, {
    actorType: 'operator',
    actorId: actor.id,
    action: 'subscription.extend',
    entityType: 'subscription',
    entityId: pre.id,
    before: { status: pre.status, currentPeriodStart: pre.current_period_start, currentPeriodEnd: pre.current_period_end },
    after: { status: after.status, currentPeriodStart: after.current_period_start, currentPeriodEnd: after.current_period_end, invoiceId },
    ip: actor.ip,
  });
  await recordSubscriptionChange(tx, { productId: pre.product_id, clientId: pre.client_id, subscriptionId: pre.id, kind: 'updated' });
  await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: pre.id });
  return true;
}
