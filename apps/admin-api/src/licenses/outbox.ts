import { sql } from 'drizzle-orm';
import { Tx } from '../db/database.module';
import * as schema from '../db/schema';

// Both writers take the CALLER's transaction and nothing else: the outbox row
// and the change-feed row commit or roll back together with the change and its
// audit event, so a consumer can never see an event for a change that did not
// happen, nor miss one that did.

// What a subscription.changed event may say about its change. The worker may skip issuing (when the
// latest revision is already a full copy) ONLY for the changes listed here, because those are the
// ones GET and heartbeat already catch through refreshDue. An event without `change`, or with any
// other value, always issues. A spec pairs this list with the `change:` literals in the services.
export const COPY_SKIPPABLE_CHANGES = ['status'] as const;
export type SubscriptionChange = (typeof COPY_SKIPPABLE_CHANGES)[number];

export type OutboxPayload =
  | { kind: 'subscription.changed'; payload: { subscriptionId: string; change?: SubscriptionChange } }
  | { kind: 'installation.revoked'; payload: { installationId: string } };

export async function enqueueOutbox(tx: Tx, kind: 'subscription.changed', payload: { subscriptionId: string; change?: SubscriptionChange }): Promise<void>;
export async function enqueueOutbox(tx: Tx, kind: 'installation.revoked', payload: { installationId: string }): Promise<void>;
export async function enqueueOutbox(
  tx: Tx,
  kind: OutboxPayload['kind'],
  payload: { subscriptionId: string; change?: SubscriptionChange } | { installationId: string },
): Promise<void> {
  await tx.insert(schema.outboxEvent).values({ kind, payload });
}

// Key of the transaction-scoped advisory lock that serialises change-feed
// writers. seq is a bigserial: it is assigned at INSERT but the row becomes
// visible at COMMIT, so without this a poller can read seq 11, move its cursor
// past 10, and never see 10 once that transaction commits. Holding the lock
// from the insert to the commit makes seq order equal commit order.
export const FEED_LOCK = 7_401_001;

export interface SubscriptionChangeRow {
  productId: string;
  clientId: string;
  subscriptionId: string;
  kind: 'created' | 'updated' | 'cancelled';
}

// Ordered feed that hosted services poll by seq. Must run AFTER the
// subscription row exists in the same transaction: the composite foreign key
// makes a change that names the wrong client or product impossible to store.
export async function recordSubscriptionChange(tx: Tx, row: SubscriptionChangeRow): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${FEED_LOCK})`);
  await tx.insert(schema.subscriptionChange).values(row);
}
