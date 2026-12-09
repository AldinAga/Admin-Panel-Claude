import { sql } from 'drizzle-orm';
import { DomainError } from '../common/errors';
import type { Tx } from '../db/database.module';

// Own gapless series, one counter row per Belgrade calendar year, format YYYY-KNNNNN. Same mechanism as the
// invoice numbers: the upsert locks the counter row until the caller's transaction ends, so issuers are
// serialised and a rollback (failed insert, refused credit) gives the number back.
export async function nextCreditNoteNumber(tx: Tx): Promise<{ number: string; year: number }> {
  const { rows } = await tx.execute<{ year: number; last: number }>(sql`
    INSERT INTO credit_note_number_counter AS c (year, last)
    SELECT extract(year FROM (now() AT TIME ZONE 'Europe/Belgrade'))::int, 1
    ON CONFLICT (year) DO UPDATE SET last = c.last + 1
    RETURNING c.year, c.last`);
  const { year, last } = rows[0];
  // credit_note.number allows five digits (^[0-9]{4}-K[0-9]{5}$); a sixth would be a CHECK failure, i.e. a 500.
  if (last > 99_999) throw new DomainError('credit_note_number_exhausted', `Brojevi knjižnih odobrenja za ${year}. su iskorišćeni (najviše 99999).`, 409);
  return { number: `${year}-K${String(last).padStart(5, '0')}`, year };
}
