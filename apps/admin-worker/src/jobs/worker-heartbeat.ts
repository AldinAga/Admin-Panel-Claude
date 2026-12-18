import { sql } from 'drizzle-orm';
import type { Tx } from '../../../admin-api/src/db/database.module';

export const WORKER_HEARTBEAT_ID = 'worker';
export const WORKER_HEARTBEAT_EVERY_MS = 60_000;

// Stamped with the database clock so the API, which reads the same clock, never sees skew.
export async function beatWorkerHeartbeat(tx: Tx): Promise<number> {
  await tx.execute(sql`
    INSERT INTO worker_heartbeat (id, beat_at) VALUES (${WORKER_HEARTBEAT_ID}, now())
    ON CONFLICT (id) DO UPDATE SET beat_at = EXCLUDED.beat_at`);
  return 1;
}
