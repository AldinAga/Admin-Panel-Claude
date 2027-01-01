import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import type { Db } from '../db/database.module';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { MemoryAlertStore, PgAlertStore } from './alert-store';
import { LOGIN_EMAIL_LIMIT } from '../operators/login-throttle';
import { effectiveLoginThreshold, findLoginFailures, loginFailuresMessage, loginFailuresRecovered, sweepLoginFailureAlerts } from './alerts';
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
  async function seed(n: number, minutesAgo: number, opts: { action?: string; addresses?: number; entityId?: string | null; after?: object } = {}) {
    for (let i = 0; i < n; i++) {
      await db.execute(sql`INSERT INTO audit_event (actor_type, action, entity_type, entity_id, after, ip, created_at)
        VALUES ('system', ${opts.action ?? 'operator.login_failed'}, 'operator', ${opts.entityId ?? null}, ${JSON.stringify(opts.after ?? { reason: 'bad_password' })}::jsonb,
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
    // Throttled rows are counted apart; their address (203.0.113.1) is not a failure address.
    expect(await findLoginFailures(db, 15)).toEqual({ failures: 5, throttled: 2, addresses: 2 });
    expect(await findLoginFailures(db, 20)).toEqual({ failures: 8, throttled: 2, addresses: 2 });
    // Failures follow the window; a throttled row is looked up for the whole block duration (15 min), so it still counts here.
    expect(await findLoginFailures(db, 1)).toEqual({ failures: 0, throttled: 2, addresses: 0 });
  });

  it('is empty on an empty audit table', async () => {
    expect(await findLoginFailures(db, 15)).toEqual({ failures: 0, throttled: 0, addresses: 0 });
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
    const done = await sweepLoginFailureAlerts({ failures: 3, throttled: 0, addresses: 1 }, channel(), store, cfg, 2_000, { sleep: noSleep });
    expect(done.sent).toBe(1);
    await sweepLoginFailureAlerts({ failures: 3, throttled: 0, addresses: 1 }, channel(), store, cfg, 3_000, { sleep: noSleep });
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1), loginFailuresRecovered()]);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });

  it('a count that never reached the threshold leaves no state and no recovery message', async () => {
    const store = new MemoryAlertStore();
    await sweepLoginFailureAlerts({ failures: 9, throttled: 0, addresses: 3 }, channel(), store, cfg, 1_000, { sleep: noSleep });
    await sweepLoginFailureAlerts({ failures: 0, throttled: 0, addresses: 0 }, channel(), store, cfg, 2_000, { sleep: noSleep });
    expect(bodies).toHaveLength(0);
    expect(store.rows.size).toBe(0);
  });

  // Mutant: dropping the cap sends nothing here (10 failures < 50); the per-account throttle blocks at 10 failures.
  it('an attack on one account alerts even when the configured threshold is above the per-account throttle limit', async () => {
    expect(effectiveLoginThreshold(50)).toBe(LOGIN_EMAIL_LIMIT);
    expect(effectiveLoginThreshold(3)).toBe(3);
    await seed(LOGIN_EMAIL_LIMIT, 2);
    await seed(1, 1, { action: 'operator.login_throttled' });
    await sweep(1_000, { loginFailuresThreshold: 50 });
    expect(bodies).toEqual([loginFailuresMessage(LOGIN_EMAIL_LIMIT, 15, 1)]);
  });

  // Mutant: recovering on failures alone sends "Oporavljeno" while 429s still go on.
  it('no recovery while a throttled row is in the window, one recovery once the window is clean', async () => {
    const store = new PgAlertStore(db);
    const run = (at: number, failures: number, throttled: number) => sweepLoginFailureAlerts({ failures, throttled, addresses: 1 }, channel(), store, cfg, at, { sleep: noSleep });
    await run(1_000, 10, 1);
    await run(2_000, 0, 1);
    await run(3_000, 2, 1);
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1)]);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(1);
    await run(4_000, 0, 0);
    await run(5_000, 0, 0);
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1), loginFailuresRecovered()]);
  });

  // The throttle keeps answering 429 for its whole block (LOGIN_EMAIL_TTL_MS = 15 min after the one throttled row), longer than a
  // short alert window. Mutants: looking the throttled rows up over the window only makes the second sweep send "Oporavljeno"
  // while the block lasts; dropping the max() (a lookback that never ends) leaves the third sweep without a recovery.
  it('with a 5 minute window, no recovery while the throttle block lasts, one recovery after it ended', async () => {
    const short = { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '10', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '5' };
    const block = { limit: LOGIN_EMAIL_LIMIT, windowSeconds: 900 };
    // audit_event is append-only (no UPDATE), so time passing is a TRUNCATE and the rows seeded again, older. alert_state stays.
    const rows = async (failedAgo: number, throttledAgo: number) => {
      await pool.query('TRUNCATE audit_event');
      await seed(10, failedAgo);
      await seed(1, throttledAgo, { action: 'operator.login_throttled', after: block });
    };
    await rows(2, 1);
    await runLoginFailureAlerts(db, short, { channel: channel() });
    expect(bodies).toEqual([loginFailuresMessage(10, 5, 1)]);
    // 8 and 7 minutes old: out of the 5 minute window, the block (15 min) is still on.
    await rows(8, 7);
    await runLoginFailureAlerts(db, short, { channel: channel() });
    await runLoginFailureAlerts(db, short, { channel: channel() });
    expect(bodies).toEqual([loginFailuresMessage(10, 5, 1)]);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(1);
    // 14 minutes: still blocked.
    await rows(15, 14);
    await runLoginFailureAlerts(db, short, { channel: channel() });
    expect(bodies).toHaveLength(1);
    // 16 minutes: the block is over, nothing is held any more.
    await rows(17, 16);
    await runLoginFailureAlerts(db, short, { channel: channel() });
    await runLoginFailureAlerts(db, short, { channel: channel() });
    expect(bodies).toEqual([loginFailuresMessage(10, 5, 1), loginFailuresRecovered()]);
    expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
  });

  // A per-address block lasts 60 s: its row (windowSeconds 60) holds only that long (plus a short reserve), not the 15 min of an account block.
  // Mutant: a flat 15 minute look-back counts the 3 minute old address row and holds the alert.
  it('an address throttle row stops counting after its own 60 second block, an account row does not', async () => {
    await seed(1, 3, { action: 'operator.login_throttled', after: { limit: 5, windowSeconds: 60 } });
    expect(await findLoginFailures(db, 1)).toEqual({ failures: 0, throttled: 0, addresses: 0 });
    await seed(1, 3, { action: 'operator.login_throttled', after: { limit: LOGIN_EMAIL_LIMIT, windowSeconds: 900 } });
    expect(await findLoginFailures(db, 1)).toEqual({ failures: 0, throttled: 1, addresses: 0 });
    // The configured window still wins when it is longer than the block.
    expect(await findLoginFailures(db, 5)).toEqual({ failures: 0, throttled: 2, addresses: 0 });
  });

  // Mutant: recovering as soon as the count is below the threshold gives alert/recovery pairs around 9/10.
  it('a count oscillating around the threshold gives one alert and no recovery; recovery needs the lower mark', async () => {
    const store = new PgAlertStore(db);
    const run = (at: number, failures: number) => sweepLoginFailureAlerts({ failures, throttled: 0, addresses: 1 }, channel(), store, cfg, at, { sleep: noSleep });
    for (const [i, n] of [10, 9, 10, 9, 10, 5].entries()) await run(1_000 + i * 60_000, n);
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1)]);
    await run(1_000 + 6 * 60_000, 4);
    await run(1_000 + 7 * 60_000, 4);
    expect(bodies).toEqual([loginFailuresMessage(10, 15, 1), loginFailuresRecovered()]);
    // The 10 inside ALERT_REPEAT_HOURS of the first alert did not repeat it; a new episode after the recovery alerts again.
    await run(1_000 + 8 * 60_000, 10);
    expect(bodies).toHaveLength(3);
  });

  // Mutant: hard-coding 10 / 15 in the runner ignores the environment.
  it('the worker entry point reads the threshold and the window from the environment', async () => {
    await seed(3, 10);
    await runLoginFailureAlerts(db, env, { channel: channel() });
    expect(bodies).toHaveLength(0);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3' }, { channel: channel() });
    expect(bodies).toEqual([loginFailuresMessage(3, 15, 1)]);
  });

  it('a narrower window ignores older rows, a wider one counts them', async () => {
    await seed(3, 10);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '5' }, { channel: channel() });
    expect(bodies).toHaveLength(0);
    await runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '3', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '30' }, { channel: channel() });
    expect(bodies).toEqual([loginFailuresMessage(3, 30, 1)]);
  });

  it('out-of-bounds settings stop the entry point instead of falling back', async () => {
    await expect(runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_THRESHOLD: '0' }, { channel: channel() })).rejects.toThrow('ALERT_LOGIN_FAILURES_THRESHOLD');
    await expect(runLoginFailureAlerts(db, { ...env, ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '1441' }, { channel: channel() })).rejects.toThrow('ALERT_LOGIN_FAILURES_WINDOW_MINUTES');
  });

  // Mutants: removing `if (!channel.enabled) return;` from the runner reads the audit table; removing the one in sweep()
  // claims a state row and calls send. Each is caught by its own assertion below (the guards back each other up otherwise).
  describe('with a disabled (noop) channel', () => {
    const disabled = () => ({ enabled: false as const, send: jest.fn(async () => undefined) });

    it('the worker entry point reads nothing, sends nothing and writes no state', async () => {
      await seed(20, 1);
      const ch = disabled();
      const exec = jest.spyOn(db, 'execute');
      try {
        await runLoginFailureAlerts(db, {}, { channel: ch });
        expect(exec).not.toHaveBeenCalled();
      } finally {
        exec.mockRestore();
      }
      expect(ch.send).not.toHaveBeenCalled();
      expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
    });

    it('the sweep itself creates or changes no alert_state row and attempts no send', async () => {
      const store = new PgAlertStore(db);
      const ch = disabled();
      // No row yet: a live count must not create one.
      const res = await sweepLoginFailureAlerts({ failures: 20, throttled: 2, addresses: 3 }, ch, store, cfg, 1_000, { sleep: noSleep });
      expect(res).toEqual({ status: 'disabled', sent: 0, failed: 0, gaveUp: 0 });
      expect((await pool.query(`select 1 from alert_state`)).rowCount).toBe(0);
      // An existing row (alert already sent) must not be recovered, removed or marked failed.
      await sweepLoginFailureAlerts({ failures: 10, throttled: 0, addresses: 1 }, channel(), store, cfg, 2_000, { sleep: noSleep });
      const before = (await pool.query(`select * from alert_state order by key`)).rows;
      expect(before).toHaveLength(1);
      await sweepLoginFailureAlerts({ failures: 0, throttled: 0, addresses: 0 }, ch, store, cfg, 3_000, { sleep: noSleep });
      expect(ch.send).not.toHaveBeenCalled();
      expect((await pool.query(`select * from alert_state order by key`)).rows).toEqual(before);
    });
  });
});
