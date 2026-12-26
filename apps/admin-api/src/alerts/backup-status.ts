import { readFile } from 'node:fs/promises';

// How old the last verified backup of the Central Admin may get. The job runs nightly, so 26 h is one night plus two hours of slack.
export const BACKUP_STALE_AFTER_HOURS = 26;
const HOUR = 3_600_000;
// A stamp this far ahead of our clock is a clock fault, not a fresh backup.
const FUTURE_SLACK_MS = 5 * 60_000;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

export interface BackupStatus {
  // BACKUP_STATUS_FILE is set. Without it the feature is off: nothing is shown and nothing is alerted.
  configured: boolean;
  lastSuccessAt: string | null;
  ageHours: number | null;
  // Configured and (older than the limit, missing, or unreadable).
  stale: boolean;
  staleAfterHours: number;
}

// A bad override falls back to the default instead of throwing, so a typo cannot stop the API from booting.
export function backupStaleAfterHours(env: NodeJS.ProcessEnv): number {
  const n = Number(env.BACKUP_STALE_AFTER_HOURS?.trim());
  return Number.isInteger(n) && n >= 1 && n <= 168 ? n : BACKUP_STALE_AFTER_HOURS;
}

// Reads {"lastSuccessAt":"<UTC ISO>"}, written by infra/*/backup.sh after a verified run. The file holds no secret.
export async function readBackupStatus(
  env: NodeJS.ProcessEnv,
  now = Date.now(),
  read: (path: string) => Promise<string> = (p) => readFile(p, 'utf8'),
): Promise<BackupStatus> {
  const staleAfterHours = backupStaleAfterHours(env);
  const path = env.BACKUP_STATUS_FILE?.trim();
  if (!path) return { configured: false, lastSuccessAt: null, ageHours: null, stale: false, staleAfterHours };
  let at = NaN;
  try {
    const v: unknown = (JSON.parse(await read(path)) as { lastSuccessAt?: unknown } | null)?.lastSuccessAt;
    if (typeof v === 'string' && ISO_UTC.test(v)) at = Date.parse(v);
  } catch {
    // missing, unreadable or not JSON: handled as "no status" below
  }
  if (!Number.isFinite(at) || at > now + FUTURE_SLACK_MS) return { configured: true, lastSuccessAt: null, ageHours: null, stale: true, staleAfterHours };
  const age = Math.max(0, now - at);
  return { configured: true, lastSuccessAt: new Date(at).toISOString(), ageHours: Math.round(age / (HOUR / 10)) / 10, stale: age > staleAfterHours * HOUR, staleAfterHours };
}
