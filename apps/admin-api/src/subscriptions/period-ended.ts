import { sql, type AnyColumn, type SQL } from 'drizzle-orm';
import * as schema from '../db/schema';

// The expiry sweep's own predicates (admin-worker subscription-expiry.ts: a trial
// or active row moves to past_due when `current_period_end < now()`, and to
// cancelled when `cancel_at <= now()`), on the database clock and with the same
// strictness. Until the sweep has run, such a row still says `active`, so anything
// that admits only trial|active by status must also ask this.
//
// Both operands are wrapped so a NULL can never turn the answer into NULL (which
// WHERE/IF would read as "not ended"): a NULL cancel_at means "no cancellation
// scheduled" (false), a NULL current_period_end means "no known period" and counts
// as ENDED (fail closed). The column is NOT NULL today; this keeps it safe if that changes.
export const periodEndedExpr = (clock: SQL, periodEnd: AnyColumn | SQL, cancelAt: AnyColumn | SQL) =>
  sql<boolean>`(coalesce(${periodEnd} < ${clock}, true) OR coalesce(${cancelAt} <= ${clock}, false))`;

const cols = [schema.subscription.currentPeriodEnd, schema.subscription.cancelAt] as const;

// now() is the transaction START: right for a check made at the top of a short transaction.
export const periodEnded = periodEndedExpr(sql`now()`, ...cols);

// Activation's own predicate, for a clock read at evaluation (now() would still show the moment the
// transaction began, and activate() can wait on locks). Stricter than the sweep by one millisecond: the
// period must end MORE than 1 ms after the clock. The licence issuer works on millisecond Dates and
// treats `period_end <= issued_at` as already expired, so a period ending within the same millisecond
// (or a microsecond-level tie that Date truncation turns into one) would yield valid_until == issued_at.
// With this margin issued_at (the clock, truncated down) is strictly before valid_until, whichever way
// the driver rounds the period end to a Date. cancel_at keeps the sweep's `<=`. NULL period end counts as ended.
export const activationLapsedExpr = (clock: SQL, periodEnd: AnyColumn | SQL, cancelAt: AnyColumn | SQL) =>
  sql<boolean>`(coalesce(${periodEnd} < ${clock} + interval '1 millisecond', true) OR coalesce(${cancelAt} <= ${clock}, false))`;
