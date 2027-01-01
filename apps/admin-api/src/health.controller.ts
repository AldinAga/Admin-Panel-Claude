import { Controller, Get, Inject, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { effectiveAlertProvider } from './alerts/alert-provider';
import { KeysThrottlerGuard } from './common/rate-limit';
import { PG_POOL } from './db/database.module';
import { WORKER_STALE_AFTER_S } from './worker-health';

export const HEALTH_DB_TIMEOUT_MS = 2000;
export { WORKER_BEAT_INTERVAL_S, WORKER_STALE_AFTER_S } from './worker-health';

// A query that does not answer in time counts as down. The query itself is left to finish or fail on its
// own (its rejection is swallowed); the pool's connection timeout bounds how long it can linger.
async function ask<T>(pool: Pool, text: string): Promise<T[] | null> {
  let timer: NodeJS.Timeout | undefined;
  const query = pool.query(text).then((r) => r.rows as T[]);
  query.catch(() => undefined);
  try {
    return await Promise.race([
      query,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), HEALTH_DB_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Pure so the stale rule is testable without a clock: ageSeconds is null when the worker never beat.
export function workerStatus(ageSeconds: number | null): { status: 'ok' | 'stale'; ageSeconds: number | null } {
  return { status: ageSeconds !== null && ageSeconds <= WORKER_STALE_AFTER_S ? 'ok' : 'stale', ageSeconds };
}

// Pure like workerStatus: nothing waiting is ok, an alert still being retried is delayed, one that failed MAX_ATTEMPTS
// times (alerts.ts) or whose problem is gone while it never got through (`abandoned`, no longer sent) is failing and answers 503.
export function alertsStatus(undelivered: number, gaveUp: number, abandoned = 0): { status: 'ok' | 'delayed' | 'failing'; undelivered: number; gaveUp: number } {
  return { status: gaveUp > 0 || abandoned > 0 ? 'failing' : undelivered > 0 ? 'delayed' : 'ok', undelivered, gaveUp };
}

// Public and unauthenticated (the compose healthcheck and an uptime probe call it), so a body carries a status
// and at most an age: never an error text, host or connection string.
@Controller('health')
export class HealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get()
  async health(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ok' | 'unavailable' }> {
    if ((await ask(this.pool, 'SELECT 1')) === null) {
      res.status(503);
      return { status: 'unavailable' };
    }
    return { status: 'ok' };
  }

  // 200 while the worker's last beat is within three intervals, 503 once it is older or missing.
  // The age comes from the database clock, the same one that stamped the beat.
  @Get('worker')
  async worker(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ok' | 'stale' | 'unavailable'; ageSeconds?: number | null }> {
    const rows = await ask<{ age: number | null }>(
      this.pool,
      `SELECT floor(extract(epoch FROM now() - max(beat_at)))::int AS age FROM worker_heartbeat`,
    );
    if (rows === null) {
      res.status(503);
      return { status: 'unavailable' };
    }
    const result = workerStatus(rows[0]?.age ?? null);
    if (result.status !== 'ok') res.status(503);
    return result;
  }

}

// The one health route an outside probe can reach: the tunnel sends only /v1/ to the API (infra/production/docker-compose.yml),
// so /health and /health/worker stay internal. Returns 503 for a disabled channel, a failure past the quick retries, or
// an abandoned alert. Exposes counts only and shares the per-address rate limit with GET /v1/keys.
@Controller('v1/health')
@UseGuards(KeysThrottlerGuard)
export class AlertsHealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get('alerts')
  async alerts(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ok' | 'delayed' | 'failing' | 'disabled' | 'unavailable'; undelivered?: number; gaveUp?: number }> {
    const rows = await ask<{ undelivered: number; gave_up: number; abandoned: number }>(
      this.pool,
      `SELECT count(*) FILTER (WHERE attempts > 0)::int AS undelivered, count(*) FILTER (WHERE gave_up)::int AS gave_up,
              count(*) FILTER (WHERE attempts > 0 AND starts_with(key, 'undelivered:'))::int AS abandoned FROM alert_state`,
    );
    if (rows === null) {
      res.status(503);
      return { status: 'unavailable' };
    }
    const result = alertsStatus(rows[0]?.undelivered ?? 0, rows[0]?.gave_up ?? 0, rows[0]?.abandoned ?? 0);
    const status = result.status !== 'failing' && effectiveAlertProvider(process.env) === 'noop' ? 'disabled' : result.status;
    if (status === 'failing' || status === 'disabled') res.status(503);
    return { ...result, status };
  }
}
