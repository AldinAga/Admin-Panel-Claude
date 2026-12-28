import { Controller, Get, Inject, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';
import { KeysThrottlerGuard } from './common/rate-limit';
import { PG_POOL } from './db/database.module';

export const HEALTH_DB_TIMEOUT_MS = 2000;
// The worker beats once a minute (jobs/worker-heartbeat.ts); three missed beats is stale.
export const WORKER_BEAT_INTERVAL_S = 60;
export const WORKER_STALE_AFTER_S = 3 * WORKER_BEAT_INTERVAL_S;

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
// so /health and /health/worker stay internal. Alerts that did not reach Telegram (state in alert_state): 200 while none gave
// up the quick retries, 503 once one did. Counts only: no key, no text, no error. Kept alerts of a problem that is already
// gone count too (alerts.ts abandon), until some alert is delivered. Public and it runs a query, so it is rate limited like
// GET /v1/keys (the same per-address bucket).
@Controller('v1/health')
@UseGuards(KeysThrottlerGuard)
export class AlertsHealthController {
  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  @Get('alerts')
  async alerts(@Res({ passthrough: true }) res: Response): Promise<{ status: 'ok' | 'delayed' | 'failing' | 'unavailable'; undelivered?: number; gaveUp?: number }> {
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
    if (result.status === 'failing') res.status(503);
    return result;
  }
}
