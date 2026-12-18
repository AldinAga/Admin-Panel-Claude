import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { safeErrorText } from '../common/errors';
import { Db, Tx, withTransaction } from '../db/database.module';
import { ProviderError } from './billing-state';
import { PROVIDER_TIMEOUT_MS, type Providers, withProviderTimeout } from './providers/providers';
import type { CreditNoteForDelivery } from './providers/sef-provider';

const logger = new Logger('CreditNoteDelivery');
const audit = new AuditService();

// The first send plus four retries. After that the note stays `failed` and an operator has to look at it.
export const MAX_SEF_ATTEMPTS = 5;

// A claimed note: held in `sending` while the provider is called after the claim committed (B17, same as invoices).
// stamp is sef_claimed_at as PostgreSQL text, so the conditional UPDATE that records the outcome matches exactly.
export interface NoteClaim {
  note: CreditNoteForDelivery;
  stamp: string;
  attempt: number;
}

// A note left in `sending` has an unknown outcome: SEF may already hold it. It becomes `failed`/outcome_unknown and
// is retried like any failed note, which is safe only because the adapter dedupes on note.id (see SefProvider).
export async function failStaleCreditNotes(tx: Tx): Promise<number> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    UPDATE credit_note SET sef_status = 'failed', sef_error = 'outcome_unknown'
    WHERE sef_status = 'sending' AND sef_claimed_at < now() - interval '15 minutes'
    RETURNING id`);
  for (const r of rows) {
    await audit.record(tx, { actorType: 'system', actorId: null, action: 'credit_note.sef', entityType: 'credit_note', entityId: r.id, before: { status: 'sending' }, after: { status: 'failed', error: 'outcome_unknown' } });
  }
  return rows.length;
}

// Claims `pending` notes, and `failed` ones that have attempts left and whose backoff (60 s, doubling, at most 1 h,
// counted from the last claim) has passed. `onlyId` is the first attempt right after the note was issued.
export async function claimCreditNotes(tx: Tx, limit: number, onlyId?: string): Promise<NoteClaim[]> {
  const { rows } = await tx.execute<{ id: string; number: string; amount: string; net: string; vat: string; vat_rate_bp: number; reason: string; invoice_number: string; stamp: string; attempts: number }>(sql`
    UPDATE credit_note n SET sef_status = 'sending', sef_claimed_at = clock_timestamp(), sef_attempts = n.sef_attempts + 1, sef_error = NULL
    FROM invoice i
    WHERE i.id = n.invoice_id
      AND n.id IN (SELECT c.id FROM credit_note c
                   WHERE (c.sef_status = 'pending'
                          OR (c.sef_status = 'failed' AND c.sef_attempts < ${MAX_SEF_ATTEMPTS}
                              AND c.sef_claimed_at < now() - least(60 * power(2, least(c.sef_attempts, 10) - 1), 3600) * interval '1 second'))
                     AND (${onlyId ?? null}::uuid IS NULL OR c.id = ${onlyId ?? null}::uuid)
                   ORDER BY c.created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING n.id, n.number, n.amount_minor::text AS amount, n.net_minor::text AS net, n.vat_minor::text AS vat, n.vat_rate_bp, n.reason,
              i.number AS invoice_number, n.sef_claimed_at::text AS stamp, n.sef_attempts AS attempts`);
  return rows.map((r) => ({
    note: { id: r.id, number: r.number, amountMinor: Number(r.amount), netMinor: Number(r.net), vatMinor: Number(r.vat), vatRateBp: r.vat_rate_bp, currency: 'RSD', reason: r.reason, invoiceNumber: r.invoice_number },
    stamp: r.stamp,
    attempt: r.attempts,
  }));
}

// Runs after the claim committed, outside any lock. One bad claim never stops the rest; a claim whose outcome could
// not be recorded stays `sending` and ends as outcome_unknown.
export async function deliverCreditNotes(db: Db, claims: NoteClaim[], providers: Providers, timeoutMs = PROVIDER_TIMEOUT_MS): Promise<number> {
  let recorded = 0;
  for (const { note, stamp, attempt } of claims) {
    try {
      let sefId: string | null = null;
      let error: string | null = null;
      try {
        const send = providers.sef.sendCreditNote?.bind(providers.sef);
        if (!send) throw new ProviderError('sef_not_configured');
        sefId = (await withProviderTimeout(send(note), timeoutMs)).sefId;
      } catch (err) {
        // A plain error (socket reset, parse failure) may come after SEF took the request.
        error = err instanceof ProviderError ? err.code : 'outcome_unknown';
        if (!(err instanceof ProviderError)) logger.error(`SEF failed for credit note ${note.id}: ${safeErrorText(err)}`);
      }
      const done = await withTransaction(db, async (tx) => {
        const r = await tx.execute<{ id: string }>(sql`
          UPDATE credit_note SET sef_status = ${error === null ? 'sent' : 'failed'}, sef_error = ${error}, sef_id = ${error === null ? sefId : null}
          WHERE id = ${note.id}::uuid AND sef_status = 'sending' AND sef_claimed_at = ${stamp}::timestamptz RETURNING id`);
        if (r.rows.length === 0) return false;
        await audit.record(tx, {
          actorType: 'system',
          actorId: null,
          action: 'credit_note.sef',
          entityType: 'credit_note',
          entityId: note.id,
          before: { status: 'sending' },
          after: error === null ? { status: 'sent', attempt } : { status: 'failed', error, attempt },
        });
        return true;
      });
      if (done) recorded++;
    } catch (err) {
      logger.error(`SEF step of credit note ${note.id} could not be recorded: ${safeErrorText(err)}`);
    }
  }
  return recorded;
}
