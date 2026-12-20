import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Db } from '../src/db/database.module';

// Phase 4 lanes seed billing data here, with raw SQL only, and never through another lane's
// service, so each lane's tests stay green while the other lanes are still skeletons.

// A complete environment: seller data present, invoicing off, Noop providers.
export const BILLING_ENV: NodeJS.ProcessEnv = {
  BILLING_SELLER_NAME: 'Ugostiteljski POS doo',
  BILLING_SELLER_PIB: '100000001',
  BILLING_SELLER_MB: '20000001',
  BILLING_SELLER_ADDRESS: 'Bulevar test 1, 11000 Beograd',
  BILLING_SELLER_ACCOUNT: '160-0000000000001-00',
  // SEF is switched on here so invoices to buyers with a PIB start as pending; the product default is off.
  BILLING_SEF_MODE: 'on',
};

export interface Billable {
  clientId: string;
  productId: string;
  planId: string;
  subscriptionId: string;
}

export async function seedBillable(
  db: Db,
  opts: {
    price?: number;
    currency?: 'RSD' | 'EUR';
    period?: 'month' | 'year';
    status?: string;
    // End of the current period; its start is one plan period earlier.
    periodEnd?: Date;
    pib?: string | null;
    email?: string | null;
    graceDays?: number;
  } = {},
): Promise<Billable> {
  const tag = randomUUID().slice(0, 8);
  const period = opts.period ?? 'month';
  const periodEnd = opts.periodEnd ?? new Date(Date.now() + 30 * 86_400_000);
  const interval = period === 'year' ? sql`interval '1 year'` : sql`interval '1 month'`;
  const pib = opts.pib === undefined ? '101010101' : opts.pib;
  const email = opts.email === undefined ? `klijent-${tag}@example.rs` : opts.email;
  const client = await db.execute<{ id: string }>(
    sql`INSERT INTO client (name, legal_name, pib, registration_number, address, contact_email)
        VALUES (${`Klijent ${tag}`}, ${`Klijent ${tag} doo`}, ${pib}, '12345678', 'Ulica 5, Novi Sad', ${email}) RETURNING id`,
  );
  const product = await db.execute<{ id: string }>(
    sql`INSERT INTO product (key, name, grace_days) VALUES (${`prod_${tag}`}, 'Proizvod', ${opts.graceDays ?? 7}) RETURNING id`,
  );
  const plan = await db.execute<{ id: string }>(
    sql`INSERT INTO plan (product_id, name, price_minor, currency, period)
        VALUES (${product.rows[0].id}, 'Plan', ${opts.price ?? 1_000_000}, ${opts.currency ?? 'RSD'}, ${period}) RETURNING id`,
  );
  const sub = await db.execute<{ id: string }>(
    sql`INSERT INTO subscription (client_id, product_id, plan_id, status, current_period_start, current_period_end)
        VALUES (${client.rows[0].id}, ${product.rows[0].id}, ${plan.rows[0].id}, ${opts.status ?? 'active'},
                ${periodEnd.toISOString()}::timestamptz - ${interval}, ${periodEnd.toISOString()}::timestamptz) RETURNING id`,
  );
  return { clientId: client.rows[0].id, productId: product.rows[0].id, planId: plan.rows[0].id, subscriptionId: sub.rows[0].id };
}

// Numbers come from the fixture range 9999-NNNNN so they never collide with the real counter.
// The caller holds a transaction advisory lock (seedIssuedInvoice): max()+1 alone handed two concurrent seeds the same number.
async function nextFixtureSeq(db: Pick<Db, 'execute'>): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(
    sql`SELECT coalesce(max(substr(number, 6)::int), 0) + 1 AS n FROM invoice WHERE number LIKE '9999-%'`,
  );
  return Number(rows[0].n);
}

export async function seedIssuedInvoice(
  db: Db,
  opts: {
    subscriptionId: string;
    totalMinor: number;
    currency?: 'RSD' | 'EUR';
    reference?: string;
    sefStatus?: 'not_applicable' | 'pending' | 'sending' | 'sent' | 'failed';
    // YYYY-MM-DD; default is the Belgrade date of the period start.
    dueDate?: string;
    status?: 'issued' | 'paid' | 'void';
    // Part of totalMinor that is VAT at vatRateBp (a VAT payer's invoice); default is a non-payer: no VAT.
    vatMinor?: number;
    vatRateBp?: number;
  },
): Promise<{ invoiceId: string; number: string; reference: string }> {
  const status = opts.status ?? 'issued';
  const sef = opts.sefStatus ?? 'not_applicable';
  // Number pick and insert in one transaction under an advisory lock, so concurrent seeds are serialised.
  return db.transaction(async (tx) => {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('fixture-invoice-seq'))`);
  const seq = await nextFixtureSeq(tx);
  const number = `9999-${String(seq).padStart(5, '0')}`;
  const reference = opts.reference ?? String(99_000_000_000 + seq);
  const { rows } = await tx.execute<{ id: string }>(
    sql`INSERT INTO invoice (number, reference, client_id, subscription_id, period_start, period_end, issue_date, due_date,
                             currency, vat_rate_bp, vat_note, net_minor, vat_minor, total_minor, status, paid_at, voided_at, void_reason,
                             buyer, seller, sef_status, email_status)
        SELECT ${number}::text, ${reference}::text, s.client_id, s.id, s.current_period_end, s.current_period_end + interval '1 month',
               (now() AT TIME ZONE 'Europe/Belgrade')::date,
               coalesce(${opts.dueDate ?? null}::date, (s.current_period_end AT TIME ZONE 'Europe/Belgrade')::date),
               ${opts.currency ?? 'RSD'}::text, ${opts.vatRateBp ?? 0}::integer, 'fixture', ${opts.totalMinor - (opts.vatMinor ?? 0)}::bigint, ${opts.vatMinor ?? 0}::bigint, ${opts.totalMinor}::bigint, ${status}::text,
               CASE WHEN ${status}::text = 'paid' THEN now() END, CASE WHEN ${status}::text = 'void' THEN now() END,
               CASE WHEN ${status}::text = 'void' THEN 'fixture' END,
               '{"name":"Kupac"}'::jsonb, '{"name":"Prodavac"}'::jsonb, ${sef}::text, 'not_applicable'
        FROM subscription s WHERE s.id = ${opts.subscriptionId}
        RETURNING id`,
  );
  if (rows.length === 0) throw new Error(`seedIssuedInvoice: no subscription ${opts.subscriptionId}`);
  return { invoiceId: rows[0].id, number, reference };
  });
}

export async function seedBankImportLine(
  db: Db,
  operatorId: string,
  opts: {
    amountMinor: number;
    reference: string;
    currency?: 'RSD' | 'EUR';
    status?: 'unmatched' | 'suggested' | 'posted' | 'ignored' | 'duplicate';
    suggestedInvoiceId?: string;
    matchExact?: boolean;
  },
): Promise<{ importId: string; lineId: string }> {
  const imp = await db.execute<{ id: string }>(
    sql`INSERT INTO bank_import (created_by, filename, file_sha256, line_count, credit_count, skipped_debits, duplicates)
        VALUES (${operatorId}, 'izvod.csv', ${randomUUID()}, 1, 1, 0, 0) RETURNING id`,
  );
  const line = await db.execute<{ id: string }>(
    sql`INSERT INTO bank_statement_line (import_id, line_no, booked_on, amount_minor, currency, payer_name, reference, fingerprint,
                                         status, suggested_invoice_id, match_exact)
        VALUES (${imp.rows[0].id}, 1, (now() AT TIME ZONE 'Europe/Belgrade')::date, ${opts.amountMinor}, ${opts.currency ?? 'RSD'},
                'Uplatilac', ${opts.reference}, ${randomUUID()}, ${opts.status ?? 'unmatched'},
                ${opts.suggestedInvoiceId ?? null}, ${opts.matchExact ?? false}) RETURNING id`,
  );
  return { importId: imp.rows[0].id, lineId: line.rows[0].id };
}

// A posted manual payment allocated to one invoice. It does not touch the invoice status or the
// subscription: a test that needs a paid invoice seeds it with status 'paid'.
export async function seedPayment(
  db: Db,
  opts: { clientId: string; invoiceId: string; amountMinor: number },
): Promise<{ paymentId: string }> {
  const op = await db.execute<{ id: string }>(
    sql`INSERT INTO operator (email, display_name, password_hash)
        VALUES ('billing-fixture@example.rs', 'Billing fixture', 'x')
        ON CONFLICT (email) DO UPDATE SET display_name = excluded.display_name RETURNING id`,
  );
  const pay = await db.execute<{ id: string }>(
    sql`INSERT INTO payment (client_id, amount_minor, currency, received_on, source, created_by)
        SELECT ${opts.clientId}::uuid, ${opts.amountMinor}::bigint, i.currency, (now() AT TIME ZONE 'Europe/Belgrade')::date, 'manual', ${op.rows[0].id}::uuid
        FROM invoice i WHERE i.id = ${opts.invoiceId} RETURNING id`,
  );
  if (pay.rows.length === 0) throw new Error(`seedPayment: no invoice ${opts.invoiceId}`);
  await db.execute(
    sql`INSERT INTO payment_allocation (payment_id, invoice_id, amount_minor) VALUES (${pay.rows[0].id}, ${opts.invoiceId}, ${opts.amountMinor})`,
  );
  return { paymentId: pay.rows[0].id };
}
