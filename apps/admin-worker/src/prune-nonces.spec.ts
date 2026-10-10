import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../../admin-api/src/db/database.module';
import * as schema from '../../admin-api/src/db/schema';
import { resetDb, setupTestDb } from '../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../admin-api/test/license-fixtures';
import { pruneNonces } from './prune-nonces';
import { tick } from './tick';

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

  it('deletes nonces older than 10 minutes and keeps younger ones', async () => {
    await nonceAged('old-11-min', 11);
    await nonceAged('old-30-min', 30);
    await nonceAged('young-9-min', 9);
    await nonceAged('fresh', 0);

    expect(await pruneNonces(db)).toBe(2);
    expect(await remaining()).toEqual(['fresh', 'young-9-min']);
  });

  it('keeps a nonce for the whole 5-minute acceptance window and beyond (a replay inside it must still hit)', async () => {
    await nonceAged('five-min', 5);
    await nonceAged('six-min', 6);
    expect(await pruneNonces(db)).toBe(0);
    expect(await remaining()).toEqual(['five-min', 'six-min']);
  });

  it('on an empty table it prunes nothing and does not fail', async () => {
    expect(await pruneNonces(db)).toBe(0);
  });

  it('is a step of every worker tick', async () => {
    await nonceAged('old', 20);
    await nonceAged('new', 1);
    const result = await tick(db, async () => {
      throw new Error('no outbox events expected');
    });
    expect(result).toMatchObject({ processed: 0, failed: 0, again: false, pruned: 1 });
    expect(await remaining()).toEqual(['new']);
  });
});
