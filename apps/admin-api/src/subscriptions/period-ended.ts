import { sql } from 'drizzle-orm';
import * as schema from '../db/schema';

// The expiry sweep's own predicate (admin-worker subscription-expiry.ts: a trial
// or active row moves to past_due when `current_period_end < now()`), on the
// database clock and strict. Until the sweep has run, such a row still says
// `active`, so anything that admits only trial|active by status must also ask this.
export const periodEnded = sql<boolean>`${schema.subscription.currentPeriodEnd} < now()`;
