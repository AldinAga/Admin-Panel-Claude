import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Client, Pool } from 'pg';
import { WORKER_JOBS_LOCK } from '../../admin-api/src/common/worker-locks';
import type { Db } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { resetDb, setupTestDb, testDatabaseUrl } from '../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import * as alertsRun from '../../admin-api/src/alerts/alerts-run';
import { runExpiryAlerts, runLoginFailureAlerts, runStuckOutboxAlerts } from '../../admin-api/src/alerts/alerts-run';
import { Job, JOBS, jobFailures, jobSucceeded, runDueJobs } from './jobs';
import { tick } from './tick';

describe('runDueJobs (real Postgres)', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const counting = (name: string, everyMs: number, result = 1) => {
    const job = { calls: 0 } as { calls: number } & Job;
    job.name = name;
    job.everyMs = everyMs;
    job.run = async () => {
      job.calls += 1;
      return result;
    };
    return job;
  };

  it('runs a job on the first call and not again before everyMs has passed', async () => {
    const job = counting('a', 60_000, 7);
    const lastRun = new Map<string, number>();
    expect(await runDueJobs(db, [job], lastRun, {}, 1_000_000)).toEqual({ a: 7 });
    expect(await runDueJobs(db, [job], lastRun, {}, 1_059_999)).toEqual({});
    expect(job.calls).toBe(1);
    expect(await runDueJobs(db, [job], lastRun, {}, 1_060_000)).toEqual({ a: 7 });
    expect(job.calls).toBe(2);
  });

  it('a job with everyMs 0 runs on every call', async () => {
    const job = counting('a', 0);
    const lastRun = new Map<string, number>();
    await runDueJobs(db, [job], lastRun, {}, 5);
    await runDueJobs(db, [job], lastRun, {}, 5);
    expect(job.calls).toBe(2);
  });

  it('a throwing job is logged, rolled back and does not stop the next job', async () => {
    const bad: Job = {
      name: 'bad',
      everyMs: 0,
      run: async (tx) => {
        await tx.execute(sql`INSERT INTO request_nonce (installation_id, nonce) SELECT id, 'x' FROM installation`);
        throw new Error('boom');
      },
    };
    const good = counting('good', 0, 3);
    const lastRun = new Map<string, number>();
    expect(await runDueJobs(db, [bad, good], lastRun, {}, 10)).toEqual({ good: 3 });
    expect(good.calls).toBe(1);
    // The failure counts as an attempt, so a broken job is not retried in a hot loop.
    expect(lastRun.has('bad')).toBe(true);
  });

  describe('job health logging', () => {
    let info: jest.SpyInstance;
    let debug: jest.SpyInstance;
    let error: jest.SpyInstance;
    let clock = 0;
    beforeEach(() => {
      info = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      debug = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      clock = 1_000;
      jest.spyOn(Date, 'now').mockImplementation(() => clock);
    });
    afterEach(() => jest.restoreAllMocks());

    // The job moves the fake clock, so the logged duration is exact.
    const taking = (name: string, everyMs: number, ms: number, fail = false): Job => ({
      name,
      everyMs,
      run: async () => {
        clock += ms;
        if (fail) throw new Error('boom');
        return 5;
      },
    });

    it('logs name and duration at info for an hourly job and at debug for a per-minute job', async () => {
      await runDueJobs(db, [taking('hourly', 3_600_000, 250), taking('minutely', 60_000, 40)], new Map(), {}, 10);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith('Job hourly ok in 250 ms');
      expect(debug).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledWith('Job minutely ok in 40 ms');
    });

    it('a failing job logs the failure and no success line', async () => {
      await runDueJobs(db, [taking('bad', 3_600_000, 10, true)], new Map(), {}, 10);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('Job bad failed'));
      expect(info).not.toHaveBeenCalled();
      expect(debug).not.toHaveBeenCalled();
    });
  });

  it('counts consecutive failures per job, and a success clears them', async () => {
    let fail = true;
    const flaky: Job = { name: 'flaky', everyMs: 0, run: async () => { if (fail) throw new Error('boom'); return 1; } };
    const failures = new Map<string, number>();
    const lastRun = new Map<string, number>();
    await runDueJobs(db, [flaky], lastRun, {}, 1, failures);
    await runDueJobs(db, [flaky], lastRun, {}, 2, failures);
    expect(failures.get('flaky')).toBe(2);
    fail = false;
    await runDueJobs(db, [flaky], lastRun, {}, 3, failures);
    expect(failures.has('flaky')).toBe(false);
  });

  it('remembers which jobs succeeded since the start, and a failing job is not among them', async () => {
    const good: Job = { name: 'good', everyMs: 0, run: async () => 1 };
    const bad: Job = { name: 'bad', everyMs: 0, run: async () => { throw new Error('boom'); } };
    const late: Job = { name: 'late', everyMs: 0, run: async () => ({ changed: 0, afterCommit: async () => { throw new Error('boom'); } }) };
    const succeeded = new Set<string>();
    await runDueJobs(db, [good, bad, late], new Map(), {}, 1, new Map(), succeeded);
    expect([...succeeded]).toEqual(['good']);
  });

  it('counts a failed afterCommit as a failure', async () => {
    const job: Job = { name: 'late', everyMs: 0, run: async () => ({ changed: 0, afterCommit: async () => { throw new Error('boom'); } }) };
    const failures = new Map<string, number>();
    await runDueJobs(db, [job], new Map(), {}, 1, failures);
    expect(failures.get('late')).toBe(1);
  });

  it("rolls back a throwing job's writes", async () => {
    const seed = await seedSubscription(db, { now: new Date() });
    const inst = await seedInstallation(db, seed.subscriptionId);
    const bad: Job = {
      name: 'bad',
      everyMs: 0,
      run: async (tx) => {
        await tx.execute(sql`INSERT INTO request_nonce (installation_id, nonce) VALUES (${inst}, 'x')`);
        throw new Error('boom');
      },
    };
    await runDueJobs(db, [bad], new Map(), {}, 10);
    expect(await db.select().from(schema.requestNonce)).toHaveLength(0);
  });

  describe('while another connection holds the jobs lock', () => {
    let other: Client;
    beforeEach(async () => {
      other = new Client({ connectionString: testDatabaseUrl() });
      await other.connect();
      await other.query('SELECT pg_advisory_lock($1)', [WORKER_JOBS_LOCK]);
    });
    afterEach(async () => {
      await other.end();
    });

    it('no job runs and none is marked as run', async () => {
      const job = counting('a', 0);
      const lastRun = new Map<string, number>();
      expect(await runDueJobs(db, [job], lastRun, {}, 10)).toEqual({});
      expect(job.calls).toBe(0);
      expect(lastRun.size).toBe(0);
    });

    it('runs once the lock is released', async () => {
      const job = counting('a', 0);
      const lastRun = new Map<string, number>();
      await runDueJobs(db, [job], lastRun, {}, 10);
      await other.query('SELECT pg_advisory_unlock($1)', [WORKER_JOBS_LOCK]);
      expect(await runDueJobs(db, [job], lastRun, {}, 11)).toEqual({ a: 1 });
    });
  });

  it('registers the three billing jobs (floor: 8 jobs)', () => {
    expect(JOBS.length).toBeGreaterThanOrEqual(8);
    const names = JOBS.map((j) => j.name);
    expect(names).toEqual(expect.arrayContaining(['invoice-generation', 'invoice-delivery', 'invoice-reminders']));
    expect(new Set(names).size).toBe(names.length);
  });

  it('preserves an alert abandoned by an earlier job in the same tick after a clock rollback', async () => {
    const jobs = JOBS.filter((job) => ['stale-license-alerts', 'stuck-outbox-alerts'].includes(job.name));
    const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
    const lastRun = new Map<string, number>();
    const addStuckEvent = () => db.execute(sql`
      INSERT INTO outbox_event (kind, payload, attempts) VALUES ('subscription.changed', '{}'::jsonb, 10)`);
    const abandonedKeys = async () => (await db.execute<{ key: string }>(sql`
      SELECT key FROM alert_state WHERE starts_with(key, 'undelivered:') ORDER BY key`)).rows.map((row) => row.key);
    await db.execute(sql`INSERT INTO alert_state (key, attempts) VALUES ('stale:resolved', 1), ('undelivered:stale:older', 1)`);
    await addStuckEvent();

    const tickStartedAt = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(tickStartedAt - 1000);
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 200 }));
    try {
      await runDueJobs(db, jobs, lastRun, env, tickStartedAt);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(await abandonedKeys()).toEqual(['undelivered:stale:resolved']);

      now.mockReturnValue(tickStartedAt + 60_000);
      await addStuckEvent();
      await runDueJobs(db, jobs, lastRun, env, tickStartedAt + 60_000);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(await abandonedKeys()).toEqual([]);
    } finally {
      fetch.mockRestore();
      now.mockRestore();
    }
  });

  describe('afterCommit (claim, send, record)', () => {
    it('runs once, after commit: a second connection already sees the job write', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const inst = await seedInstallation(db, seed.subscriptionId);
      const other = new Client({ connectionString: testDatabaseUrl() });
      await other.connect();
      try {
        let calls = 0;
        let visible = -1;
        const job: Job = {
          name: 'sender',
          everyMs: 0,
          run: async (tx) => {
            await tx.execute(sql`INSERT INTO request_nonce (installation_id, nonce) VALUES (${inst}, 'claimed')`);
            return {
              changed: 2,
              afterCommit: async () => {
                calls += 1;
                visible = (await other.query("SELECT count(*)::int AS n FROM request_nonce WHERE nonce = 'claimed'")).rows[0].n;
              },
            };
          },
        };
        expect(await runDueJobs(db, [job], new Map(), {}, 10)).toEqual({ sender: 2 });
        expect(calls).toBe(1);
        expect(visible).toBe(1);
      } finally {
        await other.end();
      }
    });

    it('receives db and env, and runs after the advisory lock is released', async () => {
      let lockFreeInside: boolean | null = null;
      let seenEnv: NodeJS.ProcessEnv | null = null;
      const job: Job = {
        name: 'sender',
        everyMs: 0,
        run: async () => ({
          changed: 1,
          afterCommit: async (d, env) => {
            seenEnv = env;
            // Another connection can take the lock only if the job transaction is over.
            const c = new Client({ connectionString: testDatabaseUrl() });
            await c.connect();
            try {
              lockFreeInside = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [WORKER_JOBS_LOCK])).rows[0].ok;
              await c.query('SELECT pg_advisory_unlock($1)', [WORKER_JOBS_LOCK]);
            } finally {
              await c.end();
            }
            expect(d).toBe(db);
          },
        }),
      };
      await runDueJobs(db, [job], new Map(), { X: '1' }, 10);
      expect(lockFreeInside).toBe(true);
      expect(seenEnv).toEqual({ X: '1' });
    });

    it('a throwing afterCommit is logged, keeps the job result and does not stop the next job', async () => {
      const bad: Job = {
        name: 'bad',
        everyMs: 0,
        run: async () => ({
          changed: 4,
          afterCommit: async () => {
            throw new Error('provider down');
          },
        }),
      };
      const good = counting('good', 0, 3);
      const lastRun = new Map<string, number>();
      expect(await runDueJobs(db, [bad, good], lastRun, {}, 10)).toEqual({ bad: 4, good: 3 });
      expect(good.calls).toBe(1);
    });

    it('a job skipped for the lock never runs its afterCommit', async () => {
      const other = new Client({ connectionString: testDatabaseUrl() });
      await other.connect();
      await other.query('SELECT pg_advisory_lock($1)', [WORKER_JOBS_LOCK]);
      try {
        let runs = 0;
        let after = 0;
        const job: Job = {
          name: 'sender',
          everyMs: 0,
          run: async () => {
            runs += 1;
            return { changed: 1, afterCommit: async () => void (after += 1) };
          },
        };
        expect(await runDueJobs(db, [job], new Map(), {}, 10)).toEqual({});
        expect(runs).toBe(0);
        expect(after).toBe(0);
      } finally {
        await other.end();
      }
    });
  });

  it('tick still returns pruned from the nonce job and survives the stub jobs throwing', async () => {
    const seed = await seedSubscription(db, { now: new Date() });
    const inst = await seedInstallation(db, seed.subscriptionId);
    await db.execute(sql`INSERT INTO request_nonce (installation_id, nonce, seen_at) VALUES (${inst}, 'old', now() - interval '20 minutes')`);
    const result = await tick(db, async () => {
      throw new Error('no outbox events expected');
    });
    expect(result).toMatchObject({ processed: 0, failed: 0, again: false, pruned: 1 });
  });
});

describe('JOBS table', () => {
  it('runs the stale licence alert job every minute and sends after commit, not inside the job transaction', async () => {
    const job = JOBS.find((j) => j.name === 'stale-license-alerts');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBe(60_000);
    const outcome = await job!.run(undefined as never, {});
    expect(typeof outcome === 'object' && typeof outcome.afterCommit).toBe('function');
  });

  it('runs the stuck outbox alert job every minute, with changed 0 and the send after commit', async () => {
    const job = JOBS.find((j) => j.name === 'stuck-outbox-alerts');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBe(60_000);
    const outcome = await job!.run(undefined as never, {});
    expect(outcome).toEqual({ changed: 0, afterCommit: runStuckOutboxAlerts });
  });

  // Mutant: removing the job from JOBS leaves the external dead-man's switch unwired while every other test stays green.
  it('runs the external heartbeat ping job with changed 0 and the ping after commit', async () => {
    const job = JOBS.find((j) => j.name === 'external-heartbeat-ping');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBeGreaterThanOrEqual(60_000);
    const outcome = await job!.run(undefined as never, {});
    expect(typeof outcome === 'object' && outcome.changed === 0 && typeof outcome.afterCommit).toBe('function');
  });

  // Mutant: move the ping back up the list: a slow monitor timeout would delay every job after it.
  it('keeps the external heartbeat ping as the last job', () => {
    expect(JOBS[JOBS.length - 1].name).toBe('external-heartbeat-ping');
  });

  // Mutant: removing the job from JOBS leaves expiry alerts unwired while every other test stays green.
  it('runs the expiry alert job hourly, with changed 0 and the send after commit', async () => {
    const job = JOBS.find((j) => j.name === 'expiry-alerts');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBe(3_600_000);
    expect(await job!.run(undefined as never, {})).toEqual({ changed: 0, afterCommit: runExpiryAlerts });
  });

  // Mutant: removing the job from JOBS leaves a job that fails every run unreported while the worker heartbeat stays alive.
  it('runs the job failure alert job every minute, after commit, before the external ping', async () => {
    const job = JOBS.find((j) => j.name === 'job-failure-alerts');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBe(60_000);
    const outcome = await job!.run(undefined as never, {});
    expect(typeof outcome === 'object' && outcome.changed === 0 && typeof outcome.afterCommit).toBe('function');
    expect(JOBS.indexOf(job!)).toBeLessThan(JOBS.findIndex((j) => j.name === 'external-heartbeat-ping'));
  });

  // Mutant: the job passes [] (or nothing) as the unconfirmed list, so a restarted worker announces a false "Oporavljeno".
  it('hands the job failure alert the jobs that have not succeeded since the start', async () => {
    const job = JOBS.find((j) => j.name === 'job-failure-alerts')!;
    const spy = jest.spyOn(alertsRun, 'runJobFailureAlerts').mockResolvedValue(undefined);
    // Earlier tests in this file run jobs and fill the module-level set: start from an empty one, put it back after.
    const before = [...jobSucceeded];
    jobSucceeded.clear();
    jobSucceeded.add('prune-nonces');
    try {
      const outcome = await job.run(undefined as never, {});
      if (typeof outcome === 'number' || !outcome.afterCommit) throw new Error('expected an afterCommit');
      const fakeDb = {} as Db; // the spy replaces runJobFailureAlerts, so nothing touches it
      await outcome.afterCommit(fakeDb, {});
      expect(spy.mock.calls[0][0]).toBe(fakeDb);
      const unconfirmed = spy.mock.calls[0][3] as string[];
      expect(spy.mock.calls[0][2]).toBe(jobFailures);
      expect(unconfirmed).toContain('job-failure-alerts');
      expect(unconfirmed).toContain('invoice-reminders');
      expect(unconfirmed).not.toContain('prune-nonces');
    } finally {
      jobSucceeded.clear();
      for (const name of before) jobSucceeded.add(name);
      spy.mockRestore();
    }
  });

  // Mutant: removing the job from JOBS leaves repeated failed operator logins unreported while every other test stays green.
  it('runs the login failure alert job every minute, with changed 0 and the send after commit, before the external ping', async () => {
    const job = JOBS.find((j) => j.name === 'login-failure-alerts');
    expect(job).toBeDefined();
    expect(job!.everyMs).toBe(60_000);
    expect(await job!.run(undefined as never, {})).toEqual({ changed: 0, afterCommit: runLoginFailureAlerts });
    expect(JOBS.indexOf(job!)).toBeLessThan(JOBS.findIndex((j) => j.name === 'external-heartbeat-ping'));
    expect(JOBS[JOBS.length - 1].name).toBe('external-heartbeat-ping');
  });
});
