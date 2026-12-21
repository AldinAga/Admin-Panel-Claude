import { Logger } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { LicenseEnvelope } from '@platform/licensing';
import { DomainError, safeErrorMessage } from '../../admin-api/src/common/errors';
import { Db, Tx, withTransaction } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { issueLicense, type SignerSource } from '../../admin-api/src/licenses/license-issuer';
import { COPY_SKIPPABLE_CHANGES } from '../../admin-api/src/licenses/outbox';
import { STUCK_AFTER_ATTEMPTS } from '../../admin-api/src/outbox/stuck';

const MAX_ERROR_LENGTH = 1000;

const logger = new Logger('OutboxWorker');

// Issues one licence inside the event's transaction. The worker binds the signer
// source; tests substitute failing or counting doubles.
export type IssueFn = (tx: Tx, installationId: string, skipIfCopy?: boolean) => Promise<{ revision: number; envelope: LicenseEnvelope }>;

// The production binding (main.ts): issueLicense, which skips an exact copy only when asked to.
export const issueForOutbox = (keys: SignerSource): IssueFn => (tx, id, skipIfCopy) => issueLicense(tx, id, keys, undefined, skipIfCopy);

// Only a change that GET and heartbeat already catch (COPY_SKIPPABLE_CHANGES) may be answered with the
// latest revision; a missing or unknown change always issues.
export function mayReuseCopy(payload: unknown): boolean {
  const change = (payload as { change?: unknown } | null)?.change;
  return (COPY_SKIPPABLE_CHANGES as readonly unknown[]).includes(change);
}

type EventRow = typeof schema.outboxEvent.$inferSelect;

// Via safeErrorMessage: a drizzle failure carries the statement parameters in
// its text, and this string is stored in outbox_event.last_error and logged.
function describe(err: unknown): string {
  return safeErrorMessage(err).slice(0, MAX_ERROR_LENGTH);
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
    for (const { id } of installations) {
      try {
        await issue(tx, id, mayReuseCopy(event.payload));
      } catch (err) {
        // Revoked between the SELECT above and issueLicense's row lock: it needs
        // no licence, and failing the event would roll back the renewals of the
        // installations that do. Any other error still fails the whole event.
        if (!(err instanceof DomainError && err.code === 'installation_not_active')) throw err;
        logger.log(`Outbox event ${event.id}: installation ${id} is no longer active, skipped`);
      }
    }
    return;
  }
  // installation.revoked: the installation simply stops getting licences (its
  // status already says so), nothing to issue. Marked processed so it is not
  // an eternally pending event.
  if (event.kind !== 'installation.revoked') throw new Error(`Unknown outbox event kind: ${event.kind}`);
}

// Each event gets its OWN transaction, so the shared key-rotation lock that
// issueLicense takes is held only for that one event, not for a whole batch.
// SKIP LOCKED on the single row makes a second worker (or a second call) pass
// over an event another one is holding, so an event is handled by exactly one
// of them. The event runs in a savepoint: a failure rolls back only its own
// licences, then records the attempt and leaves the event unprocessed - it is
// never marked done to make the queue look healthy.
//
// Eligibility: unprocessed and past its backoff (min(2^attempts, 3600) s after
// the last failed attempt; migration 0006). There is NO attempt ceiling
// (Ruling R17): a downgrade or revocation that was abandoned would be a licence
// that never arrives, so a persistently failing event is retried hourly for as
// long as it takes (see warnStuckEvents). The exponent is capped at 12 because
// power(2, attempts) overflows double precision near 1024 attempts, which would
// turn a very old stuck event into an error on every poll.
async function processOne(db: Db, issue: IssueFn): Promise<'none' | 'processed' | 'failed'> {
  return withTransaction(db, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      SELECT id FROM outbox_event
      WHERE processed_at IS NULL
        AND (last_attempt_at IS NULL
             OR last_attempt_at < now() - least(power(2, least(attempts, 12)), 3600) * interval '1 second')
      ORDER BY seq
      FOR UPDATE SKIP LOCKED
      LIMIT 1`);
    if (rows.length === 0) return 'none';
    const [event] = (await tx
      .select()
      .from(schema.outboxEvent)
      .where(eq(schema.outboxEvent.id, rows[0].id))) as EventRow[];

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
      return 'processed';
    } catch (err) {
      const attempts = event.attempts + 1;
      const message = describe(err);
      logger.warn(`Outbox event ${event.id} (${event.kind}) failed, attempt ${attempts}: ${message}`);
      await tx
        .update(schema.outboxEvent)
        .set({ attempts, lastError: message, lastAttemptAt: sql`now()` })
        .where(eq(schema.outboxEvent.id, event.id));
      return 'failed';
    }
  });
}

export async function processOutboxBatch(
  db: Db,
  issue: IssueFn,
  limit = 50,
): Promise<{ processed: number; failed: number }> {
  let processed = 0;
  let failed = 0;
  while (processed + failed < limit) {
    const outcome = await processOne(db, issue);
    if (outcome === 'none') break;
    if (outcome === 'processed') processed++;
    else failed++;
  }
  return { processed, failed };
}

// Events that have failed at least STUCK_AFTER_ATTEMPTS times. The outbox never
// gives up (Ruling R17), so this is the signal that something needs a human: it
// is logged at worker start and hourly. Returns the count it warned about.
export async function warnStuckEvents(db: Db, log: Pick<Logger, 'warn'> = logger): Promise<number> {
  const { rows } = await db.execute<{ n: string }>(sql`
    SELECT count(*) AS n FROM outbox_event
    WHERE processed_at IS NULL AND attempts >= ${STUCK_AFTER_ATTEMPTS}`);
  const count = Number(rows[0].n);
  if (count > 0) {
    log.warn(`${count} outbox event(s) have failed ${STUCK_AFTER_ATTEMPTS} or more times and are still being retried hourly; check last_error`);
  }
  return count;
}
