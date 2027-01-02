import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { seedInstallation, seedSubscription } from '../../test/license-fixtures';
import { AlertRecord, PgAlertStore } from './alert-store';
import { findStaleInstallations, findStuckOutboxEvents, jobFailedMessage, jobRecovered, MAX_STUCK_LISTED, readWorkerAge, stuckOutboxMessage, stuckOutboxRecovered, sweepStaleLicenseAlerts, sweepWorkerHeartbeatAlert } from './alerts';
import { runJobFailureAlerts, runStaleLicenseAlerts, runStuckOutboxAlerts } from './alerts-run';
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

  it('without a heartbeat the first licence is the reference, not creation: old install with a fresh licence is fine, stale once the licence is old', async () => {
    await db.execute(sql`INSERT INTO signing_key (key_id, public_key, active_from) VALUES ('k1', 'x', now()) ON CONFLICT DO NOTHING`);
    const issue = async (id: string, hoursAgo: number) => {
      await db.execute(sql`INSERT INTO license (installation_id, revision, payload, envelope, key_id, issued_at, valid_until)
        VALUES (${id}, 1, '{}'::jsonb, '{}'::jsonb, 'k1', now() - ${hoursAgo} * interval '1 hour', now() + interval '30 days')`);
    };
    const fresh = await installation({ beatMinutesAgo: null, createdMinutesAgo: 400 * 60 });
    await issue(fresh, 47);
    const old = await installation({ beatMinutesAgo: null, createdMinutesAgo: 400 * 60 });
    await issue(old, 50);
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
    // gave_up does not block: the backoff in next_try_at_ms paces the retries.
    expect(await st.claim('stale:y', 150 + 3 * day, 1000, day, false)).toBe(true);
  });

  it('a gave_up row is claimed again once its next_try_at_ms has passed, not before (problem and recovery)', async () => {
    const st = new PgAlertStore(db);
    const day = 86_400_000;
    // Problem never delivered (sent_at NULL), failed MAX_ATTEMPTS times, next try at 5000.
    await st.claim('stale:g', 0, 10, day, false);
    await st.markFailed('stale:g', 5, 5000, true);
    expect(await st.claim('stale:g', 4999, 10, day, false)).toBe(false);
    expect(await st.claim('stale:g', 5000, 10, day, false)).toBe(true);
    // Recovery of a delivered problem that then gave up: same rule.
    await st.claim('stale:h', 0, 10, day, false);
    await st.markSent('stale:h', 1);
    await st.markFailed('stale:h', 5, 9000, true);
    expect(await st.claim('stale:h', 8999, 10, day, { sentAt: 1 })).toBe(false);
    expect(await st.claim('stale:h', 9000, 10, day, { sentAt: 1 })).toBe(true);
    expect((await pool.query(`select gave_up from alert_state where key = 'stale:h'`)).rows).toEqual([{ gave_up: true }]);
  });

  it('abandon keeps a never-delivered failure under undelivered:, and clearAbandoned drops it (and only it)', async () => {
    const st = new PgAlertStore(db);
    await st.claim('stale:q', 0, 10, 1000, false);
    await st.markFailed('stale:q', 2, 5000, false);
    await st.claim('stale:keep', 0, 10, 1000, false);
    await st.markFailed('stale:keep', 1, 5000, false);
    const [snapshot] = await st.list('stale:q');
    await st.abandon(snapshot, 100);
    const keys = async () => (await pool.query(`select key, attempts, next_try_at_ms from alert_state order by key`)).rows;
    expect(await keys()).toEqual([
      { key: 'stale:keep', attempts: 1, next_try_at_ms: '5000' },
      { key: 'undelivered:stale:q', attempts: 2, next_try_at_ms: null },
    ]);
    await st.abandon(snapshot, 100); // already moved: nothing to do
    expect((await keys()).map((r) => r.key)).toEqual(['stale:keep', 'undelivered:stale:q']);
    await st.clearAbandoned();
    expect((await keys()).map((r) => r.key)).toEqual(['stale:keep']);
  });

  it.each([false, true])('an outdated sweep preserves an alert another worker claimed or sent (sent: %s)', async (alreadySent) => {
    const sender = new PgAlertStore(db);
    const key = 'stale:racing';
    const cfg = { repeatHours: 24 };
    const opts = { sleep: async () => undefined };
    const sent: string[] = [];
    const channel: AlertChannel = { enabled: true, send: async (text) => void sent.push(text) };
    expect(await sender.claim(key, 0, 10, 1000, false)).toBe(true);
    const snapshot = await sender.list('stale:');
    // Completing an initial send changes neither retry field, so only sent_at can protect the completed row.
    expect(snapshot).toEqual([expect.objectContaining({ key, sentAt: null, attempts: 0, nextTryAt: null })]);
    const outdated = Object.assign(Object.create(new PgAlertStore(db)), { list: async () => snapshot });

    expect(await sender.claim(key, 100, 1000, 1000, false)).toBe(true);
    if (alreadySent) await sender.markSent(key, 110);
    await sweepStaleLicenseAlerts([], channel, outdated, cfg, 120, opts);
    expect(await sender.list('undelivered:')).toEqual([]);
    expect(await sender.list('stale:')).toEqual([
      expect.objectContaining({ key, sentAt: alreadySent ? 110 : null, claimedUntil: alreadySent ? null : 1100 }),
    ]);

    if (!alreadySent) await sender.markSent(key, 130);
    await sweepStaleLicenseAlerts([], channel, sender, cfg, 140, opts);
    expect(sent).toEqual(['Oporavljeno: instalacija racing ponovo javlja licencu.']);
  });

  it('a retry wait is kept by the claim as well', async () => {
    const st = new PgAlertStore(db);
    await st.claim('stale:z', 0, 10, 1000, false);
    await st.markFailed('stale:z', 1, 5000, false);
    expect(await st.claim('stale:z', 4999, 10, 1000, false)).toBe(false);
    expect(await st.claim('stale:z', 5000, 10, 1000, false)).toBe(true);
  });

  it('an outdated sweep preserves a retry recorded after its read', async () => {
    const sender = new PgAlertStore(db);
    const key = 'stale:racing';
    const cfg = { repeatHours: 24 };
    const opts = { sleep: async () => undefined };
    const sent: string[] = [];
    const channel: AlertChannel = { enabled: true, send: async (text) => void sent.push(text) };
    await sender.claim(key, 0, 10, 1000, false);
    await sender.markFailed(key, 1, 100, false);
    const snapshot = await sender.list('stale:');
    const outdated = Object.assign(Object.create(new PgAlertStore(db)), { list: async () => snapshot });

    expect(await sender.claim(key, 100, 1000, 1000, false)).toBe(true);
    await sender.markFailed(key, 2, 5000, false);
    await sweepStaleLicenseAlerts([], channel, outdated, cfg, 120, opts);

    expect(await sender.list('undelivered:')).toEqual([]);
    expect(await sender.list('stale:')).toEqual([expect.objectContaining({ key, attempts: 2, nextTryAt: 5000 })]);
    await sweepStaleLicenseAlerts([{ id: 'racing', stale_hours: 50 }], channel, sender, cfg, 4999, opts);
    expect(sent).toEqual([]);
  });

  it('recovery claim: needs a delivered problem of the same episode, one holder at a time, never creates a row', async () => {
    const st = new PgAlertStore(db);
    const day = 86_400_000;
    const rows = async () => (await pool.query(`select 1 from alert_state where key = 'stale:r'`)).rowCount;
    expect(await st.claim('stale:r', 0, 10, day, { sentAt: 3 })).toBe(false);
    expect(await rows()).toBe(0);
    // A row that exists, is due and has no claim, but whose problem was never delivered (sent_at is NULL).
    await st.claim('stale:r', 1, 10, day, false);
    await st.markFailed('stale:r', 1, 0, false);
    expect(await st.claim('stale:r', 20, 10, day, { sentAt: 3 })).toBe(false);
    await st.markSent('stale:r', 50);
    // sent_at is set, but the caller read another episode.
    expect(await st.claim('stale:r', 60, 1000, day, { sentAt: 3 })).toBe(false);
    expect(await st.claim('stale:r', 60, 1000, day, { sentAt: 50 })).toBe(true);
    // The first recovery claim is still active.
    expect(await st.claim('stale:r', 70, 1000, day, { sentAt: 50 })).toBe(false);
    await st.remove('stale:r');
    expect(await st.claim('stale:r', 100, 10, day, { sentAt: 50 })).toBe(false);
    expect(await rows()).toBe(0);
  });

  it('recovery with a stale read: no second "Oporavljeno", and none for a newer episode of the same key', async () => {
    const id = await installation({ beatMinutesAgo: 60 * 60 });
    const key = `stale:${id}`;
    const opts = { sleep: async () => undefined };
    const cfg = { repeatHours: 24 };
    const live = await findStaleInstallations(db, 48);
    const read = async () => (await new PgAlertStore(db).list('stale:')).map((r) => ({ ...r }));
    const outdated = (snapshot: AlertRecord[]) => Object.assign(Object.create(new PgAlertStore(db)), { list: async () => snapshot });
    const chan = (out: string[]): AlertChannel => ({ enabled: true, send: async (t) => void out.push(t) });
    const first: string[] = [];
    const late: string[] = [];
    const again: string[] = [];

    await sweepStaleLicenseAlerts(live, chan(first), new PgAlertStore(db), cfg, 1_000, opts);
    const episodeOne = await read();
    expect(episodeOne).toHaveLength(1);
    await sweepStaleLicenseAlerts([], chan(first), new PgAlertStore(db), cfg, 2_000, opts);
    expect(first).toEqual([`Upozorenje: instalacija ${id} nije javila licencu 60 h.`, `Oporavljeno: instalacija ${id} ponovo javlja licencu.`]);

    // Read taken before the first recovery: the row is gone, so a second announcement must not happen.
    await sweepStaleLicenseAlerts([], chan(late), outdated(episodeOne), cfg, 3_000, opts);
    expect(late).toEqual([]);

    // New outage announced; a sweep still holding the episode-one read must not announce its recovery.
    await sweepStaleLicenseAlerts(live, chan(again), new PgAlertStore(db), cfg, 4_000, opts);
    await sweepStaleLicenseAlerts([], chan(late), outdated(episodeOne), cfg, 5_000, opts);
    expect(late).toEqual([]);
    expect((await pool.query(`select key, sent_at_ms::text as s from alert_state`)).rows).toEqual([{ key, s: '4000' }]);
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
    expect(a).toEqual([`Upozorenje: instalacija ${id} nije javila licencu 60 h.`]);
  });

  it('the worker job entry point sends through the real store, once, and stays quiet on the next run', async () => {
    const id = await installation({ beatMinutesAgo: 60 * 60 });
    const sent: string[] = [];
    const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
    const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
    await runStaleLicenseAlerts(db, env, { channel: ch });
    await runStaleLicenseAlerts(db, env, { channel: ch });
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

  describe('stuck outbox events', () => {
    const event = async (attempts: number, processed = false) => {
      const { rows } = await db.execute<{ id: string }>(sql`
        INSERT INTO outbox_event (kind, payload, attempts, last_error, processed_at)
        VALUES ('subscription.changed', '{}'::jsonb, ${attempts}, 'last_error SECRETTEXT', ${processed ? sql`now()` : null})
        RETURNING id`);
      return rows[0].id;
    };
    const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' };
    const capture = () => {
      const sent: string[] = [];
      const ch: AlertChannel = { enabled: true, send: async (t) => void sent.push(t) };
      return { sent, ch };
    };

    it('9 attempts is not stuck, 10 is; processed events and other thresholds are respected', async () => {
      await event(9);
      const ten = await event(10);
      await event(50, true);
      expect((await findStuckOutboxEvents(db, 10)).rows.map((r) => r.id)).toEqual([ten]);
      expect(await findStuckOutboxEvents(db, 11)).toEqual({ rows: [], total: 0, beyond: [] });
      expect((await findStuckOutboxEvents(db, 3)).rows).toHaveLength(2);
    });

    it('lists the oldest MAX_STUCK_LISTED, and reports the count and ids of the rest', async () => {
      const made: string[] = [];
      for (let i = 0; i < MAX_STUCK_LISTED + 3; i++) made.push(await event(10));
      const found = await findStuckOutboxEvents(db, 10);
      expect(found.rows.map((r) => r.id)).toEqual(made.slice(0, MAX_STUCK_LISTED));
      expect(found.beyond).toEqual(made.slice(MAX_STUCK_LISTED));
      expect(found.total).toBe(MAX_STUCK_LISTED + 3);
      // Exactly at the limit there is no overflow.
      await db.execute(sql`UPDATE outbox_event SET processed_at = now() WHERE id IN (${sql.join(made.slice(MAX_STUCK_LISTED).map((i) => sql`${i}`), sql`, `)})`);
      expect(await findStuckOutboxEvents(db, 10)).toMatchObject({ total: MAX_STUCK_LISTED, beyond: [] });
    });

    it('the job sends nothing at 9 attempts and exactly one message at 10, none on the next run', async () => {
      const { sent, ch } = capture();
      await event(9);
      await runStuckOutboxAlerts(db, env, { channel: ch });
      expect(sent).toEqual([]);
      const id = await event(10);
      await runStuckOutboxAlerts(db, env, { channel: ch });
      await runStuckOutboxAlerts(db, env, { channel: ch });
      expect(sent).toEqual([stuckOutboxMessage(id, 'subscription.changed', 10)]);
      expect(sent[0]).not.toContain('SECRETTEXT');
      expect((await pool.query(`select key from alert_state`)).rows).toEqual([{ key: `outbox:${id}` }]);
    });

    it('STUCK_OUTBOX_AFTER_ATTEMPTS moves the threshold', async () => {
      const { sent, ch } = capture();
      await event(5);
      await runStuckOutboxAlerts(db, { ...env, STUCK_OUTBOX_AFTER_ATTEMPTS: '5' }, { channel: ch });
      expect(sent).toHaveLength(1);
    });

    it('sends one "Oporavljeno" after the event is processed, and a bad threshold stops the job', async () => {
      const { sent, ch } = capture();
      const id = await event(12);
      await runStuckOutboxAlerts(db, env, { channel: ch });
      await db.execute(sql`UPDATE outbox_event SET processed_at = now() WHERE id = ${id}`);
      await runStuckOutboxAlerts(db, env, { channel: ch });
      await runStuckOutboxAlerts(db, env, { channel: ch });
      expect(sent).toEqual([stuckOutboxMessage(id, 'subscription.changed', 12), stuckOutboxRecovered(id)]);
      expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
      await expect(runStuckOutboxAlerts(db, { ...env, STUCK_OUTBOX_AFTER_ATTEMPTS: '2' }, { channel: ch })).rejects.toThrow('STUCK_OUTBOX_AFTER_ATTEMPTS');
    });

    // Mutant: runJobFailureAlerts drops the unconfirmed list, so a restart (empty streak) announces a false "Oporavljeno".
    it('job failure alert: an unconfirmed job keeps its state after a restart and recovers only once it succeeded', async () => {
      const { sent, ch } = capture();
      await runJobFailureAlerts(db, env, new Map([['invoice-reminders', 3]]), [], { channel: ch });
      expect(sent).toEqual([jobFailedMessage('invoice-reminders', 3)]);
      await runJobFailureAlerts(db, env, new Map(), ['invoice-reminders'], { channel: ch });
      expect(sent).toHaveLength(1);
      expect((await pool.query(`select key from alert_state`)).rows).toEqual([{ key: 'job:invoice-reminders' }]);
      await runJobFailureAlerts(db, env, new Map(), [], { channel: ch });
      expect(sent).toEqual([jobFailedMessage('invoice-reminders', 3), jobRecovered('job:invoice-reminders')]);
    });

    it('noop sends nothing and writes no state', async () => {
      await event(20);
      await runStuckOutboxAlerts(db, {});
      expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
    });
  });

  it('the worker job entry point does nothing and queries nothing with noop', async () => {
    await installation({ beatMinutesAgo: 100 * 60 });
    await runStaleLicenseAlerts(db, {});
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });
});
