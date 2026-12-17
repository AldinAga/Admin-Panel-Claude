import { sql } from 'drizzle-orm';
import type { Tx } from '../../../admin-api/src/db/database.module';

// Crash reports are kept 90 days (Ruling 1). Age is judged by the database
// clock on the server-stamped created_at, never by the installation's occurredAt.
export const sweepCrashReportRetention = async (tx: Tx, _env: NodeJS.ProcessEnv): Promise<number> => {
  const { rowCount } = await tx.execute(sql`DELETE FROM crash_report WHERE created_at < now() - interval '90 days'`);
  return rowCount ?? 0;
};
