import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, lt, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { parseLimit, single } from '../common/pagination';
import { asRecord, rejectUnknownFields, requiredText } from '../common/validation';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { Actor } from '../operators/operators.service';

// The worker never gives up on an event (it only backs off), so after this many
// failed attempts an event is "stuck": it will keep failing until a human fixes
// the cause or discards it. Same threshold the worker warns at.
export const STUCK_AFTER_ATTEMPTS = 10;

export interface OutboxEventView {
  seq: number;
  kind: string;
  // Ids only (subscription / installation), written by enqueueOutbox; returned as stored.
  payload: unknown;
  attempts: number;
  lastError: string | null;
  lastAttemptAt: string | null;
  createdAt: string;
}

const invalidParam = (message: string) => new DomainError('validation_error', message, 400);
const notFound = () => new DomainError('outbox_event_not_found', 'Događaj nije pronađen.', 404);

// The list is keyed on seq alone: it is unique and monotonic, so unlike the
// (created_at, id) cursor of the other lists it needs no timestamp round trip.
const encodeSeqCursor = (seq: number): string => Buffer.from(JSON.stringify({ seq }), 'utf8').toString('base64url');
function parseSeqCursor(raw: unknown): number | undefined {
  const s = single('cursor', raw);
  if (s === undefined) return undefined;
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as { seq?: unknown };
    if (typeof c.seq === 'number' && Number.isSafeInteger(c.seq) && c.seq > 0) return c.seq;
  } catch {
    // fall through to the single error below
  }
  throw invalidParam('Parametar "cursor" nije ispravan.');
}

function parseStuck(raw: unknown): boolean {
  const s = single('stuck', raw);
  if (s === undefined || s === 'false') return false;
  if (s === 'true') return true;
  throw invalidParam('Parametar "stuck" mora biti "true" ili "false".');
}

// A seq is a bigserial; anything that is not a plain positive integer in the
// safe range cannot name a row, which is a 404 rather than a database error.
function parseSeq(raw: string): number {
  if (!/^[1-9]\d{0,15}$/.test(raw) || !Number.isSafeInteger(Number(raw))) throw notFound();
  return Number(raw);
}

@Injectable()
export class OutboxService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  // Unprocessed events, newest seq first. `stuck=true` narrows to the ones that
  // have failed STUCK_AFTER_ATTEMPTS times or more.
  async list(query: Record<string, unknown>): Promise<{ items: OutboxEventView[]; nextCursor: string | null }> {
    const limit = parseLimit(query.limit);
    const stuck = parseStuck(query.stuck);
    const after = parseSeqCursor(query.cursor);
    const e = schema.outboxEvent;
    const rows = await this.db
      .select({
        seq: e.seq,
        kind: e.kind,
        payload: e.payload,
        attempts: e.attempts,
        lastError: e.lastError,
        lastAttemptAt: e.lastAttemptAt,
        createdAt: e.createdAt,
      })
      .from(e)
      .where(
        and(
          isNull(e.processedAt),
          stuck ? sql`${e.attempts} >= ${STUCK_AFTER_ATTEMPTS}` : undefined,
          after === undefined ? undefined : lt(e.seq, after),
        ),
      )
      .orderBy(desc(e.seq))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    return {
      items: page.map((r) => ({
        seq: r.seq,
        kind: r.kind,
        payload: r.payload,
        attempts: r.attempts,
        lastError: r.lastError,
        lastAttemptAt: r.lastAttemptAt ? r.lastAttemptAt.toISOString() : null,
        createdAt: r.createdAt.toISOString(),
      })),
      nextCursor: rows.length > limit ? encodeSeqCursor(page[page.length - 1].seq) : null,
    };
  }

  // Marks a pending event processed so the worker stops retrying it, keeping the
  // reason in last_error. Claim, don't check-then-write: the UPDATE only matches
  // a row that is still pending, so an event the worker finished a moment ago is
  // never overwritten and never audited as discarded. The row is locked first
  // (FOR UPDATE) so the "before" values in the audit are the ones that were
  // replaced, even while the worker is retrying the same row.
  async discard(seqRaw: string, body: unknown, actor: Actor): Promise<{ seq: number; discarded: true }> {
    const seq = parseSeq(seqRaw);
    const b = asRecord(body);
    rejectUnknownFields(b, ['reason']);
    const reason = requiredText('reason', b.reason, 500);
    const lastError = 'discarded: ' + reason;

    return withTransaction(this.db, async (tx) => {
      const claimed = await tx.execute(sql`
        WITH pending AS (
          SELECT id, attempts, last_error FROM outbox_event
          WHERE seq = ${seq} AND processed_at IS NULL
          FOR UPDATE
        )
        UPDATE outbox_event o
        SET processed_at = now(), last_error = ${lastError}
        FROM pending
        WHERE o.id = pending.id AND o.processed_at IS NULL
        RETURNING o.id AS id, pending.attempts AS attempts, pending.last_error AS last_error`);
      const row = claimed.rows[0] as { id: string; attempts: number; last_error: string | null } | undefined;
      if (!row) {
        const [existing] = await tx.select({ seq: schema.outboxEvent.seq }).from(schema.outboxEvent).where(eq(schema.outboxEvent.seq, seq));
        if (!existing) throw notFound();
        throw new DomainError('outbox_event_not_pending', 'Događaj je već obrađen ili odbačen.', 409);
      }
      await this.audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'outbox.discard',
        entityType: 'outbox_event',
        entityId: row.id,
        before: { attempts: row.attempts, lastError: row.last_error },
        after: { discarded: true, reason },
        ip: actor.ip,
      });
      return { seq, discarded: true };
    });
  }
}
