import { sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import type { Tx } from '../db/database.module';

// B6: one counter row per Belgrade calendar year. The upsert locks the row until the caller's
// transaction (or savepoint) ends, so issuers are serialised and a rollback gives the number back.
export async function nextInvoiceNumber(tx: Tx): Promise<{ number: string; year: number }> {
  const { rows } = await tx.execute<{ year: number; last: number }>(sql`
    INSERT INTO invoice_number_counter AS c (year, last)
    SELECT extract(year FROM (now() AT TIME ZONE 'Europe/Belgrade'))::int, 1
    ON CONFLICT (year) DO UPDATE SET last = c.last + 1
    RETURNING c.year, c.last`);
  const { year, last } = rows[0];
  // The reference is 11 digits (2 control + YYYYNNNNN); a sixth digit would break invoice.reference's CHECK.
  // A defined 409 instead of a 500; the rolled-back transaction gives the counter value back. Needs a new reference format to go on.
  if (last > 99_999) throw new DomainError('invoice_number_exhausted', `Brojevi faktura za ${year}. su iskorišćeni (najviše 99999).`, 409);
  return { number: `${year}-${String(last).padStart(5, '0')}`, year };
}
