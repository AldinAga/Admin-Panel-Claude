import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, safeErrorText } from '../common/errors';
import { parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { asRecord, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { Page, SefStatus } from './billing-state';
import { BILLING_PROVIDERS } from './billing-tokens';
import { claimCreditNotes, deliverCreditNotes } from './credit-note-delivery';
import { nextCreditNoteNumber } from './credit-note-number';
import { creditVatOf } from './invoice-math';
import { auditPeriodKept } from './payment-posting';
import type { Providers } from './providers/providers';
import { extendForPaidInvoice } from './subscription-extension';

const logger = new Logger('CreditNotes');
const audit = new AuditService();

export interface CreditNoteView {
  id: string;
  number: string;
  invoiceId: string;
  invoiceNumber: string;
  clientId: string;
  amountMinor: number;
  // The gross amount split into tax base and VAT, as SEF needs it (proportional to the invoice).
  netMinor: number;
  vatMinor: number;
  vatRateBp: number;
  currency: 'RSD';
  reason: string;
  sefStatus: SefStatus;
  sefId: string | null;
  sefError: string | null;
  createdBy: string;
  createdAt: string;
}

type Row = {
  id: string;
  number: string;
  invoice_id: string;
  invoice_number: string;
  client_id: string;
  amount_minor: string;
  net_minor: string;
  vat_minor: string;
  vat_rate_bp: number;
  currency: 'RSD';
  reason: string;
  sef_status: SefStatus;
  sef_id: string | null;
  sef_error: string | null;
  created_by: string;
  created_at: string;
  ts: string;
};

const SELECT: SQL = sql`
  SELECT n.id, n.number, n.invoice_id, i.number AS invoice_number, n.client_id, n.amount_minor::text AS amount_minor, n.net_minor::text AS net_minor, n.vat_minor::text AS vat_minor, n.vat_rate_bp, n.currency, n.reason,
         n.sef_status, n.sef_id, n.sef_error, n.created_by,
         to_char(n.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at, n.created_at::text AS ts
  FROM credit_note n JOIN invoice i ON i.id = n.invoice_id`;

const viewOf = (r: Row): CreditNoteView => ({
  id: r.id,
  number: r.number,
  invoiceId: r.invoice_id,
  invoiceNumber: r.invoice_number,
  clientId: r.client_id,
  amountMinor: safe(r.amount_minor),
  netMinor: safe(r.net_minor),
  vatMinor: safe(r.vat_minor),
  vatRateBp: r.vat_rate_bp,
  currency: r.currency,
  reason: r.reason,
  sefStatus: r.sef_status,
  sefId: r.sef_id,
  sefError: r.sef_error,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

function safe(v: string | null): number {
  const n = Number(v ?? 0);
  if (!Number.isSafeInteger(n)) throw new Error(`Amount is not a safe integer: ${v}`);
  return n;
}

const invalid = (message: string) => new DomainError('validation_error', message, 400);
const invoiceMissing = () => new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
const noteMissing = () => new DomainError('credit_note_not_found', 'Knjižno odobrenje nije pronađeno.', 404);

// The detail page of an invoice lists its credit notes, oldest first.
export async function creditNotesOf(db: Db, invoiceId: string): Promise<CreditNoteView[]> {
  const { rows } = await db.execute<Row>(sql`${SELECT} WHERE n.invoice_id = ${invoiceId}::uuid ORDER BY n.created_at, n.id`);
  return rows.map(viewOf);
}

@Injectable()
export class CreditNotesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(BILLING_PROVIDERS) private readonly providers: Providers,
  ) {}

  async list(query: Record<string, unknown>): Promise<Page<CreditNoteView>> {
    const limit = parseLimit(query.limit, 100);
    const cursor = parseCursor(query.cursor);
    const invoiceId = single('invoiceId', query.invoiceId);
    if (invoiceId !== undefined && !UUID.test(invoiceId)) throw invalid('Parametar "invoiceId" mora biti ispravan identifikator.');
    const where: SQL[] = [];
    if (invoiceId) where.push(sql`n.invoice_id = ${invoiceId}::uuid`);
    if (cursor) where.push(sql`(n.created_at, n.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)`);
    const { rows } = await this.db.execute<Row>(sql`
      ${SELECT}
      ${where.length ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
      ORDER BY n.created_at DESC, n.id DESC
      LIMIT ${limit + 1}`);
    return toPage(rows.map((r) => ({ item: viewOf(r), ts: r.ts, id: r.id })), limit);
  }

  async get(id: string): Promise<CreditNoteView> {
    if (!UUID.test(id)) throw noteMissing();
    const { rows } = await this.db.execute<Row>(sql`${SELECT} WHERE n.id = ${id}::uuid`);
    if (rows.length === 0) throw noteMissing();
    return viewOf(rows[0]);
  }

  async create(invoiceId: string, body: unknown, actor: Actor): Promise<CreditNoteView> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['amountMinor', 'reason']);
    if (typeof b.amountMinor !== 'number' || !Number.isSafeInteger(b.amountMinor) || b.amountMinor < 1) {
      throw unprocessable('Polje "amountMinor" mora biti ceo broj veći od nule (iznos u parama).');
    }
    const amount = b.amountMinor;
    const reason = requiredText('reason', b.reason, 500);
    if (!UUID.test(invoiceId)) throw invoiceMissing();
    const id = invoiceId.toLowerCase();

    const created = await withTransaction(this.db, (tx) => this.issue(tx, id, amount, reason, actor));
    if (created.sefStatus === 'pending') await this.sendToSef(created.id);
    return this.get(created.id);
  }

  // Lock order: invoice -> subscription -> (inside extendForPaidInvoice) the feed lock. No payment row is locked:
  // F9 and a reversal lock payment -> invoice, so taking a payment lock here would invert that order. Allocation
  // rows of an invoice are only written under its invoice lock, which is what protects the release below.
  private async issue(tx: Tx, invoiceId: string, amount: number, reason: string, actor: Actor): Promise<{ id: string; sefStatus: SefStatus }> {
    const locked = await tx.execute<{ status: string; currency: string; client_id: string; subscription_id: string; sef_status: SefStatus; number: string; vat_rate_bp: number }>(sql`
      SELECT status, currency, client_id, subscription_id, sef_status, number, vat_rate_bp FROM invoice WHERE id = ${invoiceId}::uuid FOR UPDATE`);
    const inv = locked.rows[0];
    if (!inv) throw invoiceMissing();
    if (inv.status === 'void') throw new DomainError('invoice_void', 'Faktura je stornirana; knjižno odobrenje se ne izdaje.', 409);
    if (inv.currency !== 'RSD') throw new DomainError('currency_unsupported', 'Knjižno odobrenje se za sada izdaje samo za fakture u dinarima.', 422);
    await tx.execute(sql`SELECT id FROM subscription WHERE id = ${inv.subscription_id}::uuid FOR NO KEY UPDATE`);

    // A separate statement: it sees a credit or payment that committed while we waited for the lock.
    const { rows } = await tx.execute<{ total: string; credited: string; paid: string; vat: string; vat_credited: string }>(sql`
      SELECT i.total_minor::text AS total, i.credited_minor::text AS credited, i.vat_minor::text AS vat,
             coalesce((SELECT sum(c.vat_minor) FROM credit_note c WHERE c.invoice_id = i.id), 0)::text AS vat_credited,
             coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
                       WHERE a.invoice_id = i.id AND p.status = 'posted'), 0)::text AS paid
      FROM invoice i WHERE i.id = ${invoiceId}::uuid`);
    const total = safe(rows[0].total);
    const credited = safe(rows[0].credited);
    const paid = safe(rows[0].paid);
    if (amount > total - credited) {
      throw new DomainError('over_credit', `Iznos prelazi preostali iznos za odobrenje (${total - credited} para).`, 409);
    }

    const vat = creditVatOf(amount, { total, vat: safe(rows[0].vat) }, { amount: credited, vat: safe(rows[0].vat_credited) });
    const net = amount - vat;

    const { number } = await nextCreditNoteNumber(tx);
    // SEF holds a credit document only for an invoice it holds. An invoice that is still pending, sending or failed
    // there (or never goes there) gets no SEF credit note; the audit entry records why.
    // A note skipped here is not sent later if the invoice reaches SEF afterwards (the worker only retries notes
    // that were `pending`, `sending` or `failed`).
    const sefStatus: SefStatus = inv.sef_status === 'sent' ? 'pending' : 'not_applicable';
    const ins = await tx.execute<{ id: string }>(sql`
      INSERT INTO credit_note (number, invoice_id, client_id, reason, amount_minor, net_minor, vat_minor, vat_rate_bp, currency, sef_status, created_by)
      VALUES (${number}::text, ${invoiceId}::uuid, ${inv.client_id}::uuid, ${reason}::text, ${amount}::bigint, ${net}::bigint, ${vat}::bigint, ${inv.vat_rate_bp}::integer, 'RSD', ${sefStatus}::text, ${actor.id}::uuid)
      RETURNING id`);
    const noteId = ins.rows[0].id;

    // Money that was paid beyond what the invoice still asks for goes back to the payment as unallocated credit
    // (F9 allocates it), newest payment first. A row that reaches 0 is deleted: amount_minor must stay > 0.
    const creditedAfter = credited + amount;
    let release = Math.max(0, paid + creditedAfter - total);
    const released = release;
    if (release > 0) {
      const allocs = await tx.execute<{ payment_id: string; amount: string }>(sql`
        SELECT a.payment_id, a.amount_minor::text AS amount
        FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
        WHERE a.invoice_id = ${invoiceId}::uuid AND p.status = 'posted'
        ORDER BY p.created_at DESC, p.id DESC FOR UPDATE OF a`);
      for (const a of allocs.rows) {
        if (release === 0) break;
        const have = safe(a.amount);
        const take = Math.min(have, release);
        if (take === have) await tx.execute(sql`DELETE FROM payment_allocation WHERE payment_id = ${a.payment_id}::uuid AND invoice_id = ${invoiceId}::uuid`);
        else await tx.execute(sql`UPDATE payment_allocation SET amount_minor = amount_minor - ${take}::bigint WHERE payment_id = ${a.payment_id}::uuid AND invoice_id = ${invoiceId}::uuid`);
        release -= take;
      }
    }
    const paidAfter = paid - released;

    let statusAfter = inv.status;
    await tx.execute(sql`UPDATE invoice SET credited_minor = ${creditedAfter}::bigint WHERE id = ${invoiceId}::uuid`);
    if (creditedAfter === total) {
      statusAfter = 'credited';
      await tx.execute(sql`UPDATE invoice SET status = 'credited', paid_at = NULL WHERE id = ${invoiceId}::uuid`);
    } else if (inv.status === 'issued' && paidAfter >= total - creditedAfter) {
      // What the client already paid now covers the reduced invoice: it is paid, and the period follows (B10).
      statusAfter = 'paid';
      await tx.execute(sql`UPDATE invoice SET status = 'paid', paid_at = now() WHERE id = ${invoiceId}::uuid AND status = 'issued'`);
      if (!(await extendForPaidInvoice(tx, invoiceId, actor))) await auditPeriodKept(tx, invoiceId, actor);
    }

    await audit.record(tx, {
      actorType: 'operator',
      actorId: actor.id,
      action: 'credit_note.issue',
      entityType: 'credit_note',
      entityId: noteId,
      before: { invoiceStatus: inv.status, creditedMinor: credited, paidMinor: paid },
      after: { number, invoiceId, invoiceNumber: inv.number, amountMinor: amount, netMinor: net, vatMinor: vat, vatRateBp: inv.vat_rate_bp, reason, invoiceStatus: statusAfter, creditedMinor: creditedAfter, paidMinor: paidAfter, releasedToClientCreditMinor: released, ...(sefStatus === 'not_applicable' && inv.sef_status !== 'not_applicable' ? { sefSkipped: `invoice sef_status ${inv.sef_status}` } : {}), ...(inv.status === 'paid' && statusAfter === 'credited' ? { note: 'period not rolled back' } : {}) },
      ip: actor.ip,
    });
    return { id: noteId, sefStatus };
  }

  // The first attempt right after the commit. Anything it leaves behind (a crash, a `failed` outcome, a stuck `sending`)
  // is picked up by the worker's credit-note-delivery job, which retries with backoff and a bounded number of attempts.
  private async sendToSef(noteId: string): Promise<void> {
    try {
      const claims = await withTransaction(this.db, (tx) => claimCreditNotes(tx, 1, noteId));
      await deliverCreditNotes(this.db, claims, this.providers);
    } catch (err) {
      // The note exists and stays pending/sending; the worker retries it. Never fail the request over it.
      logger.error(`SEF step of credit note ${noteId} could not be recorded: ${safeErrorText(err)}`);
    }
  }
}
