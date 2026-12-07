import { sql } from 'drizzle-orm';
import type { Tx } from '../../../admin-api/src/db/database.module';

// Ruling 7 and D15. Rolls raw heartbeats up per installation and UTC day, then
// prunes: raw rows after 90 days (only once their day exists in the rollup),
// daily rows after 730 days. Returns the rows it upserted plus deleted.
export async function rollupAndPruneHeartbeats(tx: Tx, _env: NodeJS.ProcessEnv): Promise<number> {
  // From one day before the newest rolled-up day, so a day that was still
  // filling at the last run is recomputed; an empty rollup starts at the raw
  // retention horizon, where there is nothing older to roll up anyway.
  const rolled = await tx.execute(sql`
    INSERT INTO heartbeat_daily (installation_id, day, beats, error_count, last_version, last_backup_at)
    SELECT installation_id,
           (received_at AT TIME ZONE 'UTC')::date AS day,
           count(*)::int,
           LEAST(coalesce(sum(error_count), 0), 2147483647)::int,
           (array_agg(version ORDER BY received_at DESC, id DESC))[1],
           max(last_backup_at)
    FROM heartbeat
    WHERE received_at >= (coalesce((SELECT max(day) FROM heartbeat_daily) - 1, (now() AT TIME ZONE 'UTC')::date - 90))::timestamp AT TIME ZONE 'UTC'
    GROUP BY installation_id, (received_at AT TIME ZONE 'UTC')::date
    ON CONFLICT (installation_id, day) DO UPDATE SET
      beats = EXCLUDED.beats,
      error_count = EXCLUDED.error_count,
      last_version = EXCLUDED.last_version,
      last_backup_at = EXCLUDED.last_backup_at`);
  // Nothing raw is deleted unless its day is safe in the rollup.
  const pruned = await tx.execute(sql`
    DELETE FROM heartbeat h
    WHERE h.received_at < now() - interval '90 days'
      AND EXISTS (SELECT 1 FROM heartbeat_daily d
                  WHERE d.installation_id = h.installation_id
                    AND d.day = (h.received_at AT TIME ZONE 'UTC')::date)`);
  const aged = await tx.execute(sql`DELETE FROM heartbeat_daily WHERE day < (now() AT TIME ZONE 'UTC')::date - 730`);
  return (rolled.rowCount ?? 0) + (pruned.rowCount ?? 0) + (aged.rowCount ?? 0);
}

export const sweepHeartbeatRetention = rollupAndPruneHeartbeats;
