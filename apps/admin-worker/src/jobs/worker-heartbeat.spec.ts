import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../../../admin-api/src/db/database.module';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { JOBS, runDueJobs } from '../jobs';
import { tick } from '../tick';

describe('worker heartbeat job', () => {
  let pool: Pool;
  let db: Db;
  const jobs = JOBS.filter((j) => j.name === 'worker-heartbeat');
  const age = async () => (await db.execute<{ age: number }>(sql`SELECT extract(epoch FROM now() - beat_at)::float AS age FROM worker_heartbeat WHERE id = 'worker'`)).rows[0]?.age;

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

  it('is registered once and beats every minute', () => {
    expect(jobs).toHaveLength(1);
    expect(jobs[0].everyMs).toBe(60_000);
  });

  it('writes the row on the first run, refreshes it a minute later and leaves it alone before that', async () => {
    const lastRun = new Map<string, number>();
    expect(await runDueJobs(db, jobs, lastRun, {}, 1_000)).toEqual({ 'worker-heartbeat': 1 });
    expect(await age()).toBeLessThan(5);
    await db.execute(sql`UPDATE worker_heartbeat SET beat_at = now() - interval '1 hour'`);
    expect(await runDueJobs(db, jobs, lastRun, {}, 30_000)).toEqual({}); // 29 s later: not due
    expect(await age()).toBeGreaterThan(3500);
    expect(await runDueJobs(db, jobs, lastRun, {}, 61_000)).toEqual({ 'worker-heartbeat': 1 });
    expect(await age()).toBeLessThan(5);
    expect((await db.execute(sql`SELECT count(*)::int AS n FROM worker_heartbeat`)).rows[0]).toEqual({ n: 1 });
  });

  it('is written by a tick', async () => {
    await tick(db, () => Promise.reject(new Error('no outbox events here')), 50, new Map(), {}, jobs);
    expect(await age()).toBeLessThan(5);
  });
});