import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../../../admin-api/src/db/database.module';
import * as schema from '../../../admin-api/src/db/schema';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../../admin-api/test/license-fixtures';
import { JOBS } from '../jobs';
import { sweepCrashReportRetention } from './crash-report-retention';

describe('sweepCrashReportRetention', () => {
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

  // created_at is stamped by the database clock, so ages are set in SQL.
  const crashAged = (message: string, days: number) =>
    db.execute(
      sql`INSERT INTO crash_report (installation_id, product, version, occurred_at, message, created_at)
          VALUES (${installationId}, 'p', '1.0.0', now(), ${message}, now() - ${days} * interval '1 day')`,
    );
  const remaining = async () => (await db.select().from(schema.crashReport)).map((r) => r.message).sort();

  it('deletes reports older than 90 days and keeps younger ones', async () => {
    await crashAged('91 days', 91);
    await crashAged('120 days', 120);
    await crashAged('89 days', 89);
    await crashAged('fresh', 0);
    expect(await db.transaction((tx) => sweepCrashReportRetention(tx, process.env))).toBe(2);
    expect(await remaining()).toEqual(['89 days', 'fresh']);
  });

  it('on an empty table it deletes nothing and does not fail', async () => {
    expect(await db.transaction((tx) => sweepCrashReportRetention(tx, process.env))).toBe(0);
  });

  it('is registered as an hourly worker job', () => {
    const job = JOBS.find((j) => j.name === 'crash-report-retention');
    expect(job).toBeDefined();
    expect(job!.run).toBe(sweepCrashReportRetention);
    expect(job!.everyMs).toBe(3_600_000);
  });
});
