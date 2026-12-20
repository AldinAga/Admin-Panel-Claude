import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { withTransaction, type Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { seedInstallation, seedSubscription } from '../../test/license-fixtures';
import { findStaleInstallations, sweepWorkerHeartbeatAlert, AlertState } from './alerts';
import { AlertChannel } from './telegram';

describe('alert queries (real Postgres)', () => {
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

  async function installation(hoursAgo: number, opts: { status?: string; kind?: string } = {}) {
    const id = await seedInstallation(db, subscriptionId, opts.status ?? 'active');
    await db.execute(sql`UPDATE installation SET created_at = now() - interval '400 hours',
      last_heartbeat_at = now() - ${hoursAgo} * interval '1 hour', kind = ${opts.kind ?? 'on_prem'} WHERE id = ${id}`);
    return id;
  }

  it('finds only active on-prem installations past the limit, with the client name', async () => {
    const old = await installation(50);
    await installation(47);
    await installation(100, { status: 'revoked' });
    await installation(100, { kind: 'hosted' });
    const rows = await withTransaction(db, (tx) => findStaleInstallations(tx, 48));
    expect(rows.map((r) => r.id)).toEqual([old]);
    expect(rows[0]).toMatchObject({ client_name: 'Klijent', stale_hours: 50 });
  });

  it('the worker heartbeat alert reads the real table: never beaten and old beat alert, fresh beat does not', async () => {
    const sent: string[] = [];
    const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
    const run = () => withTransaction(db, (tx) => sweepWorkerHeartbeatAlert(tx, ch, new AlertState(), { repeatHours: 24 }));
    await run();
    expect(sent).toHaveLength(1);
    await db.execute(sql`INSERT INTO worker_heartbeat (id, beat_at) VALUES ('worker', now() - interval '10 minutes')`);
    await run();
    expect(sent).toHaveLength(2);
    await db.execute(sql`UPDATE worker_heartbeat SET beat_at = now()`);
    await run();
    expect(sent).toHaveLength(2);
  });
});
