import { sql, type SQL } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import type { Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { Currency } from './billing-state';
import { extendForPaidInvoice } from './subscription-extension';

interface PostPaymentCommon {
  clientId: string;
  allocations: Array<{ invoiceId: string; amountMinor: number }>;
  note: string;
}

export type PostPaymentInput = PostPaymentCommon &
  (
    // `eur` is set for cash paid in EUR: amountMinor is then the RSD amount derived from it (currency is RSD).
    | { source: 'manual'; amountMinor: number; currency: Currency; receivedOn: string; reference: string; forced?: boolean; eur?: { eurMinor: number; nbsRate: string } }
    // Amount, currency, date and reference come from the bank line, never from the caller.
    | { source: 'bank_import'; bankLineId: string }
  );

export interface PostedPayment {
  id: string;
  // B28: a paid invoice whose subscription period is already over (and not cancelled).
  periodElapsed: boolean;
}

const audit = new AuditService();

export const lineNotOpen = () => new DomainError('line_not_open', 'Stavka izvoda nije otvorena za knjiženje.', 409);
const overAllocation = () => new DomainError('over_allocation', 'Raspodela prelazi iznos uplate ili otvoreni iznos fakture.', 409);

// Amounts come back from bigint columns as strings; refuse anything a JS number cannot hold exactly.
export function safeInt(v: unknown): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new Error('amount outside the safe integer range');
  return n;
}

const idList = (ids: string[]): SQL => sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);

type InvoiceState = {
  id: string;
  client_id: string;
  status: string;
  currency: string;
  total_minor: string;
  paid_minor: string;
};

// Invoice facts read in a statement of their own, AFTER the lock statement returned. Under READ COMMITTED a
// statement that waited on a row lock keeps its old snapshot of the other tables, so a paid sum read in the
// locking statement could miss the allocation the lock holder just committed.
async function readInvoiceState(tx: Tx, ids: string[]): Promise<Map<string, InvoiceState>> {
  const { rows } = await tx.execute<InvoiceState>(sql`
    SELECT i.id, i.client_id, i.status, i.currency, (i.total_minor - i.credited_minor)::text AS total_minor, -- payable total: credit notes already deducted (0017)
           coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a JOIN payment p ON p.id = a.payment_id
                     WHERE a.invoice_id = i.id AND p.status = 'posted'), 0)::text AS paid_minor
    FROM invoice i WHERE i.id IN (${idList(ids)})`);
  return new Map(rows.map((r) => [r.id, r]));
}

// B25: invoice rows first, ordered by id, then (inside the extension) the subscription, then the feed lock.
async function lockInvoices(tx: Tx, ids: string[]): Promise<void> {
  const { rows } = await tx.execute(sql`SELECT id FROM invoice WHERE id IN (${idList(ids)}) ORDER BY id FOR UPDATE`);
  if (rows.length !== ids.length) throw new DomainError('invoice_not_found', 'Faktura nije pronađena.', 404);
}

// F7: a paid invoice that leaves the subscription period alone (cancelled subscription, or the period already
// reaches the invoice's end) is written down, so "paid but nothing extended" can be explained afterwards.
export async function auditPeriodKept(tx: Tx, invoiceId: string, actor: Actor): Promise<void> {
  const { rows } = await tx.execute<{ id: string; status: string; current_period_end: Date; invoice_period_end: Date }>(sql`
    SELECT s.id, s.status, s.current_period_end, i.period_end AS invoice_period_end
    FROM invoice i JOIN subscription s ON s.id = i.subscription_id WHERE i.id = ${invoiceId}::uuid`);
  if (rows.length === 0) return;
  await audit.record(tx, {
    actorType: 'operator',
    actorId: actor.id,
    action: 'subscription.extend_skipped',
    entityType: 'subscription',
    entityId: rows[0].id,
    before: null,
    after: { invoiceId, status: rows[0].status, currentPeriodEnd: rows[0].current_period_end, invoicePeriodEnd: rows[0].invoice_period_end },
    ip: actor.ip,
  });
}

// An allocation that completes the invoice flips it to paid and extends the subscription (B10), same transaction.
async function payIfCovered(tx: Tx, inv: InvoiceState, addedMinor: number, actor: Actor): Promise<boolean> {
  if (safeInt(inv.paid_minor) + addedMinor < safeInt(inv.total_minor)) return false;
  const flipped = await tx.execute(sql`UPDATE invoice SET status = 'paid', paid_at = now() WHERE id = ${inv.id} AND status = 'issued' RETURNING id`);
  if (flipped.rows.length === 0) return false;
  if (!(await extendForPaidInvoice(tx, inv.id, actor))) await auditPeriodKept(tx, inv.id, actor);
  return true;
}

export interface AllocatedCredit {
  periodElapsed: boolean;
}

// F9: an overpayment stays an unallocated credit on its payment. Only the operator moves it, one invoice at a time.
// Lock order: the payment row first (reversePayment does the same, so the two cannot deadlock), then the invoice,
// then its subscription, then (inside the extension) the feed lock.
export async function allocateCredit(
  tx: Tx,
  paymentId: string,
  input: { invoiceId: string; amountMinor: number },
  actor: Actor,
): Promise<AllocatedCredit> {
  const invoiceId = input.invoiceId.toLowerCase();
  const pay = await tx.execute<{ client_id: string; currency: string; amount_minor: string; status: string }>(sql`
    SELECT client_id, currency, amount_minor::text AS amount_minor, status FROM payment WHERE id = ${paymentId}::uuid FOR UPDATE`);
  if (pay.rows.length === 0) throw new DomainError('payment_not_found', 'Uplata nije pronađena.', 404);
  const p = pay.rows[0];
  if (p.status !== 'posted') throw new DomainError('payment_reversed', 'Uplata je poništena.', 409);

  await lockInvoices(tx, [invoiceId]);
  await tx.execute(sql`SELECT id FROM subscription WHERE id IN (SELECT subscription_id FROM invoice WHERE id = ${invoiceId}::uuid) ORDER BY id FOR NO KEY UPDATE`);
  const inv = (await readInvoiceState(tx, [invoiceId])).get(invoiceId)!;
  if (inv.status === 'void') throw new DomainError('invoice_not_open', 'Faktura je stornirana.', 422);
  if (inv.client_id !== p.client_id) throw new DomainError('client_mismatch', 'Faktura pripada drugom klijentu.', 422);
  if (inv.currency !== p.currency) throw new DomainError('currency_mismatch', 'Valuta uplate se ne poklapa sa valutom fakture.', 422);

  const used = (await tx.execute<{ s: string }>(sql`SELECT coalesce(sum(amount_minor), 0)::text AS s FROM payment_allocation WHERE payment_id = ${paymentId}::uuid`)).rows[0].s;
  const credit = safeInt(p.amount_minor) - safeInt(used);
  const open = inv.status === 'paid' ? 0 : Math.max(0, safeInt(inv.total_minor) - safeInt(inv.paid_minor));
  if (input.amountMinor > credit || input.amountMinor > open) throw overAllocation();

  await tx.execute(sql`
    INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${paymentId}::uuid, ${invoiceId}::uuid, ${input.amountMinor})
    ON CONFLICT (payment_id, invoice_id) DO UPDATE SET amount_minor = payment_allocation.amount_minor + excluded.amount_minor`);
  const paid = await payIfCovered(tx, inv, input.amountMinor, actor);
  let periodElapsed = false;
  if (paid) {
    const { rows } = await tx.execute<{ elapsed: boolean }>(sql`
      SELECT coalesce(bool_or(s.status <> 'cancelled' AND s.current_period_end <= now()), false) AS elapsed
      FROM invoice i JOIN subscription s ON s.id = i.subscription_id WHERE i.id = ${invoiceId}::uuid`);
    periodElapsed = rows[0].elapsed;
  }
  await audit.record(tx, {
    actorType: 'operator',
    actorId: actor.id,
    action: 'payment.allocate',
    entityType: 'payment',
    entityId: paymentId,
    before: { creditMinor: credit },
    after: { invoiceId, amountMinor: input.amountMinor, creditMinor: credit - input.amountMinor, invoicePaid: paid },
    ip: actor.ip,
  });
  return { periodElapsed };
}

export async function postPayment(tx: Tx, input: PostPaymentInput, actor: Actor): Promise<PostedPayment> {
  let amountMinor: number;
  let currency: Currency;
  let receivedOn: string;
  let reference: string;
  let bankLineId: string | null = null;

  if (input.source === 'bank_import') {
    // Claim the line first, before any invoice lock: two posts of one line cannot both pass this UPDATE.
    const { rows } = await tx.execute<{ amount_minor: string; currency: Currency; booked_on: string; reference: string }>(sql`
      UPDATE bank_statement_line SET status = 'posted'
      WHERE id = ${input.bankLineId} AND status IN ('unmatched', 'suggested')
      RETURNING amount_minor::text AS amount_minor, currency, booked_on::text AS booked_on, reference`);
    if (rows.length === 0) throw lineNotOpen();
    amountMinor = safeInt(rows[0].amount_minor);
    currency = rows[0].currency;
    receivedOn = rows[0].booked_on;
    reference = rows[0].reference;
    bankLineId = input.bankLineId;
    // Same rule as a manual payment: Belgrade today from the database clock. Throwing rolls the claim back.
    const today = (await tx.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
    if (receivedOn > today) throw new DomainError('validation_error', 'Datum stavke izvoda je u budućnosti.', 422);
  } else {
    ({ amountMinor, currency, receivedOn, reference } = input);
  }

  const client = await tx.execute(sql`SELECT id FROM client WHERE id = ${input.clientId}`);
  if (client.rows.length === 0) throw new DomainError('client_not_found', 'Klijent nije pronađen.', 404);

  // Lower-cased so the ids match what Postgres returns (uuid output is always lower case).
  const allocations = input.allocations.map((a) => ({ ...a, invoiceId: a.invoiceId.toLowerCase() })).sort((a, b) => (a.invoiceId < b.invoiceId ? -1 : 1));
  const ids = allocations.map((a) => a.invoiceId);
  if (new Set(ids).size !== ids.length) throw new DomainError('validation_error', 'Faktura se u raspodeli može pojaviti samo jednom.', 422);
  const allocated = allocations.reduce((s, a) => s + a.amountMinor, 0);
  if (allocated > amountMinor) throw overAllocation();

  const state = new Map<string, InvoiceState>();
  if (ids.length > 0) {
    await lockInvoices(tx, ids);
    // F1: every affected subscription, ascending id, before any extension takes the feed lock. The extension
    // then finds its row already locked, so invoice -> subscription(s, id asc) -> FEED_LOCK holds across invoices.
    await tx.execute(sql`
      SELECT id FROM subscription
      WHERE id IN (SELECT subscription_id FROM invoice WHERE id IN (${idList(ids)}))
      ORDER BY id FOR NO KEY UPDATE`);
    for (const [id, s] of await readInvoiceState(tx, ids)) state.set(id, s);
    for (const a of allocations) {
      const inv = state.get(a.invoiceId)!;
      if (inv.status === 'void') throw new DomainError('invoice_not_open', 'Faktura je stornirana.', 422);
      if (inv.client_id !== input.clientId.toLowerCase()) throw new DomainError('client_mismatch', 'Faktura pripada drugom klijentu.', 422);
      if (inv.currency !== currency) throw new DomainError('currency_mismatch', 'Valuta uplate se ne poklapa sa valutom fakture.', 422);
      // A paid invoice has open amount 0 whatever its allocations add up to (a reversal reopens it explicitly).
      const open = inv.status === 'paid' ? 0 : Math.max(0, safeInt(inv.total_minor) - safeInt(inv.paid_minor));
      if (a.amountMinor > open) throw overAllocation();
    }
  }

  const eur = input.source === 'manual' ? input.eur : undefined;
  const created = await tx.execute<{ id: string }>(sql`
    INSERT INTO payment (client_id, amount_minor, currency, received_on, source, bank_line_id, reference, note, created_by, eur_minor, nbs_rate)
    VALUES (${input.clientId}, ${amountMinor}, ${currency}, ${receivedOn}::date, ${input.source}, ${bankLineId}, ${reference}, ${input.note}, ${actor.id},
            ${eur?.eurMinor ?? null}::bigint, ${eur?.nbsRate ?? null}::numeric)
    RETURNING id`);
  const paymentId = created.rows[0].id;
  for (const a of allocations) {
    await tx.execute(sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${paymentId}, ${a.invoiceId}, ${a.amountMinor})`);
  }

  const newlyPaid: string[] = [];
  for (const a of allocations) {
    if (await payIfCovered(tx, state.get(a.invoiceId)!, a.amountMinor, actor)) newlyPaid.push(a.invoiceId);
  }

  let periodElapsed = false;
  if (newlyPaid.length > 0) {
    const { rows } = await tx.execute<{ elapsed: boolean }>(sql`
      SELECT coalesce(bool_or(s.status <> 'cancelled' AND s.current_period_end <= now()), false) AS elapsed
      FROM invoice i JOIN subscription s ON s.id = i.subscription_id WHERE i.id IN (${idList(newlyPaid)})`);
    periodElapsed = rows[0].elapsed;
  }

  await audit.record(tx, {
    actorType: 'operator',
    actorId: actor.id,
    action: 'payment.post',
    entityType: 'payment',
    entityId: paymentId,
    before: null,
    after: { clientId: input.clientId, amountMinor, currency, receivedOn, source: input.source, bankLineId, allocations, invoicesPaid: newlyPaid, ...(input.source === 'manual' && input.forced ? { forced: true } : {}), ...(eur ?? {}) },
    ip: actor.ip,
  });
  return { id: paymentId, periodElapsed };
}

// B12: the subscription period is NOT rolled back; the audit entry says so.
export async function reversePayment(tx: Tx, id: string, reason: string, actor: Actor): Promise<void> {
  // eur_minor and nbs_rate are not touched: the rate record outlives the reversal (it is the RSD amount that is reversed).
  const flipped = await tx.execute<{ bank_line_id: string | null; amount_minor: string; eur_minor: string | null; nbs_rate: string | null }>(sql`
    UPDATE payment SET status = 'reversed', reversed_at = now(), reverse_reason = ${reason}
    WHERE id = ${id} AND status = 'posted' RETURNING bank_line_id, amount_minor::text AS amount_minor, eur_minor::text AS eur_minor, nbs_rate::text AS nbs_rate`);
  if (flipped.rows.length === 0) {
    const exists = await tx.execute(sql`SELECT 1 FROM payment WHERE id = ${id}`);
    if (exists.rows.length === 0) throw new DomainError('payment_not_found', 'Uplata nije pronađena.', 404);
    throw new DomainError('payment_reversed', 'Uplata je već poništena.', 409);
  }

  const alloc = await tx.execute<{ invoice_id: string }>(sql`SELECT invoice_id FROM payment_allocation WHERE payment_id = ${id} ORDER BY invoice_id`);
  const ids = alloc.rows.map((r) => r.invoice_id);
  const reopened: string[] = [];
  if (ids.length > 0) {
    await lockInvoices(tx, ids);
    // This transaction already flipped the payment, so the sum below no longer counts it.
    for (const inv of (await readInvoiceState(tx, ids)).values()) {
      if (inv.status !== 'paid' || safeInt(inv.paid_minor) >= safeInt(inv.total_minor)) continue;
      const r = await tx.execute(sql`UPDATE invoice SET status = 'issued', paid_at = NULL WHERE id = ${inv.id} AND status = 'paid' RETURNING id`);
      if (r.rows.length > 0) reopened.push(inv.id);
    }
  }
  const bankLineId = flipped.rows[0].bank_line_id;
  if (bankLineId) {
    await tx.execute(sql`UPDATE bank_statement_line SET status = 'unmatched' WHERE id = ${bankLineId} AND status = 'posted'`);
  }

  await audit.record(tx, {
    actorType: 'operator',
    actorId: actor.id,
    action: 'payment.reverse',
    entityType: 'payment',
    entityId: id,
    before: { status: 'posted' },
    after: {
      status: 'reversed',
      reason,
      invoicesReopened: reopened,
      bankLineId,
      note: 'period not rolled back',
      amountMinor: safeInt(flipped.rows[0].amount_minor),
      ...(flipped.rows[0].eur_minor !== null ? { eurMinor: safeInt(flipped.rows[0].eur_minor), nbsRate: flipped.rows[0].nbs_rate } : {}),
    },
    ip: actor.ip,
  });
}
