import { sql } from 'drizzle-orm';
import type { Tx } from '../db/database.module';
import type { Currency } from './billing-state';

// Private copy until reference97.ts (lane invoices) is merged; the controller swaps it for the import then.
// A bank writes the payment reference with spaces, dashes and the model prefix: "97 12-2026-00042".
// The invoice stores the 11 digits CC + YYYYNNNNN, so the prefix 97 is dropped only when 13 digits remain.
export function normaliseReference(raw: string): string {
  const stripped = raw.replace(/[\s-]/g, '');
  if (!/^\d+$/.test(stripped)) return '';
  return stripped.length === 13 && stripped.startsWith('97') ? stripped.slice(2) : stripped;
}

export interface MatchInput {
  reference: string;
  currency: Currency;
  amountMinor: number;
}

export interface Match {
  invoiceId: string;
  matchExact: boolean;
}

// B14: a suggestion, never a post. One query maps the references of the whole file to issued invoices
// with their open amount; nothing is guessed from names.
export async function suggest(tx: Tx, rows: MatchInput[]): Promise<Array<Match | null>> {
  const refs = [...new Set(rows.map((r) => normaliseReference(r.reference)).filter((r) => r !== ''))];
  if (refs.length === 0) return rows.map(() => null);
  const { rows: found } = await tx.execute<{ id: string; reference: string; currency: Currency; open_minor: string }>(
    sql`SELECT i.id, i.reference, i.currency,
               (i.total_minor - coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a
                                           JOIN payment p ON p.id = a.payment_id
                                           WHERE a.invoice_id = i.id AND p.status = 'posted'), 0))::text AS open_minor
        FROM invoice i
        WHERE i.status = 'issued' AND i.reference IN (${sql.join(refs.map((r) => sql`${r}`), sql`, `)})`,
  );
  const byRef = new Map(found.map((f) => [f.reference, f]));
  return rows.map((r) => {
    const inv = byRef.get(normaliseReference(r.reference));
    if (!inv || inv.currency !== r.currency) return null;
    return { invoiceId: inv.id, matchExact: Number(inv.open_minor) === r.amountMinor };
  });
}
