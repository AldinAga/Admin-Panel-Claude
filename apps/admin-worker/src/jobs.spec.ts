import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Client, Pool } from 'pg';
import { WORKER_JOBS_LOCK } from '../../admin-api/src/common/worker-locks';
import type { Db } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { resetDb, setupTestDb, testDatabaseUrl } from '../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import { Job, runDueJobs } from './jobs';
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
