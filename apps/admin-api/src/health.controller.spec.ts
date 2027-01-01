import type { Response } from 'express';
import type { Pool } from 'pg';
import { AlertsHealthController, alertsStatus, HEALTH_DB_TIMEOUT_MS, HealthController, WORKER_STALE_AFTER_S, workerStatus } from './health.controller';

function run(pool: unknown, call: 'health' | 'worker' | 'alerts' = 'health') {
  const res = { status: jest.fn() } as unknown as Response;
  const body = call === 'alerts' ? new AlertsHealthController(pool as Pool).alerts(res) : new HealthController(pool as Pool)[call](res);
  return { res, body };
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

describe('alerts route', () => {
  afterEach(() => jest.restoreAllMocks());

  it('alertsStatus: nothing waiting is ok, a retrying alert is delayed, one that gave up is failing', () => {
    expect(alertsStatus(0, 0)).toEqual({ status: 'ok', undelivered: 0, gaveUp: 0 });
    expect(alertsStatus(2, 0)).toEqual({ status: 'delayed', undelivered: 2, gaveUp: 0 });
    expect(alertsStatus(3, 1)).toEqual({ status: 'failing', undelivered: 3, gaveUp: 1 });
    // A problem that never got through and is gone (abandoned) is no longer sent, so it is failing even below five tries.
    expect(alertsStatus(1, 0, 1)).toEqual({ status: 'failing', undelivered: 1, gaveUp: 0 });
  });

  it('answers 503 { status: unavailable } when the database is down, 503 when an alert gave up, and no status call when ok', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ALERT_PROVIDER: 'telegram' });
    const down = run({ query: jest.fn().mockRejectedValue(new Error('down')) }, 'alerts');
    expect(await down.body).toEqual({ status: 'unavailable' });
    expect(down.res.status).toHaveBeenCalledWith(503);
    const failing = run({ query: jest.fn().mockResolvedValue({ rows: [{ undelivered: 2, gave_up: 1, abandoned: 0 }] }) }, 'alerts');
    expect(await failing.body).toEqual({ status: 'failing', undelivered: 2, gaveUp: 1 });
    expect(failing.res.status).toHaveBeenCalledWith(503);
    const ok = run({ query: jest.fn().mockResolvedValue({ rows: [{ undelivered: 0, gave_up: 0, abandoned: 0 }] }) }, 'alerts');
    expect(await ok.body).toEqual({ status: 'ok', undelivered: 0, gaveUp: 0 });
    expect(ok.res.status).not.toHaveBeenCalled();
  });

  it('answers 503 { status: disabled } for noop even when no deliveries have failed', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, ALERT_PROVIDER: 'noop' });
    const { res, body } = run({ query: jest.fn().mockResolvedValue({ rows: [{ undelivered: 0, gave_up: 0, abandoned: 0 }] }) }, 'alerts');
    expect(await body).toEqual({ status: 'disabled', undelivered: 0, gaveUp: 0 });
    expect(res.status).toHaveBeenCalledWith(503);
  });
});
