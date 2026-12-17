import { sql } from 'drizzle-orm';
import type { Tx } from '../db/database.module';
import type { Currency } from './billing-state';
import { isValidReference97, normaliseReference as stripReference97 } from './reference97';

// The shared strip, plus: anything that is not all digits afterwards cannot be a payment reference.
// A bank export that stored the field as a number loses the zero of control digits 02-09 (10 or 16 digits,
// or 12 or 18 with the model 97 in front). The zero is put back only when the padded value is a correct
// model 97 reference, so no other digit string is ever turned into a match.
export const normaliseReference = (raw: string): string => {
  const n = stripReference97(raw);
  if (!/^\d+$/.test(n)) return '';
  const lost = (n.length === 12 || n.length === 18) && n.startsWith('97') ? n.slice(2) : n;
  const padded = `0${lost}`;
  return (lost.length === 10 || lost.length === 16) && isValidReference97(padded) ? padded : n;
};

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
               (i.total_minor - i.credited_minor - coalesce((SELECT sum(a.amount_minor) FROM payment_allocation a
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
