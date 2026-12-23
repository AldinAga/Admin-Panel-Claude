import { Logger } from '@nestjs/common';
import type { Db } from '../db/database.module';
import { WORKER_STALE_AFTER_S } from '../health.controller';
import { readWorkerAge } from './alerts';

const logger = new Logger('ExternalHeartbeat');

export const HEARTBEAT_PING_DEFAULT_SECONDS = 300;
export const HEARTBEAT_PING_MIN_SECONDS = 60;
export const HEARTBEAT_PING_MAX_SECONDS = 3600;
export const HEARTBEAT_PING_TIMEOUT_MS = 10_000;

// Dead-man's switch: the external service alarms when pings STOP, so this must run only while the worker is
// healthy. A bad value is clamped, never thrown, so a typo cannot stop the worker from booting.
export function heartbeatPingIntervalMs(env: NodeJS.ProcessEnv): number {
  const n = Number(env.HEARTBEAT_PING_INTERVAL_SECONDS?.trim());
  const seconds = Number.isFinite(n) && n > 0 ? Math.floor(n) : HEARTBEAT_PING_DEFAULT_SECONDS;
  return Math.min(HEARTBEAT_PING_MAX_SECONDS, Math.max(HEARTBEAT_PING_MIN_SECONDS, seconds)) * 1000;
}

export type PingSender = (url: string) => Promise<void>;

export const httpPing: PingSender = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(HEARTBEAT_PING_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
};

// The URL is a secret (anyone holding it can send fake "alive" pings): only the error class and status are logged.
function maskedReason(err: unknown, url: string): string {
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof e?.name === 'string' ? e.name : 'Error';
  const code = typeof e?.code === 'string' ? ` ${e.code}` : '';
  const msg = typeof e?.message === 'string' && /^HTTP \d{3}$/.test(e.message) ? ` ${e.message}` : '';
  return `${name}${code}${msg}`.split(url).join('[hidden]');
}

// Worker side, after the job transaction. Pings only when the database answers AND the worker's own beat
// (worker_heartbeat, stamped by the previous ticks) is younger than the stale limit /health/worker uses.
export async function runExternalHeartbeatPing(
  db: Db,
  env: NodeJS.ProcessEnv,
  send: PingSender = httpPing,
  readAge: (db: Db) => Promise<number | null> = readWorkerAge,
): Promise<void> {
  const url = env.HEARTBEAT_PING_URL?.trim();
  if (!url) return;
  try {
    const age = await readAge(db);
    if (age === null || age > WORKER_STALE_AFTER_S) {
      logger.warn('Heartbeat ping skipped: the worker beat is stale or missing');
      return;
    }
    await send(url);
  } catch (err) {
    logger.error(`Heartbeat ping not sent: ${maskedReason(err, url)}`);
  }
}
