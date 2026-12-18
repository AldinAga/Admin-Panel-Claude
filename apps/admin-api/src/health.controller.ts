import { Controller, Get, Inject, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Pool } from 'pg';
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