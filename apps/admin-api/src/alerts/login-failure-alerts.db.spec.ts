import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { MemoryAlertStore, PgAlertStore } from './alert-store';
import { findLoginFailures, loginFailuresMessage, loginFailuresRecovered, sweepLoginFailureAlerts } from './alerts';
import { runLoginFailureAlerts } from './alerts-run';
import { TelegramAlertChannel } from './telegram';

const TOKEN = 'CANARY-login-token-0003';
const HOUR = 3_600_000;
const noSleep = async () => undefined;
const cfg = { repeatHours: 24, loginFailuresThreshold: 10, loginFailuresWindowMinutes: 15 };

describe('login failure alerts (real Postgres, fake Telegram server)', () => {
  let pool: Pool;
  let db: Db;
  let server: Server;
  let base: string;
  let bodies: string[];

  beforeAll(async () => {
    Logger.overrideLogger(false);
    ({ pool, db } = await setupTestDb());
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        bodies.push((JSON.parse(raw) as { text: string }).text);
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
  const env = { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '1' };

  // n rows of `action`, `minutesAgo` old, spread over `addresses` addresses.
  async function seed(n: number, minutesAgo: number, opts: { action?: string; addresses?: number; entityId?: string | null } = {}) {
    for (let i = 0; i < n; i++) {
      await db.execute(sql`INSERT INTO audit_event (actor_type, action, entity_type, entity_id, after, ip, created_at)
        VALUES ('system', ${opts.action ?? 'operator.login_failed'}, 'operator', ${opts.entityId ?? null}, '{"reason":"bad_password"}'::jsonb,
          ${`203.0.113.${(i % (opts.addresses ?? 1)) + 1}`}, now() - ${minutesAgo} * interval '1 minute')`);
    }
  }
  const sweep = async (at: number, over: Partial<typeof cfg> = {}, store = new PgAlertStore(db)) =>
    sweepLoginFailureAlerts(await findLoginFailures(db, 15), channel(), store, { ...cfg, ...over }, at, { sleep: noSleep });

  // Mutant: counting every audit row (or login_throttled / operator.login too) raises the count here.
  it('counts only operator.login_failed rows inside the window, and the distinct addresses', async () => {
    await seed(4, 1, { addresses: 2 });
    await seed(1, 14);
    await seed(3, 16);
    await seed(2, 1, { action: 'operator.login_throttled' });
    await seed(2, 1, { action: 'operator.login' });
    expect(await findLoginFailures(db, 15)).toEqual({ failures: 5, addresses: 2 });
    expect(await findLoginFailures(db, 20)).toEqual({ failures: 8, addresses: 2 });
    expect(await findLoginFailures(db, 1)).toEqual({ failures: 0, addresses: 0 });
  });

  it('is empty on an empty audit table', async () => {
    expect(await findLoginFailures(db, 15)).toEqual({ failures: 0, addresses: 0 });
  });

  // Mutant: `>=` turned into `>` sends nothing at exactly the threshold; dropping the check sends below it.
  it('one below the threshold sends nothing, exactly at the threshold sends one message', async () => {
    await seed(9, 2);
    await sweep(1_000);
    expect(bodies).toHaveLength(0);
    await seed(1, 2);
    await sweep(2_000);
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1)]);
  });

  // Mutant: adding the operator email, the id or the address to the text puts a canary here.
  it('the message holds only counts: no e-mail, operator id, address, reason or token', async () => {
    await seed(10, 3, { addresses: 4, entityId: 'f3b1c0de-0000-4000-8000-000000000001' });
    await sweep(1_000);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toBe('Upozorenje: 10 neuspelih prijava operatera u poslednjih 15 min, sa 4 razl. adresa. Detalji su u dnevniku revizije (operator.login_failed).');
    expect(bodies[0]).not.toMatch(/@|203\.0\.113|f3b1c0de|bad_password|CANARY/);
  });

  // Mutant: a repeat window of 0 sends every minute.
  it('does not repeat inside ALERT_REPEAT_HOURS and repeats once it has passed while the condition lasts', async () => {
    await seed(12, 2);
    const store = new PgAlertStore(db);
    await sweep(1_000, {}, store);
    await sweep(1_000 + 23 * HOUR, {}, store);
    expect(bodies).toHaveLength(1);
    await sweep(1_000 + 24 * HOUR, {}, store);
    expect(bodies).toHaveLength(2);
    expect((await pool.query(`select key from alert_state`)).rows).toEqual([{ key: 'login:failures' }]);
  });

  it('announces recovery once when the count drops below the threshold, then clears its state', async () => {
    await seed(10, 2);
    const store = new PgAlertStore(db);
    await sweep(1_000, {}, store);
    // The same sweep with a lower count: what the next minutes look like once the old rows leave the window.
    const done = await sweepLoginFailureAlerts({ failures: 3, addresses: 1 }, channel(), store, cfg, 2_000, { sleep: noSleep });
    expect(done.sent).toBe(1);
    await sweepLoginFailureAlerts({ failures: 3, addresses: 1 }, channel(), store, cfg, 3_000, { sleep: noSleep });
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1), loginFailuresRecovered()]);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });

  it('a count that never reached the threshold leaves no state and no recovery message', async () => {
    const store = new MemoryAlertStore();
    await sweepLoginFailureAlerts({ failures: 9, addresses: 3 }, channel(), store, cfg, 1_000, { sleep: noSleep });
    await sweepLoginFailureAlerts({ failures: 0, addresses: 0 }, channel(), store, cfg, 2_000, { sleep: noSleep });
    expect(bodies).toHaveLength(0);
  });

  // Mutant: hard-coding 10 / 15 in the runner ignores the environment.
  it('the worker entry point reads the threshold and the window from the environment', async () => {
    await seed(3, 10);
    await runLoginFailureAlerts(db, env, channel());
    expect(bodies).toHaveLength(0);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3' }, channel());
    expect(bodies).toEqual([loginFailuresMessage(3, 15, 1)]);
  });

  it('a narrower window ignores older rows, a wider one counts them', async () => {
    await seed(3, 10);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '5' }, channel());
    expect(bodies).toHaveLength(0);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '30' }, channel());
    expect(bodies).toEqual([loginFailuresMessage(3, 30, 1)]);
  });

  it('out-of-bounds settings stop the entry point instead of falling back', async () => {
    await expect(runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '0' }, channel())).rejects.toThrow('ALERT_LOGIN_FAILURES_THRESHOLD');
    await expect(runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '1441' }, channel())).rejects.toThrow('ALERT_LOGIN_FAILURES_WINDOW_MINUTES');
  });

  it('with the noop provider nothing is read or sent', async () => {
    await seed(20, 1);
    await runLoginFailureAlerts(db, {});
    expect(bodies).toHaveLength(0);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });
});
