import type { Response } from 'express';
import type { Pool } from 'pg';
import { HEALTH_DB_TIMEOUT_MS, HealthController, WORKER_STALE_AFTER_S, workerStatus } from './health.controller';

function run(pool: unknown, call: 'health' | 'worker' = 'health') {
  const res = { status: jest.fn() } as unknown as Response;
  const controller = new HealthController(pool as Pool);
  return { res, body: controller[call](res) };
}

describe('HealthController without a database', () => {
  afterEach(() => jest.useRealTimers());

  it('answers 503 { status: unavailable } when the query fails, without the error text', async () => {
    const pool = { query: jest.fn().mockRejectedValue(new Error('connect ECONNREFUSED postgres://u:secret@10.0.0.5/db')) };
    const { res, body } = run(pool);
    const out = await body;
    expect(res.status).toHaveBeenCalledWith(503);
    expect(out).toEqual({ status: 'unavailable' });
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('answers 503 when the query takes longer than the timeout', async () => {
    jest.useFakeTimers();
    const pool = { query: jest.fn(() => new Promise(() => undefined)) };
    const { res, body } = run(pool);
    jest.advanceTimersByTime(HEALTH_DB_TIMEOUT_MS);
    expect(await body).toEqual({ status: 'unavailable' });
    expect(res.status).toHaveBeenCalledWith(503);
  });

  it('answers 200 { status: ok } (no status call) when the query succeeds', async () => {
    const pool = { query: jest.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }) };
    const { res, body } = run(pool);
    expect(await body).toEqual({ status: 'ok' });
    expect(res.status).not.toHaveBeenCalled();
  });

  it('worker route answers 503 { status: unavailable } when the database is down', async () => {
    const { res, body } = run({ query: jest.fn().mockRejectedValue(new Error('down')) }, 'worker');
    expect(await body).toEqual({ status: 'unavailable' });
    expect(res.status).toHaveBeenCalledWith(503);
  });
});

describe('workerStatus', () => {
  it('is ok up to three intervals and stale after, and a worker that never beat is stale', () => {
    expect(workerStatus(0)).toEqual({ status: 'ok', ageSeconds: 0 });
    expect(workerStatus(WORKER_STALE_AFTER_S)).toEqual({ status: 'ok', ageSeconds: WORKER_STALE_AFTER_S });
    expect(workerStatus(WORKER_STALE_AFTER_S + 1)).toEqual({ status: 'stale', ageSeconds: WORKER_STALE_AFTER_S + 1 });
    expect(workerStatus(null)).toEqual({ status: 'stale', ageSeconds: null });
  });
});