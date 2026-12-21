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

// clock_timestamp() is the wall clock at evaluation. For a check that runs after a
// possibly long wait inside the transaction (activate() queues behind the exclusive
// key-rotation lock), where now() would still show the moment the transaction began.
export const periodEndedLive = periodEndedExpr(sql`clock_timestamp()`, ...cols);
