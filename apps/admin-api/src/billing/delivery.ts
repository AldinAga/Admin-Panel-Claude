import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, safeErrorText } from '../common/errors';
import { Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import type { Actor } from '../operators/operators.service';
import { DELIVERY_CHANNELS, DeliveryChannel, InvoiceForDelivery, ProviderError } from './billing-state';
import type { InvoiceDetail } from './invoices.service';
import type { Providers } from './providers/providers';

const logger = new Logger('InvoiceDelivery');
const audit = new AuditService();

// A claimed row: the worker holds it in `sending` and calls the provider after the claim commits (B17).
// claimedAt is the stamp as PostgreSQL text: a JS Date would cut it to milliseconds and the
// conditional UPDATE that records the outcome would never match.
export interface Claim {
  invoiceId: string;
  channel: DeliveryChannel;
  claimedAt: string;
}

// Column names are constants of this file, never request input, so sql.raw is safe here.
const COLS: Record<DeliveryChannel, { status: string; claimed: string; error: string; ok: string; action: string }> = {
  sef: { status: 'sef_status', claimed: 'sef_claimed_at', error: 'sef_error', ok: 'sent', action: 'invoice.sef' },
  pdf: { status: 'pdf_status', claimed: 'pdf_claimed_at', error: 'pdf_error', ok: 'ready', action: 'invoice.pdf' },
  email: { status: 'email_status', claimed: 'email_claimed_at', error: 'email_error', ok: 'sent', action: 'invoice.email' },
};
const col = (name: string) => sql.raw(name);

const auditChannel = (tx: Tx, channel: DeliveryChannel, invoiceId: string, before: unknown, after: unknown) =>
  audit.record(tx, {
    actorType: 'system',
    actorId: null,
    action: COLS[channel].action,
    entityType: 'invoice',
    entityId: invoiceId,
    before,
    after,
  });

// A row left in `sending` is 'outcome unknown': SEF may already hold the invoice, so only an operator retry sends again.
export async function failStaleSending(tx: Tx): Promise<number> {
  let n = 0;
  for (const channel of DELIVERY_CHANNELS) {
    const c = COLS[channel];
    const { rows } = await tx.execute<{ id: string }>(sql`
      UPDATE invoice SET ${col(c.status)} = 'failed', ${col(c.error)} = 'outcome_unknown'
      WHERE ${col(c.status)} = 'sending' AND ${col(c.claimed)} < now() - interval '15 minutes'
      RETURNING id`);
    for (const r of rows) await auditChannel(tx, channel, r.id, { status: 'sending' }, { status: 'failed', error: 'outcome_unknown' });
    n += rows.length;
  }
  return n;
}

export async function claimDeliveries(tx: Tx, limit: number): Promise<Claim[]> {
  // An email whose PDF failed can never go out: fail it here, without a provider call.
  const dead = await tx.execute<{ id: string }>(sql`
    UPDATE invoice SET email_status = 'failed', email_error = 'pdf_unavailable'
    WHERE id IN (SELECT id FROM invoice WHERE email_status = 'pending' AND pdf_status = 'failed' AND status <> 'void'
                 ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    RETURNING id`);
  for (const r of dead.rows) await auditChannel(tx, 'email', r.id, { status: 'pending' }, { status: 'failed', error: 'pdf_unavailable' });

  const claims: Claim[] = [];
  for (const channel of DELIVERY_CHANNELS) {
    const c = COLS[channel];
    // The email waits for its PDF; a void invoice is never delivered.
    const ready = channel === 'email' ? sql`AND pdf_status = 'ready'` : sql``;
    const { rows } = await tx.execute<{ id: string; stamp: string }>(sql`
      UPDATE invoice SET ${col(c.status)} = 'sending', ${col(c.claimed)} = clock_timestamp()
      WHERE id IN (SELECT id FROM invoice WHERE ${col(c.status)} = 'pending' AND status <> 'void' ${ready}
                   ORDER BY created_at LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING id, ${col(c.claimed)}::text AS stamp`);
    for (const r of rows) claims.push({ invoiceId: r.id, channel, claimedAt: r.stamp });
  }
  return claims;
}

async function load(db: Db, id: string): Promise<{ invoice: InvoiceForDelivery; email: string | null }> {
  const [invoice] = await db.select().from(schema.invoice).where(eq(schema.invoice.id, id));
  const lines = await db.select().from(schema.invoiceLine).where(eq(schema.invoiceLine.invoiceId, id));
  const { rows } = await db.execute<{ email: string | null }>(sql`SELECT contact_email AS email FROM client WHERE id = ${invoice.clientId}`);
  return { invoice: { ...invoice, lines: lines.sort((a, b) => a.position - b.position) }, email: rows[0]?.email ?? null };
}

async function callProvider(channel: DeliveryChannel, invoice: InvoiceForDelivery, email: string | null, p: Providers): Promise<string | null> {
  if (channel === 'sef') return (await p.sef.send(invoice)).sefId;
  if (channel === 'pdf') return (await p.pdf.render(invoice)).ref;
  if (!email) throw new ProviderError('email_not_configured');
  await p.mailer.send({ to: email, subject: `Faktura ${invoice.number}`, text: `Faktura ${invoice.number} u prilogu.`, attachmentRef: invoice.pdfRef ?? undefined });
  return null;
}

// Runs after the claim committed, outside any lock. One bad claim never stops the rest; a claim whose
// outcome could not be recorded stays `sending` and ends as outcome_unknown.
export async function deliverClaims(db: Db, claims: Claim[], providers: Providers): Promise<number> {
  let recorded = 0;
  for (const claim of claims) {
    try {
      const { invoice, email } = await load(db, claim.invoiceId);
      const c = COLS[claim.channel];
      let ref: string | null = null;
      let error: string | null = null;
      try {
        ref = await callProvider(claim.channel, invoice, email, providers);
      } catch (err) {
        error = err instanceof ProviderError ? err.code : 'provider_error';
      }
      const refCol = claim.channel === 'sef' ? sql`, sef_id = ${ref}` : claim.channel === 'pdf' ? sql`, pdf_ref = ${ref}` : sql``;
      const done = await withTransaction(db, async (tx) => {
        // The stamp makes this a claim check: a run that lost the row records nothing.
        const { rows } = await tx.execute<{ id: string }>(sql`
          UPDATE invoice SET ${col(c.status)} = ${error === null ? c.ok : 'failed'}, ${col(c.error)} = ${error} ${error === null ? refCol : sql``}
          WHERE id = ${claim.invoiceId} AND ${col(c.status)} = 'sending' AND ${col(c.claimed)} = ${claim.claimedAt}::timestamptz
          RETURNING id`);
        if (rows.length === 0) return false;
        await auditChannel(tx, claim.channel, claim.invoiceId, { status: 'sending' }, error === null ? { status: c.ok } : { status: 'failed', error });
        return true;
      });
      if (done) recorded++;
    } catch (err) {
      logger.error(`Delivery of ${claim.channel} for invoice ${claim.invoiceId} failed: ${safeErrorText(err)}`);
    }
  }
  return recorded;
}

export async function retryDelivery(db: Db, id: string, channel: DeliveryChannel, actor: Actor): Promise<InvoiceDetail> {
  if (!DELIVERY_CHANNELS.includes(channel)) throw new DomainError('validation_error', 'Kanal mora biti sef, pdf ili email.', 400);
  const c = COLS[channel];
  await withTransaction(db, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      UPDATE invoice SET ${col(c.status)} = 'pending', ${col(c.error)} = NULL, ${col(c.claimed)} = NULL
      WHERE id = ${id} AND ${col(c.status)} = 'failed' RETURNING id`);
    if (rows.length === 0) {
      const exists = await tx.execute(sql`SELECT 1 FROM invoice WHERE id = ${id}`);
      if (exists.rows.length === 0) throw new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
      throw new DomainError('not_failed', 'Isporuka nije u stanju greške.', 409);
    }
    await audit.record(tx, {
      actorType: 'operator',
      actorId: actor.id,
      action: 'invoice.delivery_retry',
      entityType: 'invoice',
      entityId: id,
      before: { channel, status: 'failed' },
      after: { channel, status: 'pending' },
      ip: actor.ip,
    });
  });
  return loadDetail(db, id);
}

// Timestamps are formatted in SQL: the driver hands back strings or Dates depending on the path.
const ts = (c: string) => sql.raw("to_char(" + c + " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')");
const num = (v: unknown) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('amount out of safe range');
  return n;
};

// The same shape as GET invoices/:id, read here so this lane is self-contained (InvoicesService belongs to another lane).
async function loadDetail(db: Db, id: string): Promise<InvoiceDetail> {
  const today = sql`(now() AT TIME ZONE 'Europe/Belgrade')::date`;
  const { rows } = await db.execute<Record<string, unknown>>(sql`
    SELECT i.*, ${ts('i.created_at')} AS created_iso, ${ts('i.voided_at')} AS voided_iso, ${ts('i.paid_at')} AS paid_iso, c.name AS client_name, p.key AS product_key,
           to_char(i.period_start AT TIME ZONE 'Europe/Belgrade', 'YYYY-MM-DD') AS period_start_d,
           to_char(i.period_end AT TIME ZONE 'Europe/Belgrade', 'YYYY-MM-DD') AS period_end_d,
           to_char(i.issue_date, 'YYYY-MM-DD') AS issue_d, to_char(i.due_date, 'YYYY-MM-DD') AS due_d,
           coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a JOIN payment pm ON pm.id = a.payment_id
                     WHERE a.invoice_id = i.id AND pm.status = 'posted'), 0) AS paid,
           (i.status = 'issued' AND i.due_date < ${today}) AS overdue
    FROM invoice i JOIN client c ON c.id = i.client_id JOIN subscription s ON s.id = i.subscription_id JOIN product p ON p.id = s.product_id
    WHERE i.id = ${id}`);
  const r = rows[0];
  if (!r) throw new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
  const lines = await db.execute<Record<string, unknown>>(
    sql`SELECT position, description, quantity, unit_price_minor, net_minor FROM invoice_line WHERE invoice_id = ${id} ORDER BY position`,
  );
  const allocations = await db.execute<Record<string, unknown>>(sql`
    SELECT a.payment_id, a.amount_minor, to_char(pm.received_on, 'YYYY-MM-DD') AS received_on, pm.status
    FROM payment_allocation a JOIN payment pm ON pm.id = a.payment_id WHERE a.invoice_id = ${id} ORDER BY pm.created_at, pm.id`);
  const notices = await db.execute<Record<string, unknown>>(sql`
    SELECT kind, to_char(day, 'YYYY-MM-DD') AS day, error, ${ts('created_at')} AS created_iso FROM invoice_notice WHERE invoice_id = ${id} ORDER BY created_at, id`);
  return {
    id: r.id as string,
    number: r.number as string,
    reference: r.reference as string,
    clientId: r.client_id as string,
    clientName: r.client_name as string,
    subscriptionId: r.subscription_id as string,
    productKey: r.product_key as string,
    periodStart: r.period_start_d as string,
    periodEnd: r.period_end_d as string,
    issueDate: r.issue_d as string,
    dueDate: r.due_d as string,
    currency: r.currency as InvoiceDetail['currency'],
    netMinor: num(r.net_minor),
    vatMinor: num(r.vat_minor),
    totalMinor: num(r.total_minor),
    paidMinor: num(r.paid),
    status: r.status as InvoiceDetail['status'],
    overdue: r.overdue === true,
    sefStatus: r.sef_status as InvoiceDetail['sefStatus'],
    sefError: (r.sef_error as string | null) ?? null,
    pdfStatus: r.pdf_status as InvoiceDetail['pdfStatus'],
    emailStatus: r.email_status as InvoiceDetail['emailStatus'],
    createdAt: r.created_iso as string,
    vatRateBp: Number(r.vat_rate_bp),
    vatNote: (r.vat_note as string | null) ?? null,
    buyer: r.buyer as Record<string, unknown>,
    seller: r.seller as Record<string, unknown>,
    sefId: (r.sef_id as string | null) ?? null,
    pdfError: (r.pdf_error as string | null) ?? null,
    emailError: (r.email_error as string | null) ?? null,
    voidedAt: (r.voided_iso as string | null) ?? null,
    voidReason: (r.void_reason as string | null) ?? null,
    paidAt: (r.paid_iso as string | null) ?? null,
    lines: lines.rows.map((l) => ({
      position: Number(l.position),
      description: l.description as string,
      quantity: Number(l.quantity),
      unitPriceMinor: num(l.unit_price_minor),
      netMinor: num(l.net_minor),
    })),
    allocations: allocations.rows.map((a) => ({
      paymentId: a.payment_id as string,
      amountMinor: num(a.amount_minor),
      receivedOn: a.received_on as string,
      paymentStatus: a.status as string,
    })),
    notices: notices.rows.map((n) => ({
      kind: n.kind as string,
      day: n.day as string,
      error: (n.error as string | null) ?? null,
      createdAt: n.created_iso as string,
    })),
  };
}
