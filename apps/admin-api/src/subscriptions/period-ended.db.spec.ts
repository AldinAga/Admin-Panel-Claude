import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { setupTestDb } from '../../test/db-harness';
import { periodEndedExpr } from './period-ended';

describe('periodEndedExpr (real Postgres)', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });

  const clock = sql`now()`;
  const ended = async (periodEnd: string | null, cancelAt: string | null) => {
    const pe = periodEnd === null ? sql`NULL::timestamptz` : sql`now() + ${periodEnd}::interval`;
    const ca = cancelAt === null ? sql`NULL::timestamptz` : sql`now() + ${cancelAt}::interval`;
    const { rows } = await db.execute<{ v: boolean | null }>(sql`SELECT ${periodEndedExpr(clock, pe, ca)} AS v`);
    return rows[0].v;
  };

  it('a running period with no cancellation, or a future one, is not ended', async () => {
    expect(await ended('1 hour', null)).toBe(false);
    expect(await ended('1 hour', '2 hours')).toBe(false);
  });

  it('a period in the past is ended; so is a cancel_at that has arrived (<=, the sweep boundary)', async () => {
    expect(await ended('-1 hour', null)).toBe(true);
    expect(await ended('1 hour', '-1 hour')).toBe(true);
    expect(await ended('1 hour', '0 seconds')).toBe(true); // now() is stable in a statement: cancel_at = now()
    expect(await ended('0 seconds', null)).toBe(false); // the period end is strict: equal is not ended
  });

  it('a NULL never makes the answer NULL: NULL cancel_at is "none scheduled", NULL period end fails closed (ended)', async () => {
    expect(await ended('1 hour', null)).toBe(false);
    expect(await ended(null, null)).toBe(true);
    expect(await ended(null, '2 hours')).toBe(true);
  });
});
