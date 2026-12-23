import { Logger } from '@nestjs/common';
import type { Db } from '../db/database.module';
import { WORKER_STALE_AFTER_S } from '../health.controller';
import { heartbeatPingIntervalMs, runExternalHeartbeatPing } from './external-heartbeat';

const URL_SECRET = 'https://hc.example.test/ping/0000-secret-uuid';
const db = {} as Db;
const env = { HEARTBEAT_PING_URL: URL_SECRET };

describe('heartbeatPingIntervalMs', () => {
  // Mutants: dropping the Math.max (60 s floor), the default, or the NaN guard each fail one row.
  it.each([
    [undefined, 300_000],
    ['', 300_000],
    ['abc', 300_000],
    ['0', 300_000],
    ['-5', 300_000],
    ['10', 60_000],
    ['59', 60_000],
    ['60', 60_000],
    ['120', 120_000],
    [' 600 ', 600_000],
    ['999999', 3_600_000],
  ])('HEARTBEAT_PING_INTERVAL_SECONDS=%p gives %p ms', (raw, ms) => {
    expect(heartbeatPingIntervalMs(raw === undefined ? {} : { HEARTBEAT_PING_INTERVAL_SECONDS: raw })).toBe(ms);
  });
});

describe('runExternalHeartbeatPing', () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    for (const m of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest.spyOn(Logger.prototype, m).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' ')));
    }
  });
  afterEach(() => jest.restoreAllMocks());

  it('pings the URL once per call while the worker beat is fresh (fake clock: age 0 and exactly the limit)', async () => {
    const sent: string[] = [];
    const send = async (u: string) => void sent.push(u);
    await runExternalHeartbeatPing(db, env, send, async () => 0);
    await runExternalHeartbeatPing(db, env, send, async () => WORKER_STALE_AFTER_S);
    expect(sent).toEqual([URL_SECRET, URL_SECRET]);
  });

  // Mutant: removing the age check (always ping) fails the next two.
  it('does not ping when the last beat is older than the allowed delay', async () => {
    const send = jest.fn();
    await runExternalHeartbeatPing(db, env, send, async () => WORKER_STALE_AFTER_S + 1);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not ping when the worker never beat', async () => {
    const send = jest.fn();
    await runExternalHeartbeatPing(db, env, send, async () => null);
    expect(send).not.toHaveBeenCalled();
  });

  // Mutant: pinging before/without the DB read, or rethrowing, fails here.
  it('does not ping and does not throw when the database check fails', async () => {
    const send = jest.fn();
    await expect(
      runExternalHeartbeatPing(db, env, send, async () => {
        throw new Error(`connect ECONNREFUSED ${URL_SECRET}`);
      }),
    ).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(logged.join('\n')).not.toContain('hc.example.test');
    expect(logged.join('\n')).not.toContain('secret-uuid');
  });

  it('a failing ping is logged without the URL and never throws', async () => {
    const send = async (u: string) => {
      throw Object.assign(new Error(`getaddrinfo failed for ${u}`), { name: 'TypeError', code: 'ENOTFOUND' });
    };
    await expect(runExternalHeartbeatPing(db, env, send, async () => 1)).resolves.toBeUndefined();
    const all = logged.join('\n');
    expect(all).toContain('Heartbeat ping not sent');
    expect(all).toContain('ENOTFOUND');
    expect(all).not.toContain('hc.example.test');
    expect(all).not.toContain('secret-uuid');
  });

  it('keeps the HTTP status of a rejected ping in the log, still without the URL', async () => {
    const send = async () => {
      throw new Error('HTTP 502');
    };
    await runExternalHeartbeatPing(db, env, send, async () => 1);
    expect(logged.join('\n')).toContain('HTTP 502');
  });

  // Mutant: reading the URL without the early return would call readAge/send with undefined.
  it.each([undefined, '', '   '])('HEARTBEAT_PING_URL=%p means no read, no ping, no log', async (raw) => {
    const send = jest.fn();
    const readAge = jest.fn();
    await runExternalHeartbeatPing(db, raw === undefined ? {} : { HEARTBEAT_PING_URL: raw }, send, readAge);
    expect(send).not.toHaveBeenCalled();
    expect(readAge).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
  });

  it('a ping that keeps failing does not stop later calls from pinging (loop survives)', async () => {
    let n = 0;
    const send = async () => {
      if (++n === 1) throw new Error('HTTP 500');
    };
    await runExternalHeartbeatPing(db, env, send, async () => 1);
    await runExternalHeartbeatPing(db, env, send, async () => 1);
    expect(n).toBe(2);
  });
});
