import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError, safeErrorText } from '../common/errors';
import { Db, Tx, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import type { Actor } from '../operators/operators.service';
import { DELIVERY_CHANNELS, DeliveryChannel, InvoiceForDelivery, ProviderError } from './billing-state';
import { PROVIDER_TIMEOUT_MS, type Providers, withProviderTimeout } from './providers/providers';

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
  if (!email) throw new ProviderError('no_recipient');
  await p.mailer.send({ to: email, subject: `Faktura ${invoice.number}`, text: `Faktura ${invoice.number} u prilogu.`, attachmentRef: invoice.pdfRef ?? undefined });
  return null;
}

// Runs after the claim committed, outside any lock. One bad claim never stops the rest; a claim whose
// outcome could not be recorded stays `sending` and ends as outcome_unknown.
export async function deliverClaims(db: Db, claims: Claim[], providers: Providers, timeoutMs = PROVIDER_TIMEOUT_MS): Promise<number> {
  let recorded = 0;
  for (const claim of claims) {
    try {
      const { invoice, email } = await load(db, claim.invoiceId);
      const c = COLS[claim.channel];
      let ref: string | null = null;
      let error: string | null = null;
      try {
        // The invoice may have been voided between the claim and now: nothing leaves the building for it.
        if (invoice.status === 'void') error = 'invoice_void';
        else ref = await withProviderTimeout(callProvider(claim.channel, invoice, email, providers), timeoutMs);
      } catch (err) {
        // A plain error on SEF (socket reset, parse failure) may come after SEF took the request.
        error = err instanceof ProviderError ? err.code : claim.channel === 'sef' ? 'outcome_unknown' : 'provider_error';
        if (!(err instanceof ProviderError)) logger.error(`Provider ${claim.channel} failed for invoice ${claim.invoiceId}: ${safeErrorText(err)}`);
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
        // F5: the invoice was voided while the mail was in flight. The mail did go out, so the status stays `sent`,
        // but the row is flagged and audited so the operator can tell the client to disregard it.
        if (claim.channel === 'email' && error === null) {
          const { rows: v } = await tx.execute<{ id: string }>(sql`
            UPDATE invoice SET email_error = 'sent_after_void' WHERE id = ${claim.invoiceId} AND status = 'void' RETURNING id`);
          if (v.length > 0) {
            await audit.record(tx, { actorType: 'system', actorId: null, action: 'invoice.email_sent_after_void', entityType: 'invoice', entityId: claim.invoiceId, before: null, after: { status: 'sent', error: 'sent_after_void' } });
          }
        }
        return true;
      });
      if (done) recorded++;
    } catch (err) {
      logger.error(`Delivery of ${claim.channel} for invoice ${claim.invoiceId} failed: ${safeErrorText(err)}`);
    }
  }
  return recorded;
}

// SEF may already hold an invoice whose call ended in outcome_unknown, so sending again can duplicate it:
// the operator has to say they know (confirmDuplicateRisk) and the audit entry keeps that.
export async function retryDelivery(db: Db, id: string, channel: DeliveryChannel, actor: Actor, confirmDuplicateRisk?: boolean): Promise<void> {
  if (!DELIVERY_CHANNELS.includes(channel)) throw new DomainError('validation_error', 'Kanal mora biti sef, pdf ili email.', 400);
  if (confirmDuplicateRisk !== undefined && typeof confirmDuplicateRisk !== 'boolean') {
    throw new DomainError('validation_error', 'confirmDuplicateRisk mora biti true ili false.', 400);
  }
  const c = COLS[channel];
  await withTransaction(db, async (tx) => {
    const { rows: found } = await tx.execute<{ void: boolean; status: string; error: string | null }>(sql`
      SELECT status = 'void' AS void, ${col(c.status)} AS status, ${col(c.error)} AS error FROM invoice WHERE id = ${id} FOR UPDATE`);
    const inv = found[0];
    if (!inv) throw new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
    if (inv.void) throw new DomainError('invoice_void', 'Stornirana faktura se ne šalje ponovo.', 409);
    if (inv.status !== 'failed') throw new DomainError('not_failed', 'Isporuka nije u stanju greške.', 409);
    // Only codes that say nothing reached SEF are free to retry; plain provider_error rows from before count as unknown.
    const risky = channel === 'sef' && (inv.error === 'outcome_unknown' || inv.error === 'provider_error');
    if (risky && confirmDuplicateRisk !== true) {
      throw new DomainError('confirm_required', 'Ishod prethodnog slanja nije poznat: SEF možda već ima ovu fakturu. Proverite u SEF-u pre ponovnog slanja i potvrdite rizik od duplikata.', 409);
    }
    await tx.execute(sql`UPDATE invoice SET ${col(c.status)} = 'pending', ${col(c.error)} = NULL, ${col(c.claimed)} = NULL WHERE id = ${id}`);
    await audit.record(tx, {
      actorType: 'operator',
      actorId: actor.id,
      action: 'invoice.delivery_retry',
      entityType: 'invoice',
      entityId: id,
      before: { channel, status: 'failed' },
      after: { channel, status: 'pending', ...(risky ? { confirmDuplicateRisk: true } : {}) },
      ip: actor.ip,
    });
  });
}
