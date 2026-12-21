import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../../admin-api/test/license-fixtures';
import { rollupAndPruneHeartbeats } from './heartbeat-retention';

describe('rollupAndPruneHeartbeats (real Postgres)', () => {
  let pool: Pool;
  let db: Db;
  let installationId: string;
  let otherId: string;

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
    otherId = await seedInstallation(db, seed.subscriptionId);
  });

  const run = () => withTransaction(db, (tx) => rollupAndPruneHeartbeats(tx, process.env));
  // received_at is set in SQL, from the database clock, as production does.
  const beatAt = (id: string, ago: string, version: string, errors: number | null = 0, backup?: string, base = sql`now()`) =>
    db.execute(sql`INSERT INTO heartbeat (installation_id, received_at, version, error_count, last_backup_at)
      VALUES (${id}, ${base} - ${ago}::interval, ${version}, ${errors}, ${backup ? sql`${base} - ${backup}::interval` : null})`);
  // Pinned clock: 'hh:mm' UTC on the day 5 days ago, so a test cannot straddle midnight
  // whatever time the suite runs. The day is inside the 90-day rollup window.
  const pinned = (hhmm: string) => sql`((((now() AT TIME ZONE 'UTC')::date - 5)::timestamp + ${hhmm}::time) AT TIME ZONE 'UTC')`;
  const PINNED_DAY = 5;
  const daily = async (id = installationId) =>
    (await db.execute<{ day: string; beats: number; error_count: number; last_version: string; has_backup: boolean }>(sql`
      SELECT day::text AS day, beats, error_count, last_version, last_backup_at IS NOT NULL AS has_backup
      FROM heartbeat_daily WHERE installation_id = ${id} ORDER BY day`)).rows;
  const rawCount = async (id = installationId) =>
    Number((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM heartbeat WHERE installation_id = ${id}`)).rows[0].n);
  const dayOffset = async (n: number) => (await db.execute<{ d: string }>(sql`SELECT ((now() AT TIME ZONE 'UTC')::date - ${n}::int)::text AS d`)).rows[0].d;

  it('two days of beats give two daily rows with the right beats, error sum and last version', async () => {
    await beatAt(installationId, '2 days', '1.0.0', 1);
    await beatAt(installationId, '2 days', '1.0.1', 2);
    await beatAt(installationId, '1 day 2 hours', '1.0.2', 3);
    await beatAt(otherId, '2 days', '9.9.9', 5);
    // Daily rows are cut on UTC days; pin the three beats to known days.
    await db.execute(sql`UPDATE heartbeat SET received_at = (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '2 days' + interval '1 hour') AT TIME ZONE 'UTC' WHERE version = '1.0.0'`);
    await db.execute(sql`UPDATE heartbeat SET received_at = (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '2 days' + interval '3 hours') AT TIME ZONE 'UTC' WHERE version IN ('1.0.1', '9.9.9')`);
    await db.execute(sql`UPDATE heartbeat SET received_at = (date_trunc('day', now() AT TIME ZONE 'UTC') - interval '1 day' + interval '5 hours') AT TIME ZONE 'UTC' WHERE version = '1.0.2'`);

    await run();
    expect(await daily()).toEqual([
      { day: await dayOffset(2), beats: 2, error_count: 3, last_version: '1.0.1', has_backup: false },
      { day: await dayOffset(1), beats: 1, error_count: 3, last_version: '1.0.2', has_backup: false },
    ]);
    expect(await daily(otherId)).toEqual([{ day: await dayOffset(2), beats: 1, error_count: 5, last_version: '9.9.9', has_backup: false }]);
  });

  it('keeps the latest backup time of the day and treats a null error count as 0', async () => {
    const noon = pinned('12:00');
    await beatAt(installationId, '2 minutes', '1.0.0', null, '5 hours', noon);
    await beatAt(installationId, '1 minute', '1.0.0', 4, '2 hours', noon);
    await run();
    const rows = await daily();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ day: await dayOffset(PINNED_DAY), beats: 2, error_count: 4, has_backup: true });
  });

  // The 2,148 beats span 36 minutes. With a real now() a run in 00:00-00:36 UTC put them on two
  // days (two rows). The beats are now laid out from a pinned clock and never cross its day start,
  // so 12:00 and 00:10 UTC both give exactly one row.
  it.each(['12:00', '00:10'])('one installation at the error cap cannot break the rollup for the fleet (sum is clamped to int4), clock %s UTC', async (hhmm) => {
    // 2,148 beats x 1,000,000 = 2,148,000,000 > int4 max; the old ::int cast threw and rolled everything back.
    await db.execute(sql`INSERT INTO heartbeat (installation_id, received_at, version, error_count)
      SELECT ${installationId}, greatest(${pinned(hhmm)} - (g || ' seconds')::interval, ${pinned('00:00')}), '1.0.0', 1000000 FROM generate_series(1, 2148) g`);
    await beatAt(otherId, '1 minute', '2.0.0', 3, undefined, pinned('12:00'));
    await run();
    expect(await daily()).toMatchObject([{ day: await dayOffset(PINNED_DAY), beats: 2148, error_count: 2147483647 }]);
    expect(await daily(otherId)).toMatchObject([{ beats: 1, error_count: 3 }]);
  });

  it('a second run changes nothing; a later run picks up beats that arrived since', async () => {
    const noon = pinned('12:00');
    await beatAt(installationId, '1 minute', '1.0.0', 1, undefined, noon);
    await run();
    const first = await daily();
    await run();
    expect(await daily()).toEqual(first);
    await beatAt(installationId, '1 second', '1.0.1', 2, undefined, noon);
    await run();
    expect(await daily()).toEqual([{ day: await dayOffset(PINNED_DAY), beats: 2, error_count: 3, last_version: '1.0.1', has_backup: false }]);
  });

  it('deletes a raw beat 91 days old that HAS its daily row, and keeps the young ones', async () => {
    await beatAt(installationId, '91 days', '0.9.0', 1);
    await beatAt(installationId, '1 hour', '1.0.0', 0);
    await db.execute(sql`INSERT INTO heartbeat_daily (installation_id, day, beats, error_count, last_version)
      SELECT installation_id, (received_at AT TIME ZONE 'UTC')::date, 1, 1, version FROM heartbeat WHERE version = '0.9.0'`);
    await run();
    expect(await rawCount()).toBe(1);
    expect((await daily()).map((r) => r.last_version)).toContain('0.9.0');
  });

  // Review Focus 6. The beat is inserted AFTER a rollup, so the rollup window
  // (from yesterday on) never reaches its day.
  it('keeps a raw beat 91 days old that has NO daily row', async () => {
    await beatAt(installationId, '1 hour', '1.0.0', 0);
    await run();
    await beatAt(installationId, '91 days', '0.9.0', 1);
    await beatAt(otherId, '91 days', '0.9.0', 1);
    await run();
    expect(await rawCount()).toBe(2);
    expect(await rawCount(otherId)).toBe(1);
    expect((await daily()).map((r) => r.last_version)).toEqual(['1.0.0']);
  });

  it('a daily row of another installation on the same day does not release a raw beat', async () => {
    await beatAt(installationId, '1 hour', '1.0.0', 0);
    await run();
    await beatAt(installationId, '91 days', '0.9.0', 1);
    await db.execute(sql`INSERT INTO heartbeat_daily (installation_id, day, beats, error_count, last_version)
      VALUES (${otherId}, ((now() AT TIME ZONE 'UTC')::date - 91), 1, 0, '0.9.0')`);
    await run();
    expect(await rawCount()).toBe(2);
  });

  it('deletes a daily row 731 days old and keeps one 729 days old', async () => {
    await db.execute(sql`INSERT INTO heartbeat_daily (installation_id, day, beats, last_version) VALUES
      (${installationId}, ((now() AT TIME ZONE 'UTC')::date - 731), 10, '1.0.0'),
      (${installationId}, ((now() AT TIME ZONE 'UTC')::date - 729), 10, '1.0.1')`);
    await run();
    expect((await daily()).map((r) => r.last_version)).toEqual(['1.0.1']);
  });

  it('rolls up a day inside the 90-day window that was never rolled before (empty rollup table)', async () => {
    await beatAt(installationId, '80 days', '1.0.0', 2);
    await run();
    expect(await daily()).toEqual([{ day: await dayOffset(80), beats: 1, error_count: 2, last_version: '1.0.0', has_backup: false }]);
  });

  it('returns the number of rows it changed', async () => {
    await beatAt(installationId, '1 hour', '1.0.0', 0);
    expect(await run()).toBeGreaterThanOrEqual(1);
  });
});
