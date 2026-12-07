import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { Db, withTransaction } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { nextInvoiceNumber } from './invoice-number';

describe('nextInvoiceNumber (real PG)', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const belgradeYear = async () =>
    Number((await db.execute<{ y: number }>(sql`SELECT extract(year FROM (now() AT TIME ZONE 'Europe/Belgrade'))::int AS y`)).rows[0].y);

  it('starts a year at 00001 and counts up', async () => {
    const y = await belgradeYear();
    const first = await withTransaction(db, (tx) => nextInvoiceNumber(tx));
    const second = await withTransaction(db, (tx) => nextInvoiceNumber(tx));
    expect(first).toEqual({ number: `${y}-00001`, year: y });
    expect(second).toEqual({ number: `${y}-00002`, year: y });
  });

  it('reuses a number whose savepoint was rolled back (no gap)', async () => {
    const y = await belgradeYear();
    const numbers = await withTransaction(db, async (tx) => {
      const a = await nextInvoiceNumber(tx);
      await tx
        .transaction(async (sp) => {
          await nextInvoiceNumber(sp);
          throw new Error('forced');
        })
        .catch(() => undefined);
      const b = await nextInvoiceNumber(tx);
      return [a.number, b.number];
    });
    expect(numbers).toEqual([`${y}-00001`, `${y}-00002`]);
    const { rows } = await db.execute<{ last: number }>(sql`SELECT last FROM invoice_number_counter WHERE year = ${y}`);
    expect(rows).toEqual([{ last: 2 }]);
  });

  it('refuses a sixth digit instead of producing a reference the table would reject', async () => {
    const y = await belgradeYear();
    await db.execute(sql`INSERT INTO invoice_number_counter (year, last) VALUES (${y}, 99999)`);
    await expect(withTransaction(db, (tx) => nextInvoiceNumber(tx))).rejects.toMatchObject({ code: 'invoice_number_exhausted', status: 409 });
    // The failed attempt rolled back: the counter still stands at 99999.
    const { rows } = await db.execute<{ last: number }>(sql`SELECT last FROM invoice_number_counter WHERE year = ${y}`);
    expect(rows).toEqual([{ last: 99999 }]);
  });
});
