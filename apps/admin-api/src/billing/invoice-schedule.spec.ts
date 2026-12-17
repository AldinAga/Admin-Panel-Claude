import { sql } from 'drizzle-orm';
import type { Pool } from 'pg';
import { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { issueDateSql, issueDueSql } from './invoice-schedule';

// Owner rule: a period is invoiced on the issue day (15th) of the month BEFORE the month the period starts,
// on the Belgrade wall clock. All instants below are written by hand (Belgrade is UTC+1 in winter, UTC+2 in summer).
describe('invoice issue schedule (real PG)', () => {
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

  const issueDate = async (periodStartUtc: string, day = 15, tz = 'UTC') => {
    return db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${tz}'`));
      const { rows } = await tx.execute<{ d: string }>(sql`SELECT (${issueDateSql(sql`${periodStartUtc}::timestamptz`, day)})::text AS d`);
      return rows[0].d;
    });
  };
  const due = async (periodStartUtc: string, nowUtc: string, day = 15, tz = 'UTC') =>
    db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${tz}'`));
      const { rows } = await tx.execute<{ d: boolean }>(
        sql`SELECT (${issueDueSql(sql`${periodStartUtc}::timestamptz`, day, sql`${nowUtc}::timestamptz`)}) AS d`,
      );
      return rows[0].d;
    });

  it.each([
    // 1 April 00:00 CEST (UTC+2) is still 31 March in UTC: the month before is March.
    ['2027-03-31T22:00:00Z', '2027-03-15'],
    // 1 March 00:00 CET is 28 February 23:00 UTC: a UTC reading would say February and give 15 January.
    ['2027-02-28T23:00:00Z', '2027-02-15'],
    // 1 November 00:00 CET, right after the October DST end.
    ['2027-10-31T23:00:00Z', '2027-10-15'],
    // 1 January 00:00 CET: year wrap, the 15th of December of the previous year.
    ['2026-12-31T23:00:00Z', '2026-12-15'],
    // 1 May 00:00 CEST, after the March DST start.
    ['2027-04-30T22:00:00Z', '2027-04-15'],
    // Not the 1st: 20 March 12:00 CET (11:00 UTC) belongs to March, issue 15 February.
    ['2027-03-20T11:00:00Z', '2027-02-15'],
  ])('period start %s is issued on %s', async (start, expected) => {
    expect(await issueDate(start)).toBe(expected);
    // The session time zone must not matter.
    expect(await issueDate(start, 15, 'America/New_York')).toBe(expected);
    expect(await issueDate(start, 15, 'Asia/Tokyo')).toBe(expected);
  });

  it('honours another issue day', async () => {
    expect(await issueDate('2027-03-31T22:00:00Z', 20)).toBe('2027-03-20');
    expect(await issueDate('2027-03-31T22:00:00Z', 1)).toBe('2027-03-01');
  });

  it.each([
    // Period starts 1 April 00:00 CEST; issue day 15 March, a CET date (UTC+1): 00:00 Belgrade = 23:00 UTC the day before.
    ['2027-03-31T22:00:00Z', '2027-03-14T22:59:59Z', false],
    ['2027-03-31T22:00:00Z', '2027-03-14T23:00:00Z', true],
    ['2027-03-31T22:00:00Z', '2027-03-20T10:00:00Z', true],
    // Period starts 1 May; issue day 15 April is CEST (UTC+2): the DST change on 28 March is behind it.
    ['2027-04-30T22:00:00Z', '2027-04-14T21:59:59Z', false],
    ['2027-04-30T22:00:00Z', '2027-04-14T22:00:00Z', true],
    // Period starts 1 November; issue day 15 October is still CEST.
    ['2027-10-31T23:00:00Z', '2027-10-14T21:59:59Z', false],
    ['2027-10-31T23:00:00Z', '2027-10-14T22:00:00Z', true],
    // Year wrap: starts 1 January 2027, due from 15 December 2026 00:00 CET.
    ['2026-12-31T23:00:00Z', '2026-12-14T22:59:59Z', false],
    ['2026-12-31T23:00:00Z', '2026-12-14T23:00:00Z', true],
  ])('start %s at %s: due = %s', async (start, now, expected) => {
    expect(await due(start, now)).toBe(expected);
    expect(await due(start, now, 15, 'America/New_York')).toBe(expected);
  });

  it('is due without an explicit instant, using now()', async () => {
    const { rows } = await db.execute<{ d: boolean }>(sql`SELECT (${issueDueSql(sql`now() + interval '1 hour'`, 15)}) AS d`);
    // A period starting within the hour is always past its issue day (15th of the previous month).
    expect(rows[0].d).toBe(true);
  });
});
