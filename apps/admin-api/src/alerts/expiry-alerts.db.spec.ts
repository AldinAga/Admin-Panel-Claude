import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { seedSubscription } from '../../test/license-fixtures';
import { MemoryAlertStore, PgAlertStore } from './alert-store';
import { findExpiringSubscriptions, sweepExpiringSubscriptionAlerts } from './alerts';
import { runExpiryAlerts } from './alerts-run';
import { TelegramAlertChannel } from './telegram';

const TOKEN = 'CANARY-expiry-token-0002';
const DAY = 86_400_000;
const noSleep = async () => undefined;

describe('expiring subscription alerts (real Postgres, fake Telegram server)', () => {
  let pool: Pool;
  let db: Db;
  let server: Server;
  let base: string;
  let bodies: { path: string; text: string }[];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        bodies.push({ path: req.url ?? '', text: (JSON.parse(raw) as { text: string }).text });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await pool.end();
  });
  beforeEach(async () => {
    bodies = [];
    await resetDb(db);
  });

  const channel = () => new TelegramAlertChannel({ token: TOKEN, chatId: '1', baseUrl: base, sleep: noSleep });
  const sub = async (inDays: number, status = 'active') => (await seedSubscription(db, { now: new Date(), periodEndInDays: inDays, status })).subscriptionId;
  const ids = async (days = 7) => (await findExpiringSubscriptions(db, days)).map((r) => r.id);
  const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '1' };

  // Mutant: `<=` turned into `<` on the upper bound, or the lower bound dropped, changes one of these lists.
  it('picks trial and active subscriptions ending within the threshold, and only those', async () => {
    const six = await sub(6);
    const trial = await sub(3, 'trial');
    await sub(8);
    await sub(-1);
    await sub(3, 'past_due');
    await sub(3, 'cancelled');
    const cancelDue = await sub(3);
    await db.execute(sql`UPDATE subscription SET cancel_at = now() - interval '1 hour' WHERE id = ${cancelDue}`);
    expect((await ids()).sort()).toEqual([six, trial].sort());
    expect(await ids(2)).toEqual([]);
    expect(await ids(10)).toHaveLength(3);
  });

  it('reports product, id, end date and days left', async () => {
    const id = await sub(3);
    const [row] = await findExpiringSubscriptions(db, 7);
    expect(row).toMatchObject({ id, product_name: 'Proizvod', days_left: 3 });
    expect(row.end_date).toBe(new Date(Date.now() + 3 * DAY).toISOString().slice(0, 10));
  });

  // Mutant: repeat window of 24 h (the stale-licence default) sends again on day 2 and fails the second expectation.
  it('sends once per period through the real HTTP channel; no repeat days later; no token, client name or e-mail in the text', async () => {
    const id = await sub(3);
    const ch = channel();
    const store = new PgAlertStore(db);
    await sweepExpiringSubscriptionAlerts(await findExpiringSubscriptions(db, 7), ch, store, 1_000, { sleep: noSleep });
    await sweepExpiringSubscriptionAlerts(await findExpiringSubscriptions(db, 7), ch, store, 1_000 + 40 * DAY, { sleep: noSleep });
    expect(bodies).toHaveLength(1);
    expect(bodies[0].path).toBe(`/bot${TOKEN}/sendMessage`);
    expect(bodies[0].text).toContain(`pretplata ${id} (Proizvod) ističe `);
    expect(bodies[0].text).toContain('za 3 d.');
    expect(bodies[0].text).not.toMatch(/Klijent|@|CANARY/);
  });

  // Mutant: a recovery text for a lapsed period would put a second message here.
  it('a renewed period is announced again, a lapsed one is dropped without any message', async () => {
    const id = await sub(3);
    const store = new PgAlertStore(db);
    const sweep = async (at: number) => sweepExpiringSubscriptionAlerts(await findExpiringSubscriptions(db, 7), channel(), store, at, { sleep: noSleep });
    await sweep(1_000);
    await db.execute(sql`UPDATE subscription SET current_period_end = now() + interval '30 days' WHERE id = ${id}`);
    await sweep(2_000);
    expect(bodies).toHaveLength(1);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
    await db.execute(sql`UPDATE subscription SET current_period_end = now() + interval '2 days' WHERE id = ${id}`);
    await sweep(3_000);
    expect(bodies).toHaveLength(2);
    await db.execute(sql`UPDATE subscription SET status = 'past_due', current_period_end = now() - interval '1 hour' WHERE id = ${id}`);
    await sweep(4_000);
    expect(bodies).toHaveLength(2);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });

  it('the worker entry point reads ALERT_EXPIRY_DAYS: a wider window finds more', async () => {
    await sub(20);
    await runExpiryAlerts(db, env, { channel: channel() });
    expect(bodies).toHaveLength(0);
    await runExpiryAlerts(db, { ...env, ALERT_EXPIRY_DAYS: '30' }, { channel: channel() });
    expect(bodies).toHaveLength(1);
    await runExpiryAlerts(db, { ...env, ALERT_EXPIRY_DAYS: '30' }, { channel: channel() });
    expect(bodies).toHaveLength(1);
  });

  it('sweeping with an in-memory store gives the same one-per-period answer', async () => {
    const rows = [{ id: 'a', product_name: 'P', end_date: '2027-01-01', end_epoch: '100', days_left: 2 }];
    const st = new MemoryAlertStore();
    await sweepExpiringSubscriptionAlerts(rows, channel(), st, 0, { sleep: noSleep });
    await sweepExpiringSubscriptionAlerts(rows, channel(), st, 30 * DAY, { sleep: noSleep });
    expect(bodies).toHaveLength(1);
  });
});
