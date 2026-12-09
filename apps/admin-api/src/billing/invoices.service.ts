import { Inject, Injectable } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { afterCursor, parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { asRecord, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import type { BillingConfig } from '../config';
import { DB, Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import type { Actor } from '../operators/operators.service';
import type { Currency, EmailStatus, InvoiceStatus, Page, PdfStatus, SefStatus } from './billing-state';
import { INVOICE_MODES, INVOICE_STATUSES } from './billing-state';
import { BILLING_CONFIG } from './billing-tokens';
import { type CreditNoteView, creditNotesOf } from './credit-notes.service';
import { issueInvoice } from './invoice-issuer';

// Wire contract (plan, "Wire contract"). Money is integer minor units, dates YYYY-MM-DD, timestamps ISO strings.
export interface InvoiceListItem {
  id: string;
  number: string;
  reference: string;
  clientId: string;
  clientName: string;
  subscriptionId: string;
  productKey: string;
  periodStart: string;
  periodEnd: string;
  issueDate: string;
  dueDate: string;
  currency: Currency;
  netMinor: number;
  vatMinor: number;
  totalMinor: number;
  paidMinor: number;
  creditedMinor: number;
  status: InvoiceStatus;
  overdue: boolean;
  sefStatus: SefStatus;
  sefError: string | null;
  pdfStatus: PdfStatus;
  emailStatus: EmailStatus;
  createdAt: string;
}

export interface InvoiceDetail extends InvoiceListItem {
  vatRateBp: number;
  vatNote: string | null;
  buyer: Record<string, unknown>;
  seller: Record<string, unknown>;
  sefId: string | null;
  pdfError: string | null;
  emailError: string | null;
  voidedAt: string | null;
  voidReason: string | null;
  paidAt: string | null;
  lines: Array<{ position: number; description: string; quantity: number; unitPriceMinor: number; netMinor: number }>;
  allocations: Array<{ paymentId: string; amountMinor: number; receivedOn: string; paymentStatus: string }>;
  notices: Array<{ kind: string; day: string; error: string | null; createdAt: string }>;
  creditNotes: CreditNoteView[];
}

const DEFAULT_PAGE = 25;
const MAX_PAGE = 100;
// A void is only possible while SEF holds nothing: pending or failed means it never accepted the invoice.
const VOIDABLE_SEF: readonly string[] = ['not_applicable', 'pending', 'failed'];

const invalid = (message: string) => new DomainError('validation_error', message, 400);
const notFound = () => new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
const locked = () =>
  new DomainError('invoice_locked', 'Faktura se ne može stornirati: plaćena je, ima uplatu, ima knjižno odobrenje ili je SEF već prihvatio. Izdajte knjižno odobrenje.', 409);

// bigint columns arrive as text; a value past 2^53 would silently lose cents, so refuse it.
function money(v: string | null): number {
  const n = Number(v ?? 0);
  if (!Number.isSafeInteger(n)) throw new Error(`Amount is not a safe integer: ${v}`);
  return n;
}

type Row = {
  id: string;
  number: string;
  reference: string;
  client_id: string;
  client_name: string;
  subscription_id: string;
  product_key: string;
  period_start: string;
  period_end: string;
  issue_date: string;
  due_date: string;
  currency: Currency;
  net_minor: string;
  vat_minor: string;
  total_minor: string;
  paid_minor: string;
  credited_minor: string;
  status: InvoiceStatus;
  overdue: boolean;
  sef_status: SefStatus;
  sef_error: string | null;
  pdf_status: PdfStatus;
  email_status: EmailStatus;
  created_at: string;
  ts: string;
  vat_rate_bp: number;
  vat_note: string | null;
  buyer: Record<string, unknown>;
  seller: Record<string, unknown>;
  sef_id: string | null;
  pdf_error: string | null;
  email_error: string | null;
  voided_at: string | null;
  void_reason: string | null;
  paid_at: string | null;
}

// drizzle hands timestamps over as driver text, so the ISO form is built in SQL.
const isoSql = (col: string): SQL => sql`to_char(${sql.raw(col)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

// B8: paidMinor and overdue are computed here, in SQL, so filters and cursor pages agree with the values shown.
const OVERDUE: SQL = sql`(invoice.status = 'issued' AND invoice.due_date < (now() AT TIME ZONE 'Europe/Belgrade')::date)`;
const SELECT_INVOICE: SQL = sql`
  SELECT invoice.id, invoice.number, invoice.reference, invoice.client_id, c.name AS client_name, invoice.subscription_id,
         pr.key AS product_key, ${isoSql('invoice.period_start')} AS period_start, ${isoSql('invoice.period_end')} AS period_end,
         to_char(invoice.issue_date, 'YYYY-MM-DD') AS issue_date, to_char(invoice.due_date, 'YYYY-MM-DD') AS due_date,
         invoice.currency, invoice.net_minor::text AS net_minor, invoice.vat_minor::text AS vat_minor,
         invoice.total_minor::text AS total_minor,
         coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a JOIN payment pay ON pay.id = a.payment_id
                   WHERE a.invoice_id = invoice.id AND pay.status = 'posted'), 0)::text AS paid_minor,
         invoice.credited_minor::text AS credited_minor,
         invoice.status, ${OVERDUE} AS overdue,
         invoice.sef_status, invoice.sef_error, invoice.pdf_status, invoice.email_status,
         ${isoSql('invoice.created_at')} AS created_at, invoice.created_at::text AS ts,
         invoice.vat_rate_bp, invoice.vat_note, invoice.buyer, invoice.seller, invoice.sef_id, invoice.pdf_error,
         invoice.email_error, ${isoSql('invoice.voided_at')} AS voided_at, invoice.void_reason, ${isoSql('invoice.paid_at')} AS paid_at
  FROM invoice
  JOIN client c ON c.id = invoice.client_id
  JOIN subscription s ON s.id = invoice.subscription_id
  JOIN product pr ON pr.id = s.product_id`;

const itemOf = (r: Row): InvoiceListItem => ({
  id: r.id,
  number: r.number,
  reference: r.reference,
  clientId: r.client_id,
  clientName: r.client_name,
  subscriptionId: r.subscription_id,
  productKey: r.product_key,
  periodStart: r.period_start,
  periodEnd: r.period_end,
  issueDate: r.issue_date,
  dueDate: r.due_date,
  currency: r.currency,
  netMinor: money(r.net_minor),
  vatMinor: money(r.vat_minor),
  totalMinor: money(r.total_minor),
  paidMinor: money(r.paid_minor),
  creditedMinor: money(r.credited_minor),
  status: r.status,
  overdue: r.overdue,
  sefStatus: r.sef_status,
  sefError: r.sef_error,
  pdfStatus: r.pdf_status,
  emailStatus: r.email_status,
  createdAt: r.created_at,
});

function uuidFilter(name: string, raw: unknown): string | undefined {
  const v = single(name, raw);
  if (v === undefined) return undefined;
  if (!UUID.test(v)) throw invalid(`Parametar "${name}" mora biti ispravan identifikator.`);
  return v;
}

const audit = new AuditService();

@Injectable()
export class InvoicesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(BILLING_CONFIG) private readonly config: BillingConfig,
  ) {}

  async list(query: Record<string, unknown>): Promise<Page<InvoiceListItem>> {
    const limit = query.limit === undefined ? DEFAULT_PAGE : parseLimit(query.limit, MAX_PAGE);
    const cursor = parseCursor(query.cursor);
    const clientId = uuidFilter('clientId', query.clientId);
    const status = single('status', query.status);
    if (status !== undefined && !(INVOICE_STATUSES as readonly string[]).includes(status)) {
      throw invalid('Status mora biti "issued", "paid", "void" ili "credited".');
    }
    const overdue = single('overdue', query.overdue);
    if (overdue !== undefined && overdue !== 'true') throw invalid('Parametar "overdue" može imati samo vrednost "true".');
    const sef = single('sef', query.sef);
    if (sef !== undefined && sef !== 'failed') throw invalid('Parametar "sef" može imati samo vrednost "failed".');

    const where: SQL[] = [];
    if (clientId) where.push(sql`invoice.client_id = ${clientId}::uuid`);
    if (status) where.push(sql`invoice.status = ${status}::text`);
    if (overdue) where.push(OVERDUE);
    if (sef) where.push(sql`invoice.sef_status = 'failed'`);
    const after = afterCursor(schema.invoice.createdAt, schema.invoice.id, cursor);
    if (after) where.push(after);

    const { rows } = await this.db.execute<Row>(sql`
      ${SELECT_INVOICE}
      ${where.length ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
      ORDER BY invoice.created_at DESC, invoice.id DESC
      LIMIT ${limit + 1}`);
    return toPage(
      rows.map((r) => ({ item: itemOf(r), ts: r.ts, id: r.id })),
      limit,
    );
  }

  async get(id: string): Promise<InvoiceDetail> {
    if (!UUID.test(id)) throw notFound();
    const { rows } = await this.db.execute<Row>(sql`${SELECT_INVOICE} WHERE invoice.id = ${id}::uuid`);
    if (rows.length === 0) throw notFound();
    const r = rows[0];
    const lines = await this.db.execute<{ position: number; description: string; quantity: number; unit_price_minor: string; net_minor: string }>(sql`
      SELECT position, description, quantity, unit_price_minor::text, net_minor::text FROM invoice_line
      WHERE invoice_id = ${id}::uuid ORDER BY position`);
    const allocations = await this.db.execute<{ payment_id: string; amount_minor: string; received_on: string; status: string }>(sql`
      SELECT a.payment_id, a.amount_minor::text, to_char(p.received_on, 'YYYY-MM-DD') AS received_on, p.status
      FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
      WHERE a.invoice_id = ${id}::uuid ORDER BY p.created_at, p.id`);
    const notices = await this.db.execute<{ kind: string; day: string; error: string | null; created_at: string }>(sql`
      SELECT kind, to_char(day, 'YYYY-MM-DD') AS day, error, ${isoSql('created_at')} AS created_at FROM invoice_notice
      WHERE invoice_id = ${id}::uuid ORDER BY day, created_at`);
    return {
      ...itemOf(r),
      vatRateBp: r.vat_rate_bp,
      vatNote: r.vat_note,
      buyer: r.buyer,
      seller: r.seller,
      sefId: r.sef_id,
      pdfError: r.pdf_error,
      emailError: r.email_error,
      voidedAt: r.voided_at,
      voidReason: r.void_reason,
      paidAt: r.paid_at,
      lines: lines.rows.map((l) => ({
        position: l.position,
        description: l.description,
        quantity: l.quantity,
        unitPriceMinor: money(l.unit_price_minor),
        netMinor: money(l.net_minor),
      })),
      allocations: allocations.rows.map((a) => ({
        paymentId: a.payment_id,
        amountMinor: money(a.amount_minor),
        receivedOn: a.received_on,
        paymentStatus: a.status,
      })),
      notices: notices.rows.map((n) => ({ kind: n.kind, day: n.day, error: n.error, createdAt: n.created_at })),
      creditNotes: await creditNotesOf(this.db, id),
    };
  }

  async create(body: unknown, actor: Actor): Promise<InvoiceDetail> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['subscriptionId', 'mode', 'force']);
    if (typeof b.subscriptionId !== 'string' || !UUID.test(b.subscriptionId)) {
      throw unprocessable('Polje "subscriptionId" mora biti ispravan identifikator pretplate.');
    }
    if (typeof b.mode !== 'string' || !(INVOICE_MODES as readonly string[]).includes(b.mode)) {
      throw unprocessable('Polje "mode" mora biti "next" ili "renew".');
    }
    if (b.force !== undefined && typeof b.force !== 'boolean') throw unprocessable('Polje "force" mora biti true ili false.');
    const input = { subscriptionId: b.subscriptionId, mode: b.mode as 'next' | 'renew', force: b.force === true };
    const { id } = await withTransaction(this.db, (tx) => issueInvoice(tx, input, actor, this.config));
    return this.get(id);
  }

  async void(id: string, body: unknown, actor: Actor): Promise<InvoiceDetail> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['reason']);
    const reason = requiredText('reason', b.reason, 500);
    if (!UUID.test(id)) throw notFound();
    await withTransaction(this.db, async (tx) => {
      // B25: the invoice row is locked first, then (in a new statement, so it sees any payment that
      // committed while we waited) the allocations are counted.
      const { rows } = await tx.execute<{ status: string; sef_status: string; sef_error: string | null; credited: string }>(
        sql`SELECT status, sef_status, sef_error, credited_minor::text AS credited FROM invoice WHERE id = ${id}::uuid FOR UPDATE`,
      );
      if (rows.length === 0) throw notFound();
      const allocated = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
        WHERE a.invoice_id = ${id}::uuid AND p.status = 'posted'`);
      // delivery.ts marks a stuck send `failed: outcome_unknown`: SEF may already hold the invoice, so it stays.
      const sefMayHold = rows[0].sef_status === 'failed' && rows[0].sef_error === 'outcome_unknown';
      if (rows[0].status !== 'issued' || !VOIDABLE_SEF.includes(rows[0].sef_status) || sefMayHold || allocated.rows[0].n > 0 || Number(rows[0].credited) > 0) throw locked();
      const done = await tx.execute(sql`
        UPDATE invoice SET status = 'void', voided_at = now(), void_reason = ${reason}::text
        WHERE id = ${id}::uuid AND status = 'issued' RETURNING id`);
      if (done.rows.length === 0) throw locked();
      await audit.record(tx, {
        actorType: 'operator',
        actorId: actor.id,
        action: 'invoice.void',
        entityType: 'invoice',
        entityId: id,
        before: { status: 'issued' },
        after: { status: 'void', reason },
        ip: actor.ip,
      });
    });
    return this.get(id);
  }
}
