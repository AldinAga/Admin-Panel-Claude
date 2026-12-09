import { sql, type SQL } from 'drizzle-orm';

// Owner rule: a period is invoiced on the issue day (15) of the month BEFORE the month the period starts, so an
// invoice for a period starting on 1 April goes out on 15 March. Everything runs on the Belgrade wall clock,
// in SQL, so it does not depend on the session TimeZone and the DST changes (last Sunday of March and October)
// cannot move a date: the month is taken from the Belgrade local date of the period start, then stepped back
// with a date interval, never with a fixed number of hours.

/** The Belgrade calendar date (a `date`) on which the invoice for a period starting at `periodStart` is issued. */
export const issueDateSql = (periodStart: SQL, issueDay: number): SQL =>
  sql`((date_trunc('month', (${periodStart}) AT TIME ZONE 'Europe/Belgrade') - interval '1 month')::date + ${issueDay - 1}::int)`;

/** True once the Belgrade date of `at` (default now()) has reached that issue date. */
export const issueDueSql = (periodStart: SQL, issueDay: number, at: SQL = sql`now()`): SQL =>
  sql`((((${at}) AT TIME ZONE 'Europe/Belgrade')::date) >= ${issueDateSql(periodStart, issueDay)})`;
