import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type SQL } from 'drizzle-orm';
import { DomainError, safeErrorText } from '../common/errors';
import { parseCursor, parseLimit, single, toPage } from '../common/pagination';
import { asRecord, rejectUnknownFields, requiredText, unprocessable, UUID } from '../common/validation';
import { DB, Db, Tx, withTransaction } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { Currency, Page, PaymentSource, PaymentStatus } from './billing-state';
import { CURRENCIES, PAYMENT_STATUSES } from './billing-state';
import { deriveRsdMinor, eurCashEnabled, parseNbsRate } from './eur-cash';
import { allocateCredit, lineNotOpen, postPayment, reversePayment, safeInt } from './payment-posting';

export interface Payment {
  id: string;
  clientId: string;
  clientName: string;
  amountMinor: number;
  allocatedMinor: number;
  // F9: amount not yet allocated to an invoice (0 once reversed). Only the operator moves it.
  creditMinor: number;
  // Always RSD for cash paid in EUR: amountMinor is then the derived RSD amount and these two are its record.
  currency: Currency;
  eurMinor: number | null;
  nbsRate: string | null;
  receivedOn: string;
  source: PaymentSource;
  bankLineId: string | null;
  reference: string;
  note: string;
  status: PaymentStatus;
  reversedAt: string | null;
  reverseReason: string | null;
  allocations: Array<{ invoiceId: string; invoiceNumber: string; amountMinor: number }>;
  createdAt: string;
}

// POST payments also tells the operator when the paid period is already over (B28).
export interface PaymentCreated extends Payment {
  periodElapsed: boolean;
}

export interface PostExactResult {
  posted: number;
  failed: Array<{ lineId: string; code: string }>;
  // Set when the import has more exact lines after this batch: call again with `?after=<next>`.
  next: number | null;
}

export interface BillingSummary {
  currencies: Array<{ currency: Currency; openMinor: number; overdueMinor: number; creditMinor: number }>;
  openInvoices: number;
  overdueInvoices: number;
  lastPaymentOn: string | null;
}

const MAX_AMOUNT = 10_000_000_000_000; // 10^13 minor units
const POST_EXACT_MAX = 500; // exact lines one post-exact call may post
const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;
const BODY_FIELDS = ['clientId', 'amountMinor', 'eurMinor', 'nbsRate', 'currency', 'receivedOn', 'reference', 'note', 'allocations', 'force'] as const;

const notFound = () => new DomainError('payment_not_found', 'Uplata nije pronađena.', 404);
const badQuery = (message: string) => new DomainError('validation_error', message, 400);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);

type Row = {
  id: string;
  client_id: string;
  client_name: string;
  amount_minor: string;
  allocated_minor: string;
  currency: Currency;
  eur_minor: string | null;
  nbs_rate: string | null;
  received_on: string;
  source: PaymentSource;
  bank_line_id: string | null;
  reference: string;
  note: string;
  status: PaymentStatus;
  reversed_at: Date | string | null;
  reverse_reason: string | null;
  created_at: Date | string;
  ts: string;
  allocations: Array<{ invoiceId: string; invoiceNumber: string; amountMinor: number }>;
};

const SELECT = sql`
  SELECT p.id, p.client_id, c.name AS client_name, p.amount_minor::text AS amount_minor, p.currency, p.eur_minor::text AS eur_minor, p.nbs_rate::text AS nbs_rate,
         p.received_on::text AS received_on, p.source, p.bank_line_id, p.reference, p.note, p.status,
         p.reversed_at, p.reverse_reason, p.created_at, p.created_at::text AS ts,
         coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a WHERE a.payment_id = p.id), 0)::text AS allocated_minor,
         coalesce((SELECT json_agg(json_build_object('invoiceId', a.invoice_id, 'invoiceNumber', i.number, 'amountMinor', a.amount_minor)
                                   ORDER BY i.number)
                   FROM payment_allocation a JOIN invoice i ON i.id = a.invoice_id WHERE a.payment_id = p.id), '[]'::json) AS allocations
  FROM payment p JOIN client c ON c.id = p.client_id`;

// Raw execute() hands timestamptz back as text; the Date path covers a driver that parses it.
const iso = (v: Date | string): string => new Date(v).toISOString();

const view = (r: Row): Payment => ({
  id: r.id,
  clientId: r.client_id,
  clientName: r.client_name,
  amountMinor: safeInt(r.amount_minor),
  allocatedMinor: safeInt(r.allocated_minor),
  creditMinor: r.status === 'reversed' ? 0 : safeInt(r.amount_minor) - safeInt(r.allocated_minor),
  currency: r.currency,
  eurMinor: r.eur_minor === null ? null : safeInt(r.eur_minor),
  nbsRate: r.nbs_rate,
  receivedOn: r.received_on,
  source: r.source,
  bankLineId: r.bank_line_id,
  reference: r.reference,
  note: r.note,
  status: r.status,
  reversedAt: r.reversed_at ? iso(r.reversed_at) : null,
  reverseReason: r.reverse_reason,
  allocations: r.allocations,
  createdAt: iso(r.created_at),
});

function amountOf(label: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > MAX_AMOUNT) {
    throw unprocessable(`Polje "${label}" mora biti ceo broj od 1 do ${MAX_AMOUNT}.`);
  }
  return v;
}

function allocationsOf(v: unknown): Array<{ invoiceId: string; amountMinor: number }> {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) throw unprocessable('Raspodela može imati najviše 50 faktura.');
  const out = v.map((raw) => {
    const a = asRecord(raw);
    rejectUnknownFields(a, ['invoiceId', 'amountMinor']);
    if (!isUuid(a.invoiceId)) throw unprocessable('Polje "invoiceId" nije ispravno.');
    return { invoiceId: a.invoiceId.toLowerCase(), amountMinor: amountOf('amountMinor', a.amountMinor) };
  });
  if (new Set(out.map((a) => a.invoiceId)).size !== out.length) throw unprocessable('Faktura se u raspodeli može pojaviti samo jednom.');
  return out;
}

const dateOk = (s: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  private async load(db: Db | Tx, id: string): Promise<Payment> {
    const { rows } = await db.execute<Row>(sql`${SELECT} WHERE p.id = ${id}`);
    if (rows.length === 0) throw notFound();
    return view(rows[0]);
  }

  async list(query: Record<string, unknown>): Promise<Page<Payment>> {
    const limit = query.limit === undefined ? PAGE_DEFAULT : parseLimit(query.limit, PAGE_MAX);
    const cursor = parseCursor(query.cursor);
    const clientId = single('clientId', query.clientId);
    if (clientId !== undefined && !isUuid(clientId)) throw badQuery('Parametar "clientId" nije ispravan.');
    const status = single('status', query.status);
    if (status !== undefined && !(PAYMENT_STATUSES as readonly string[]).includes(status)) {
      throw badQuery('Status mora biti "posted" ili "reversed".');
    }
    const where: SQL[] = [];
    if (clientId) where.push(sql`p.client_id = ${clientId}`);
    if (status) where.push(sql`p.status = ${status}`);
    if (cursor) where.push(sql`(p.created_at, p.id) < (${cursor.ts}::timestamptz, ${cursor.id}::uuid)`);
    const filter = where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``;
    const { rows } = await this.db.execute<Row>(sql`${SELECT} ${filter} ORDER BY p.created_at DESC, p.id DESC LIMIT ${limit + 1}`);
    return toPage(rows.map((r) => ({ item: view(r), ts: r.ts, id: r.id })), limit);
  }

  async get(id: string): Promise<Payment> {
    if (!isUuid(id)) throw notFound();
    return this.load(this.db, id);
  }

  async create(body: unknown, actor: Actor): Promise<PaymentCreated> {
    const b = asRecord(body);
    rejectUnknownFields(b, BODY_FIELDS);
    // Cash in EUR is refused first and whole while the switch is off, whatever else is wrong with the body.
    const isEur = b.currency === 'EUR';
    if (isEur && !eurCashEnabled(process.env)) {
      throw new DomainError('eur_cash_disabled', 'Evidencija gotovinskih uplata u EUR nije uključena.', 422);
    }
    if (!isUuid(b.clientId)) throw unprocessable('Polje "clientId" nije ispravno.');
    if (!(CURRENCIES as readonly unknown[]).includes(b.currency)) throw unprocessable('Valuta mora biti RSD ili EUR.');
    // EUR: the operator gives the EUR amount and the NBS rate, the RSD amount is derived and is what posts.
    // RSD: the plain amount, and no EUR fields.
    let amountMinor: number;
    let eur: { eurMinor: number; nbsRate: string } | undefined;
    if (isEur) {
      if (b.amountMinor !== undefined) throw unprocessable('Za uplatu u EUR unesite iznos u EUR i kurs; iznos u dinarima se izračunava.');
      const eurMinor = amountOf('eurMinor', b.eurMinor);
      const rate = parseNbsRate(b.nbsRate);
      amountMinor = deriveRsdMinor(eurMinor, rate.e4);
      if (amountMinor > MAX_AMOUNT) throw unprocessable(`Izračunati iznos u dinarima prelazi ${MAX_AMOUNT}.`);
      eur = { eurMinor, nbsRate: rate.text };
    } else {
      if (b.eurMinor !== undefined || b.nbsRate !== undefined) throw unprocessable('Polja "eurMinor" i "nbsRate" važe samo za uplatu u EUR.');
      amountMinor = amountOf('amountMinor', b.amountMinor);
    }
    const currency: Currency = isEur ? 'RSD' : (b.currency as Currency);
    if (typeof b.receivedOn !== 'string' || !dateOk(b.receivedOn)) throw unprocessable('Polje "receivedOn" mora biti datum (GGGG-MM-DD).');
    const reference = b.reference === undefined || b.reference === null ? '' : requiredText('reference', b.reference, 200);
    const note = b.note === undefined || b.note === null || b.note === '' ? '' : requiredText('note', b.note, 500);
    const allocations = allocationsOf(b.allocations);
    if (b.force !== undefined && typeof b.force !== 'boolean') throw unprocessable('Polje "force" mora biti true ili false.');
    const forced = b.force === true;
    // Belgrade "today" from the database clock (B24): a payment cannot be received tomorrow.
    const today = (await this.db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
    if (b.receivedOn > today) throw unprocessable('Datum prijema ne može biti u budućnosti.');

    const posted = await withTransaction(this.db, async (tx) => {
      // F6: a pure-credit payment has no invoice to fail on over_allocation, so a retry or a second tab would
      // double it. Serialise per client (this tx holds no invoice lock yet, so lock order is intact), then refuse
      // an identical posted payment from the last minute, unless the operator says it is deliberate (`force`, audited).
      if (allocations.length === 0 && !forced) {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'payment-dup:' + (b.clientId as string).toLowerCase()}, 0))`);
        const dup = await tx.execute(sql`
          SELECT 1 FROM payment
          WHERE client_id = ${b.clientId} AND amount_minor = ${amountMinor} AND currency = ${currency} AND received_on = ${b.receivedOn}::date
            AND eur_minor IS NOT DISTINCT FROM ${eur?.eurMinor ?? null}::bigint AND nbs_rate IS NOT DISTINCT FROM ${eur?.nbsRate ?? null}::numeric
            AND reference = ${reference} AND source = 'manual' AND status = 'posted' AND created_at > now() - interval '1 minute'
            AND NOT EXISTS (SELECT 1 FROM payment_allocation a WHERE a.payment_id = payment.id)
          LIMIT 1`);
        if (dup.rows.length > 0) throw new DomainError('duplicate_payment', 'Identična uplata je upravo uneta. Proverite listu uplata.', 409);
      }
      return postPayment(
        tx,
        { source: 'manual', clientId: b.clientId as string, amountMinor, currency, receivedOn: b.receivedOn as string, reference, note, allocations, forced, eur },
        actor,
      );
    });
    return { ...(await this.load(this.db, posted.id)), periodElapsed: posted.periodElapsed };
  }

  // F9: the operator moves (part of) a payment's unallocated credit onto one invoice of the same client.
  async allocate(id: string, body: unknown, actor: Actor): Promise<PaymentCreated> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['invoiceId', 'amountMinor']);
    if (!isUuid(b.invoiceId)) throw unprocessable('Polje "invoiceId" nije ispravno.');
    const amountMinor = amountOf('amountMinor', b.amountMinor);
    if (!isUuid(id)) throw notFound();
    const done = await withTransaction(this.db, (tx) => allocateCredit(tx, id.toLowerCase(), { invoiceId: b.invoiceId as string, amountMinor }, actor));
    return { ...(await this.load(this.db, id.toLowerCase())), periodElapsed: done.periodElapsed };
  }

  async reverse(id: string, body: unknown, actor: Actor): Promise<Payment> {
    const b = asRecord(body);
    rejectUnknownFields(b, ['reason']);
    const reason = requiredText('reason', b.reason, 500);
    if (!isUuid(id)) throw notFound();
    await withTransaction(this.db, (tx) => reversePayment(tx, id.toLowerCase(), reason, actor));
    return this.load(this.db, id.toLowerCase());
  }

  async postBankLine(importId: string, lineId: string, body: unknown, actor: Actor): Promise<PaymentCreated> {
    const b = asRecord(body);
    // Not strict: amount, date and currency in the body are ignored on purpose, the line decides them.
    if (!isUuid(b.clientId)) throw unprocessable('Polje "clientId" nije ispravno.');
    const allocations = allocationsOf(b.allocations);
    if (!isUuid(importId) || !isUuid(lineId)) throw lineNotOpen();
    const posted = await withTransaction(this.db, async (tx) => {
      const own = await tx.execute(sql`SELECT 1 FROM bank_statement_line WHERE id = ${lineId} AND import_id = ${importId}`);
      if (own.rows.length === 0) throw lineNotOpen();
      return postPayment(tx, { source: 'bank_import', bankLineId: lineId.toLowerCase(), clientId: b.clientId as string, note: '', allocations }, actor);
    });
    return { ...(await this.load(this.db, posted.id)), periodElapsed: posted.periodElapsed };
  }

  // B14 and B25: each line in its own transaction, so a failure never blocks the rest and no invoice
  // lock is held across lines.
  async postExact(importId: string, actor: Actor, afterRaw?: unknown): Promise<PostExactResult> {
    const result: PostExactResult = { posted: 0, failed: [], next: null };
    const after = afterRaw === undefined ? 0 : /^\d{1,9}$/.test(String(afterRaw)) ? Number(afterRaw) : -1;
    if (after < 0) throw badQuery('Parametar "after" nije ispravan.');
    if (!isUuid(importId)) return result;
    // F10: match_exact was computed at import time; the open amount is read again here, and the line must still pay it in full.
    const { rows } = await this.db.execute<{ id: string; line_no: number; amount_minor: string; invoice_id: string; client_id: string; open_minor: string }>(sql`
      SELECT l.id, l.line_no, l.amount_minor::text AS amount_minor, i.id AS invoice_id, i.client_id,
             (i.total_minor - i.credited_minor - coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
                                        WHERE a.invoice_id = i.id AND p.status = 'posted'), 0))::text AS open_minor
      FROM bank_statement_line l JOIN invoice i ON i.id = l.suggested_invoice_id
      WHERE l.import_id = ${importId} AND l.status = 'suggested' AND l.match_exact AND l.line_no > ${after}
      ORDER BY l.line_no
      LIMIT ${POST_EXACT_MAX + 1}`);
    // One request posts at most POST_EXACT_MAX lines, each in its own transaction. `next` is the line to pass as
    // `after` for the rest (lines that stay suggested after a failure are skipped by `after`, so the walk ends).
    if (rows.length > POST_EXACT_MAX) {
      rows.length = POST_EXACT_MAX;
      result.next = rows[POST_EXACT_MAX - 1].line_no;
    }
    for (const line of rows) {
      if (safeInt(line.amount_minor) !== safeInt(line.open_minor)) {
        result.failed.push({ lineId: line.id, code: 'amount_mismatch' });
        continue;
      }
      try {
        await withTransaction(this.db, (tx) =>
          postPayment(
            tx,
            { source: 'bank_import', bankLineId: line.id, clientId: line.client_id, note: '', allocations: [{ invoiceId: line.invoice_id, amountMinor: safeInt(line.amount_minor) }] },
            actor,
          ),
        );
        result.posted++;
      } catch (err) {
        if (err instanceof DomainError) {
          result.failed.push({ lineId: line.id, code: err.code });
        } else {
          this.logger.error(`post-exact line ${line.id}: ${safeErrorText(err)}`);
          result.failed.push({ lineId: line.id, code: 'internal_error' });
        }
      }
    }
    return result;
  }

  async billingSummary(clientId: string): Promise<BillingSummary> {
    if (!isUuid(clientId) || (await this.db.execute(sql`SELECT 1 FROM client WHERE id = ${clientId}`)).rows.length === 0) {
      throw new DomainError('client_not_found', 'Klijent nije pronađen.', 404);
    }
    const money = await this.db.execute<{ currency: Currency; open_minor: string; overdue_minor: string; credit_minor: string }>(sql`
      WITH inv AS (
        SELECT i.currency, i.total_minor - i.credited_minor - coalesce(pa.paid, 0) AS open_minor,
               i.due_date < (now() AT TIME ZONE 'Europe/Belgrade')::date AS overdue
        FROM invoice i
        LEFT JOIN LATERAL (SELECT sum(a.amount_minor) AS paid FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
                           WHERE a.invoice_id = i.id AND p.status = 'posted') pa ON true
        WHERE i.client_id = ${clientId} AND i.status = 'issued'
      ), cr AS (
        SELECT p.currency, p.amount_minor - coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a WHERE a.payment_id = p.id), 0) AS credit_minor
        FROM payment p WHERE p.client_id = ${clientId} AND p.status = 'posted'
      )
      SELECT c.currency,
             coalesce((SELECT sum(open_minor) FROM inv WHERE inv.currency = c.currency), 0)::text AS open_minor,
             coalesce((SELECT sum(open_minor) FROM inv WHERE inv.currency = c.currency AND inv.overdue), 0)::text AS overdue_minor,
             coalesce((SELECT sum(credit_minor) FROM cr WHERE cr.currency = c.currency), 0)::text AS credit_minor
      FROM (SELECT currency FROM inv UNION SELECT currency FROM cr) c
      ORDER BY c.currency`);
    const counts = await this.db.execute<{ open_invoices: string; overdue_invoices: string; last_payment_on: string | null }>(sql`
      SELECT (SELECT count(*) FROM invoice WHERE client_id = ${clientId} AND status = 'issued') AS open_invoices,
             (SELECT count(*) FROM invoice WHERE client_id = ${clientId} AND status = 'issued'
                AND due_date < (now() AT TIME ZONE 'Europe/Belgrade')::date) AS overdue_invoices,
             (SELECT max(received_on)::text FROM payment WHERE client_id = ${clientId} AND status = 'posted') AS last_payment_on`);
    return {
      currencies: money.rows.map((r) => ({
        currency: r.currency,
        openMinor: safeInt(r.open_minor),
        overdueMinor: safeInt(r.overdue_minor),
        creditMinor: safeInt(r.credit_minor),
      })),
      openInvoices: Number(counts.rows[0].open_invoices),
      overdueInvoices: Number(counts.rows[0].overdue_invoices),
      lastPaymentOn: counts.rows[0].last_payment_on,
    };
  }
}
