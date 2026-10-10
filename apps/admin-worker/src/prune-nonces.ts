import { sql } from 'drizzle-orm';
import type { Db } from '../../admin-api/src/db/database.module';
import { NONCE_RETENTION_MS } from '../../admin-api/src/installation-api/request-signature';

// Deletes request nonces older than the retention (15 min). The API accepts a
// request only within +-5 min of its clock, so a captured request is
// replayable for at most 10 min; a nonce older than 15 min can no longer be
// replayed in-window and its row is dead weight; without this the
// table would grow with every installation request, forever. The cutoff is
// computed by the database clock, the same one that stamped seen_at.
export async function pruneNonces(db: Db, retentionMs = NONCE_RETENTION_MS): Promise<number> {
  const { rowCount } = await db.execute(
    sql`DELETE FROM request_nonce WHERE seen_at < now() - ${retentionMs} * interval '1 millisecond'`,
  );
  return rowCount ?? 0;
}
