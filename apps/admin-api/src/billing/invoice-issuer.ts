import { sql, type SQL } from 'drizzle-orm';
import { AuditService } from '../audit/audit.service';
import { DomainError } from '../common/errors';
import { isUniqueViolationOn } from '../common/validation';
import type { BillingConfig } from '../config';
import type { Tx } from '../db/database.module';
import type { Actor } from '../operators/operators.service';
import type { InvoiceMode } from './billing-state';
import { nextInvoiceNumber } from './invoice-number';
import { vatOf } from './invoice-math';
import { clientReferenceBase, reference97 } from './reference97';

const audit = new AuditService();

// B22: next starts where the paid period ends; renew starts at local midnight today, so a double click
// produces the same start and collides on invoice_one_live_per_period.
const periodStartOf = (mode: InvoiceMode): SQL =>
  mode === 'renew' ? sql`(date_trunc('day', now() AT TIME ZONE 'Europe/Belgrade') AT TIME ZONE 'Europe/Belgrade')` : sql`s.current_period_end`;

// F3: the month/year step is taken on the Belgrade wall clock, so the result does not depend on the session
// TimeZone (a timestamptz plus a month steps in the session zone: 1 March Belgrade + 1 month ended 28 March under UTC).
// B23: plain interval arithmetic; month-end starts drift (Jan 31 -> Feb 28 -> Mar 28).
export const addPeriodSql = (start: SQL, period: SQL): SQL =>
  sql`(((${start}) AT TIME ZONE 'Europe/Belgrade' + CASE WHEN ${period} = 'year' THEN interval '1 year' ELSE interval '1 month' END) AT TIME ZONE 'Europe/Belgrade')`;

const notFound =() => new DomainError('subscription_not_found', 'Pretplata nije pronađena.', 404);
const notBillable = () => new DomainError('not_billable', 'Za ovu pretplatu se ne izdaje faktura (besplatan plan ili otkazana pretplata).', 422);
const exists = () => new DomainError('invoice_exists', 'Faktura za taj period već postoji.', 409);

type Loaded = {
  status: string;
  running: boolean;
  client_id: string;
  price: string;
  product_name: string;
  plan_name: string;
  plan_id: string;
  currency: string;
  client_number: number;
  client_name: string;
  legal_name: string | null;
  pib: string | null;
  registration_number: string | null;
  address: string | null;
  contact_email: string | null;
}

// Shared by the manual route and the worker job. The caller owns the transaction. The number, the invoice, its
// line and the audit row commit together or not at all, and that holds even when the caller catches our error and
// keeps its transaction: the whole issue runs in its own savepoint, so a claimed number is given back with it
// (the invoice numbers must have no gaps, owner rule).
export function issueInvoice(
  tx: Tx,
  input: { subscriptionId: string; mode: InvoiceMode; force?: boolean },
  actor: Actor | null,
  config: BillingConfig,
): Promise<{ id: string }> {
  return tx.transaction((sp) => issueInSavepoint(sp, input, actor, config));
}

async function issueInSavepoint(
  tx: Tx,
  input: { subscriptionId: string; mode: InvoiceMode; force?: boolean },
  actor: Actor | null,
  config: BillingConfig,
): Promise<{ id: string }> {
  const seller = config.seller;
  if (!seller) throw new DomainError('seller_not_configured', 'Podaci o izdavaocu faktura nisu podešeni.', 422);

  // B25: the subscription row is the only lock held before the counter, and no invoice row is locked here.
  const { rows: found } = await tx.execute<Loaded>(sql`
    SELECT s.status, s.current_period_end > now() AS running, s.client_id, p.price_minor::text AS price, pr.name AS product_name, p.name AS plan_name, p.id AS plan_id, p.currency, c.client_number,
           c.name AS client_name, c.legal_name, c.pib, c.registration_number, c.address, c.contact_email
    FROM subscription s
    JOIN plan p ON p.id = s.plan_id
    JOIN product pr ON pr.id = s.product_id
    JOIN client c ON c.id = s.client_id
    WHERE s.id = ${input.subscriptionId}::uuid
    FOR NO KEY UPDATE OF s`);
  const sub = found[0];
  if (!sub) throw notFound();
  const net = Number(sub.price);
  if (!Number.isSafeInteger(net) || net <= 0 || sub.status === 'cancelled') throw notBillable();
  // Owner decision: invoices are in dinars only. The table still allows EUR, so an old EUR plan is refused here.
  if (sub.currency !== 'RSD') throw new DomainError('currency_not_supported', 'Fakture se izdaju samo u dinarima (RSD); plan je u drugoj valuti.', 422);
  // Everything that can fail on our side is checked before the number is claimed.
  if (!Number.isInteger(sub.client_number) || sub.client_number < 1 || sub.client_number > 999_999) {
    throw new DomainError('client_number_invalid', 'Klijent nema važeći broj klijenta (1 do 999999).', 422);
  }
  // B22: renew is for a lapsed subscription; while the paid period runs it would charge a full month for the rest of it.
  if (input.mode === 'renew' && sub.running) {
    throw new DomainError('not_billable', 'Plaćeni period još traje; za njega se izdaje faktura „next“, a „renew“ samo za istekle pretplate.', 422);
  }

  // A separate statement: it takes its snapshot after the subscription lock was granted, so it sees an
  // invoice a concurrent request committed while we waited. The unique index below is the backstop.
  // B22: a renew also collides with any live invoice that still covers today (period_end after the renew start),
  // otherwise the client could pay two invoices for the same time. A next only collides on its own period start.
  const covers = input.mode === 'renew' ? sql` OR i.period_end > ${periodStartOf('renew')}` : sql``;
  const dup = await tx.execute(sql`
    SELECT 1 FROM invoice i JOIN subscription s ON s.id = i.subscription_id
    WHERE s.id = ${input.subscriptionId}::uuid AND i.status <> 'void' AND (i.period_start = ${periodStartOf(input.mode)}${covers})`);
  if (dup.rows.length > 0) throw exists();
  // F4: an older unpaid invoice would keep its reminders going and could no longer move the period once this one is paid.
  if (input.mode === 'renew' && !input.force) {
    const open = await tx.execute(sql`SELECT 1 FROM invoice WHERE subscription_id = ${input.subscriptionId}::uuid AND status = 'issued' LIMIT 1`);
    if (open.rows.length > 0) {
      throw new DomainError('unpaid_invoice_exists', 'Za ovu pretplatu postoji neplaćena faktura. Stornirajte je ili potvrdite novu fakturu (force).', 409);
    }
  }

  const { number } = await nextInvoiceNumber(tx);
  const reference = reference97(clientReferenceBase(sub.client_number, number));
  const vat = vatOf(net, config.vatRateBp);
  const hasPib = !!sub.pib?.trim();
  // B16: a PIB marks a legal entity (there is no client type). Only a seller that uses SEF sends anything there.
  const sefStatus = config.sefMode === 'on' && hasPib ? 'pending' : 'not_applicable';
  // Frozen with the invoice, like the rest of the seller.
  const sellerSnapshot = { ...seller, paymentCode: config.paymentCode };
  const hasEmail = !!sub.contact_email?.trim();
  const buyer = {
    name: sub.legal_name?.trim() || sub.client_name,
    pib: sub.pib ?? null,
    registrationNumber: sub.registration_number ?? null,
    address: sub.address ?? null,
    email: sub.contact_email ?? null,
  };

  let created: { id: string; period_start: string; period_end: string; due_date: string };
  try {
    const { rows } = await tx.execute<typeof created>(sql`
      INSERT INTO invoice (number, reference, client_id, subscription_id, period_start, period_end, issue_date, due_date, currency,
                           vat_rate_bp, vat_note, net_minor, vat_minor, total_minor, buyer, seller, sef_status, email_status, created_by)
      SELECT ${number}::text, ${reference}::text, s.client_id, s.id, x.ps, x.pe, x.today, greatest(x.today, (x.ps AT TIME ZONE 'Europe/Belgrade')::date),
             p.currency, ${config.vatRateBp}::int, ${config.vatNote}::text, ${net}::bigint, ${vat}::bigint, ${net + vat}::bigint,
             ${JSON.stringify(buyer)}::jsonb, ${JSON.stringify(sellerSnapshot)}::jsonb,
             ${sefStatus}::text, ${hasEmail ? 'pending' : 'not_applicable'}::text, ${actor?.id ?? null}::uuid
      FROM subscription s
      JOIN plan p ON p.id = s.plan_id
      CROSS JOIN LATERAL (SELECT ${periodStartOf(input.mode)} AS ps, (now() AT TIME ZONE 'Europe/Belgrade')::date AS today) a
      CROSS JOIN LATERAL (SELECT a.ps, a.today,
                                 ${addPeriodSql(sql`a.ps`, sql`p.period`)} AS pe) x
      WHERE s.id = ${input.subscriptionId}::uuid
      RETURNING id, period_start::text, period_end::text, due_date::text`);
    created = rows[0];
  } catch (err) {
    if (isUniqueViolationOn(err, 'invoice_one_live_per_period')) throw exists();
    throw err;
  }

  await tx.execute(sql`
    INSERT INTO invoice_line (invoice_id, position, description, quantity, unit_price_minor, net_minor, plan_id)
    SELECT i.id, 1,
           ${sub.product_name}::text || ', plan ' || ${sub.plan_name}::text || ', ' ||
             to_char(i.period_start AT TIME ZONE 'Europe/Belgrade', 'DD.MM.YYYY') || '–' ||
             -- period_end is exclusive: print the last day the invoice covers.
             to_char((i.period_end AT TIME ZONE 'Europe/Belgrade')::date - 1, 'DD.MM.YYYY'),
           1, ${net}::bigint, ${net}::bigint, ${sub.plan_id}::uuid
    FROM invoice i WHERE i.id = ${created.id}::uuid`);

  await audit.record(tx, {
    actorType: actor ? 'operator' : 'system',
    actorId: actor?.id ?? null,
    action: 'invoice.issue',
    entityType: 'invoice',
    entityId: created.id,
    before: null,
    after: {
      number,
      reference,
      subscriptionId: input.subscriptionId,
      clientId: sub.client_id,
      mode: input.mode,
      periodStart: created.period_start,
      periodEnd: created.period_end,
      dueDate: created.due_date,
      netMinor: net,
      vatMinor: vat,
      totalMinor: net + vat,
    },
    ip: actor?.ip,
  });
  return { id: created.id };
}
