import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { seedInstallation, seedSubscription } from '../../test/license-fixtures';
import { PgAlertStore } from './alert-store';
import { findStaleInstallations, readWorkerAge, sweepStaleLicenseAlerts, sweepWorkerHeartbeatAlert } from './alerts';
import { runStaleLicenseAlerts } from './alerts-run';
import { AlertChannel } from './telegram';

describe('alerts (real Postgres)', () => {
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

  // heartbeat: minutes ago, or null for "never"; created: minutes ago.
  async function installation(opts: { beatMinutesAgo: number | null; createdMinutesAgo?: number; status?: string; kind?: string }) {
    const id = await seedInstallation(db, subscriptionId, opts.status ?? 'active');
    await db.execute(sql`UPDATE installation SET created_at = now() - ${opts.createdMinutesAgo ?? 400 * 60} * interval '1 minute',
      last_heartbeat_at = ${opts.beatMinutesAgo === null ? null : sql`now() - ${opts.beatMinutesAgo} * interval '1 minute'`},
      kind = ${opts.kind ?? 'on_prem'} WHERE id = ${id}`);
    return id;
  }
  const ids = async (hours = 48) => (await findStaleInstallations(db, hours)).map((r) => r.id);

  it('the 48 h limit: 47 h 59 min is fine, 48 h 1 min is stale', async () => {
    const fine = await installation({ beatMinutesAgo: 48 * 60 - 1 });
    const old = await installation({ beatMinutesAgo: 48 * 60 + 1 });
    expect(await ids()).toEqual([old]);
    expect(await ids()).not.toContain(fine);
    expect(await ids(47)).toEqual(expect.arrayContaining([fine, old]));
  });

  it('without a heartbeat the reference is creation: 50 h old is stale, 47 h old is not', async () => {
    const old = await installation({ beatMinutesAgo: null, createdMinutesAgo: 50 * 60 });
    await installation({ beatMinutesAgo: null, createdMinutesAgo: 47 * 60 });
    const rows = await findStaleInstallations(db, 48);
    expect(rows.map((r) => r.id)).toEqual([old]);
    expect(rows[0].stale_hours).toBe(50);
  });

  it('ignores revoked and hosted installations', async () => {
    await installation({ beatMinutesAgo: 100 * 60, status: 'revoked' });
    await installation({ beatMinutesAgo: 100 * 60, kind: 'hosted' });
    expect(await ids()).toEqual([]);
  });

  it('state survives a restart: a new store over the same table does not repeat the alert, then reports recovery', async () => {
    const id = await installation({ beatMinutesAgo: 60 * 60 });
    const sent: string[] = [];
    const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
    const opts = { sleep: async () => undefined };
    const live = await findStaleInstallations(db, 48);
    await sweepStaleLicenseAlerts(live, ch, new PgAlertStore(db), { repeatHours: 24 }, 1_000, opts);
    await sweepStaleLicenseAlerts(live, ch, new PgAlertStore(db), { repeatHours: 24 }, 2_000, opts);
    expect(sent).toEqual([`Upozorenje: instalacija ${id} nije javila licencu 60 h.`]);
    expect((await pool.query(`select key, sent_at_ms::text as s from alert_state`)).rows).toEqual([{ key: `stale:${id}`, s: '1000' }]);
    await sweepStaleLicenseAlerts([], ch, new PgAlertStore(db), { repeatHours: 24 }, 3_000, opts);
    expect(sent[1]).toBe(`Oporavljeno: instalacija ${id} ponovo javlja licencu.`);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });

  it('claim is exclusive in the database', async () => {
    const st = new PgAlertStore(db);
    const day = 86_400_000;
    expect(await st.claim('stale:x', 100, 1000, day, false)).toBe(true);
    expect(await st.claim('stale:x', 500, 1000, day, false)).toBe(false);
    expect(await st.claim('stale:x', 1101, 1000, day, false)).toBe(true);
  });

  it('claim decides on the stored state: after markSent a stale reader cannot claim the same alert again', async () => {
    const st = new PgAlertStore(db);
    const day = 86_400_000;
    expect(await st.claim('stale:y', 100, 1000, day, false)).toBe(true);
    await st.markSent('stale:y', 150);
    expect(await st.claim('stale:y', 200, 1000, day, false)).toBe(false);
    expect(await st.claim('stale:y', 150 + day, 1000, day, false)).toBe(true);
    await st.markFailed('stale:y', 5, 0, true);
    expect(await st.claim('stale:y', 150 + 3 * day, 1000, day, false)).toBe(false);
  });

  it('a retry wait is kept by the claim as well', async () => {
    const st = new PgAlertStore(db);
    await st.claim('stale:z', 0, 10, 1000, false);
    await st.markFailed('stale:z', 1, 5000, false);
    expect(await st.claim('stale:z', 4999, 10, 1000, false)).toBe(false);
    expect(await st.claim('stale:z', 5000, 10, 1000, false)).toBe(true);
  });

  it('recovery claim: only once, and never creates a row after the first sweep removed it', async () => {
    const st = new PgAlertStore(db);
    const day = 86_400_000;
    expect(await st.claim('stale:r', 0, 10, day, true)).toBe(false);
    await st.claim('stale:r', 1, 10, day, false);
    expect(await st.claim('stale:r', 2, 10, day, true)).toBe(false);
    await st.markSent('stale:r', 3);
    expect(await st.claim('stale:r', 4, 10, day, true)).toBe(true);
    await st.remove('stale:r');
    expect(await st.claim('stale:r', 100, 10, day, true)).toBe(false);
    expect((await pool.query(`select 1 from alert_state where key = 'stale:r'`)).rowCount).toBe(0);
  });

  it('two sweeps over the same table, the second with an outdated read, send one message', async () => {
    const id = await installation({ beatMinutesAgo: 60 * 60 });
    const a: string[] = [];
    const b: string[] = [];
    const opts = { sleep: async () => undefined };
    const live = await findStaleInstallations(db, 48);
    await sweepStaleLicenseAlerts(live, { enabled: true, send: async (t) => void a.push(t) }, new PgAlertStore(db), { repeatHours: 24 }, 1_000, opts);
    const outdated = Object.assign(Object.create(new PgAlertStore(db)), { list: async () => [] });
    await sweepStaleLicenseAlerts(live, { enabled: true, send: async (t) => void b.push(t) }, outdated, { repeatHours: 24 }, 2_000, opts);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(0);
    expect(id).toBeTruthy();
  });

  it('the worker job entry point sends through the real store, once, and stays quiet on the next run', async () => {
    const id = await installation({ beatMinutesAgo: 60 * 60 });
    const sent: string[] = [];
    const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
    const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
    await runStaleLicenseAlerts(db, env, ch);
    await runStaleLicenseAlerts(db, env, ch);
    expect(sent).toEqual([`Upozorenje: instalacija ${id} nije javila licencu 60 h.`]);
    expect((await pool.query(`select key from alert_state`)).rows).toEqual([{ key: `stale:${id}` }]);
  });

  it('the worker alert reads the real table: never beaten and old beat alert, fresh beat does not', async () => {
    const sent: string[] = [];
    const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
    const run = async () => sweepWorkerHeartbeatAlert(await readWorkerAge(db), ch, new PgAlertStore(db), { repeatHours: 24 }, Date.now(), { sleep: async () => undefined });
    await run();
    expect(sent).toHaveLength(1);
    await db.execute(sql`INSERT INTO worker_heartbeat (id, beat_at) VALUES ('worker', now() - interval '10 minutes')`);
    await db.execute(sql`DELETE FROM alert_state`);
    await run();
    expect(sent).toHaveLength(2);
    await db.execute(sql`UPDATE worker_heartbeat SET beat_at = now()`);
    await run();
    expect(sent[2]).toBe('Oporavljeno: worker ponovo javlja signal.');
  });

  it('the worker job entry point does nothing and queries nothing with noop', async () => {
    await installation({ beatMinutesAgo: 100 * 60 });
    await runStaleLicenseAlerts(db, {});
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });
});
