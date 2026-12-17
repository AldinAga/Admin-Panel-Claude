import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { resetDb, setupTestDb } from '../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import { pruneNonces } from './prune-nonces';
import { JOBS } from './jobs';
import { BATCH_SIZE, tick } from './tick';

describe('pruneNonces', () => {
  let pool: Pool;
  let db: Db;
  let installationId: string;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    const seed = await seedSubscription(db, { now: new Date() });
    installationId = await seedInstallation(db, seed.subscriptionId);
  });

  // seen_at is stamped by the database clock, so ages are set in SQL.
  const nonceAged = (nonce: string, minutes: number) =>
    db.execute(sql`INSERT INTO request_nonce (installation_id, nonce, seen_at) VALUES (${installationId}, ${nonce}, now() - ${minutes} * interval '1 minute')`);
  const remaining = async () => (await db.select().from(schema.requestNonce)).map((r) => r.nonce).sort();

  it('deletes nonces older than 15 minutes and keeps younger ones', async () => {
    await nonceAged('old-16-min', 16);
    await nonceAged('old-30-min', 30);
    await nonceAged('young-14-min', 14);
    await nonceAged('fresh', 0);

    expect(await pruneNonces(db)).toBe(2);
    expect(await remaining()).toEqual(['fresh', 'young-14-min']);
  });

  it('keeps a nonce for the whole 10-minute replay span (twice the skew) and beyond (a replay inside it must still hit)', async () => {
    await nonceAged('ten-min', 10);
    await nonceAged('twelve-min', 12);
    expect(await pruneNonces(db)).toBe(0);
    expect(await remaining()).toEqual(['ten-min', 'twelve-min']);
  });

  it('on an empty table it prunes nothing and does not fail', async () => {
    expect(await pruneNonces(db)).toBe(0);
  });

  it('is a step of every worker tick', async () => {
    await nonceAged('old', 20);
    await nonceAged('new', 1);
    // Only the nonce job: the other jobs are stubs or belong to their own specs.
    const nonceJobs = JOBS.filter((j) => j.name === 'prune-nonces');
    expect(nonceJobs).toHaveLength(1);
    const result = await tick(
      db,
      async () => {
        throw new Error('no outbox events expected');
      },
      BATCH_SIZE,
      new Map(),
      process.env,
      nonceJobs,
    );
    expect(result).toMatchObject({ processed: 0, failed: 0, again: false, pruned: 1 });
    expect(await remaining()).toEqual(['new']);
  });
});
