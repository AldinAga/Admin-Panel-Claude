import { Logger } from '@nestjs/common';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import type { LicenseEnvelope } from '@platform/licensing';
import { Db, Tx, withTransaction } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';

export const MAX_ATTEMPTS = 10;
const MAX_ERROR_LENGTH = 1000;

const logger = new Logger('OutboxWorker');

// Issues one licence inside the batch transaction. The worker binds the signer
// source; tests substitute failing or counting doubles.
export type IssueFn = (tx: Tx, installationId: string) => Promise<{ revision: number; envelope: LicenseEnvelope }>;

type EventRow = typeof schema.outboxEvent.$inferSelect;

function describe(err: unknown): string {
  const code = (err as { code?: unknown })?.code;
  const text = err instanceof Error ? err.message : String(err);
  return (typeof code === 'string' ? `${code}: ${text}` : text).slice(0, MAX_ERROR_LENGTH);
}

async function handle(tx: Tx, event: EventRow, issue: IssueFn): Promise<void> {
  if (event.kind === 'subscription.changed') {
    const { subscriptionId } = event.payload as { subscriptionId?: unknown };
    if (typeof subscriptionId !== 'string') throw new Error('Malformed subscription.changed payload');
    // Only active installations hold a licence to renew; pending ones get theirs
    // at activation and revoked ones must not get another.
    const installations = await tx
      .select({ id: schema.installation.id })
      .from(schema.installation)
      .where(and(eq(schema.installation.subscriptionId, subscriptionId), eq(schema.installation.status, 'active')))
      .orderBy(asc(schema.installation.id));
    for (const { id } of installations) await issue(tx, id);
    return;
  }
  // installation.revoked: the installation simply stops getting licences (its
  // status already says so), nothing to issue. Marked processed so it is not
  // an eternally pending event.
  if (event.kind !== 'installation.revoked') throw new Error(`Unknown outbox event kind: ${event.kind}`);
}

// One batch in one transaction. SKIP LOCKED makes a second worker (or a second
// call) pass over events another one is holding, so an event is handled by
// exactly one of them. Each event runs in its own savepoint: a failure rolls
// back only that event's licences, then records the attempt and leaves the
// event unprocessed - it is never marked done to make the queue look healthy.
export async function processOutboxBatch(
  db: Db,
  issue: IssueFn,
  limit = 50,
): Promise<{ processed: number; failed: number }> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM outbox_event
      WHERE processed_at IS NULL AND attempts < ${MAX_ATTEMPTS}
      ORDER BY seq
      FOR UPDATE SKIP LOCKED
      LIMIT ${limit}`);
    if (rows.length === 0) return { processed: 0, failed: 0 };
    const events = (
      await tx
        .select()
        .from(schema.outboxEvent)
        .where(sql`${schema.outboxEvent.id} IN (${sql.join(rows.map((r) => sql`${r.id}::uuid`), sql`, `)})`)
        .orderBy(asc(schema.outboxEvent.seq))
    ) as EventRow[];

    let processed = 0;
    let failed = 0;
    for (const event of events) {
      try {
        await tx.transaction((sp) => handle(sp, event, issue));
        // Conditional on still being unprocessed; the row lock makes it a
        // formality, but a zero-row result must not count as success.
        const done = await tx
          .update(schema.outboxEvent)
          .set({ processedAt: sql`now()`, lastError: null })
          .where(and(eq(schema.outboxEvent.id, event.id), sql`${schema.outboxEvent.processedAt} IS NULL`))
          .returning({ id: schema.outboxEvent.id });
        if (done.length !== 1) throw new Error('Outbox event vanished while being processed');
        processed++;
      } catch (err) {
        failed++;
        const attempts = event.attempts + 1;
        const message = describe(err);
        const gaveUp = attempts >= MAX_ATTEMPTS;
        if (gaveUp) logger.error(`Outbox event ${event.id} (${event.kind}) gave up after ${attempts} attempts: ${message}`);
        else logger.warn(`Outbox event ${event.id} (${event.kind}) failed, attempt ${attempts}: ${message}`);
        await tx
          .update(schema.outboxEvent)
          .set({ attempts, lastError: gaveUp ? `gave_up: ${message}` : message })
          .where(eq(schema.outboxEvent.id, event.id));
      }
    }
    return { processed, failed };
  });
}
