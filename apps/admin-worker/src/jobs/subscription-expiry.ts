import { sql, type SQL } from 'drizzle-orm';
import { AuditService } from '../../../admin-api/src/audit/audit.service';
import type { Tx } from '../../../admin-api/src/db/database.module';
import { enqueueOutbox, recordSubscriptionChange } from '../../../admin-api/src/licenses/outbox';

// Spec 6.3 / D10. Payment does not exist before phase 4, so this sweep is the
// only thing that moves a subscription whose period has run out.
const BATCH = 100;

type Moved = {
  id: string;
  product_id: string;
  client_id: string;
  status: string;
  old_status: string;
};

const audit = new AuditService();

// The locking subselect picks the rows (and remembers their old status, which
// RETURNING cannot show); SKIP LOCKED means a second sweeper takes other rows
// or none, never the same row twice.
async function transition(tx: Tx, to: string, due: SQL, action: string, cancelled: boolean): Promise<number> {
  const { rows } = await tx.execute<Moved>(sql`
    UPDATE subscription s SET status = ${to}
    FROM (
      SELECT s2.id, s2.status AS old_status
      FROM subscription s2 JOIN product p ON p.id = s2.product_id
      WHERE ${due}
      ORDER BY s2.current_period_end
      LIMIT ${BATCH}
      FOR UPDATE OF s2 SKIP LOCKED
    ) l
    WHERE s.id = l.id
    RETURNING s.id, s.product_id, s.client_id, s.status, l.old_status`);
  for (const r of rows) {
    await audit.record(tx, {
      actorType: 'system',
      actorId: null,
      action,
      entityType: 'subscription',
      entityId: r.id,
      before: { status: r.old_status },
      after: { status: r.status },
    });
    await recordSubscriptionChange(tx, {
      productId: r.product_id,
      clientId: r.client_id,
      subscriptionId: r.id,
      kind: cancelled ? 'cancelled' : 'updated',
    });
    await enqueueOutbox(tx, 'subscription.changed', { subscriptionId: r.id, change: 'status' });
  }
  return rows.length;
}

// Cancel first, then suspend, then past_due: a row past both thresholds moves
// one step per run (past_due is only entered after the suspend statement ran).
export const sweepSubscriptionExpiry = async (tx: Tx, _env: NodeJS.ProcessEnv): Promise<number> =>
  (await transition(tx, 'cancelled', sql`s2.cancel_at <= now() AND s2.status <> 'cancelled'`, 'subscription.cancel', true)) +
  (await transition(
    tx,
    'suspended',
    sql`s2.status = 'past_due' AND s2.current_period_end + make_interval(days => p.grace_days) < now()`,
    'subscription.expire',
    false,
  )) +
  (await transition(tx, 'past_due', sql`s2.status IN ('trial', 'active') AND s2.current_period_end < now()`, 'subscription.expire', false));
