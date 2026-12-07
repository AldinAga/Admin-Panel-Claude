import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import * as schema from '../../../admin-api/src/db/schema';
import { resetDb, setupTestDb } from '../../../admin-api/test/db-harness';
import { seedInstallation, seedSubscription } from '../../../admin-api/test/license-fixtures';
import { sweepSilentInstallations } from './silent-installations';

describe('sweepSilentInstallations (real Postgres)', () => {
  let pool: Pool;
  let db: Db;
  let subscriptionId: string;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    ({ subscriptionId } = await seedSubscription(db, { now: new Date() }));
  });

  const sweep = (env: NodeJS.ProcessEnv = {}) => withTransaction(db, (tx) => sweepSilentInstallations(tx, env));
  const events = () => db.select().from(schema.silentEvent);
  const audits = () => db.select().from(schema.auditEvent);
  const row = async (id: string) => (await db.select().from(schema.installation).where(sql`id = ${id}`))[0];

  // Timestamps come from the database clock, so ages are set in SQL.
  async function installation(opts: { beatMinutesAgo?: number; createdMinutesAgo?: number; status?: string; kind?: string }) {
    const id = await seedInstallation(db, subscriptionId, opts.status ?? 'active');
    await db.execute(sql`UPDATE installation SET
      created_at = now() - ${opts.createdMinutesAgo ?? 120} * interval '1 minute',
      last_heartbeat_at = ${opts.beatMinutesAgo === undefined ? null : sql`now() - ${opts.beatMinutesAgo} * interval '1 minute'`},
      kind = ${opts.kind ?? 'on_prem'}
      WHERE id = ${id}`);
    return id;
  }

  it('does not mark an installation activated 5 minutes ago that has not beaten yet', async () => {
    const id = await installation({ createdMinutesAgo: 5 });
    expect(await sweep()).toBe(0);
    expect(await events()).toHaveLength(0);
    expect((await row(id)).silentSince).toBeNull();
  });

  it('marks a 31-minute-old heartbeat silent once, with audit and an honest notify error', async () => {
    const id = await installation({ beatMinutesAgo: 31 });
    expect(await sweep()).toBe(1);
    const ev = await events();
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ installationId: id, kind: 'silent', notifyError: 'channel_not_configured' });
    expect((await row(id)).silentSince).not.toBeNull();
    const a = (await audits()).filter((x) => x.action === 'installation.silent');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actorType: 'system', entityId: id });
  });

  it('a second sweep adds no event', async () => {
    await installation({ beatMinutesAgo: 31 });
    await sweep();
    expect(await sweep()).toBe(0);
    expect(await events()).toHaveLength(1);
  });

  it('records a recovered event once after a newer heartbeat and clears silent_since', async () => {
    const id = await installation({ beatMinutesAgo: 31 });
    await sweep();
    await db.execute(sql`UPDATE installation SET last_heartbeat_at = now() WHERE id = ${id}`);
    expect(await sweep()).toBe(1);
    expect(await sweep()).toBe(0);
    expect((await events()).map((e) => e.kind).sort()).toEqual(['recovered', 'silent']);
    expect((await row(id)).silentSince).toBeNull();
    expect((await audits()).filter((x) => x.action === 'installation.recovered')).toHaveLength(1);
  });

  it('clears silent_since of a revoked installation without an event', async () => {
    const id = await installation({ beatMinutesAgo: 31 });
    await sweep();
    await db.execute(sql`UPDATE installation SET status = 'revoked' WHERE id = ${id}`);
    await sweep();
    expect((await row(id)).silentSince).toBeNull();
    expect(await events()).toHaveLength(1); // only the original silent event
  });

  it('never marks a hosted installation, even with an ancient heartbeat', async () => {
    const hosted = await installation({ beatMinutesAgo: 5000, kind: 'hosted' });
    const onPrem = await installation({ beatMinutesAgo: 5000 });
    await sweep();
    expect((await events()).map((e) => e.installationId)).toEqual([onPrem]);
    expect((await row(hosted)).silentSince).toBeNull();
  });

  it('honours SILENT_AFTER_MINUTES', async () => {
    await installation({ beatMinutesAgo: 31 });
    expect(await sweep({ SILENT_AFTER_MINUTES: '60' })).toBe(0);
    expect(await events()).toHaveLength(0);
    expect(await sweep({ SILENT_AFTER_MINUTES: '30' })).toBe(1);
  });

  it('two sweeps at the same time produce exactly one silent event', async () => {
    await installation({ beatMinutesAgo: 31 });
    const a = withTransaction(db, async (tx) => {
      const n = await sweepSilentInstallations(tx, {});
      // Hold the row lock so the second sweep really overlaps this one.
      await new Promise((r) => setTimeout(r, 400));
      return n;
    });
    await new Promise((r) => setTimeout(r, 100));
    const b = sweep();
    const counts = (await Promise.all([a, b])).sort();
    expect(counts).toEqual([0, 1]);
    expect(await events()).toHaveLength(1);
  });
});
