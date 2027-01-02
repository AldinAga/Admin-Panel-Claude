import { Logger } from '@nestjs/common';
import { ABANDONED_PREFIX, MemoryAlertStore } from './alert-store';
import {
  CLAIM_TTL_MS,
  DELAYED_NOTE,
  FAILED_RETRY_MS,
  JOB_FAILURE_THRESHOLD,
  jobFailedMessage,
  MAX_PER_SWEEP,
  MAX_STUCK_LISTED,
  SEND_PAUSE_MS,
  stuckOutboxOverflowMessage,
  staleLicenseMessage,
  staleLicenseRecovered,
  stuckOutboxMessage,
  stuckOutboxRecovered,
  sweepJobFailureAlerts,
  sweepStaleLicenseAlerts,
  sweepStuckOutboxAlerts,
  sweepWorkerHeartbeatAlert,
} from './alerts';
import { AlertChannel, AlertDeliveryError, NoopAlertChannel } from './telegram';

const HOUR = 3_600_000;
const cfg = { repeatHours: 24 };
const opts: { sleep?: (ms: number) => Promise<void>; tick?: () => number } ={ sleep: async () => undefined };
const row = (id: string, h = 50) => ({ id, stale_hours: h });

class FakeChannel implements AlertChannel {
  readonly enabled = true;
  sent: string[] = [];
  fail: AlertDeliveryError | Error | null = null;
  calls = 0;
  async send(text: string) {
    this.calls++;
    if (this.fail) throw this.fail;
    this.sent.push(text);
  }
}

let logs: string[];
beforeEach(() => {
  logs = [];
  for (const m of ['warn', 'error', 'log'] as const) jest.spyOn(Logger.prototype, m).mockImplementation(((msg: unknown) => { logs.push(String(msg)); }) as never);
});
afterEach(() => jest.restoreAllMocks());

const stale = (rows: ReturnType<typeof row>[], ch: AlertChannel, st: MemoryAlertStore, now: number, o = opts) => sweepStaleLicenseAlerts(rows, ch, st, cfg, now, o);

describe('stale licence alerts', () => {
  it('sends only the installation id and the reason: no client or installation name', async () => {
    const ch = new FakeChannel();
    const r = await stale([row('11111111-aaaa')], ch, new MemoryAlertStore(), 0);
    expect(r).toEqual({ status: 'ok', sent: 1, failed: 0, gaveUp: 0 });
    expect(ch.sent).toEqual(['Upozorenje: instalacija 11111111-aaaa nije javila licencu 50 h.']);
    expect(staleLicenseMessage('x', 1)).toBe('Upozorenje: instalacija x nije javila licencu 1 h.');
  });

  it('does not repeat every sweep, repeats after the interval', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await stale([row('a')], ch, st, 0);
    await stale([row('a')], ch, st, 23 * HOUR);
    expect(ch.sent).toHaveLength(1);
    await stale([row('a')], ch, st, 24 * HOUR);
    expect(ch.sent).toHaveLength(2);
  });

  it('a second process reading the same state does not repeat the alert (restart)', async () => {
    const st = new MemoryAlertStore();
    await stale([row('a')], new FakeChannel(), st, 0);
    const after = new FakeChannel();
    await stale([row('a')], after, st, HOUR);
    expect(after.sent).toHaveLength(0);
  });

  it('says "oporavljeno" once when the problem clears, and a new episode alerts at once', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await stale([row('a')], ch, st, 0);
    await stale([], ch, st, HOUR);
    await stale([], ch, st, 2 * HOUR);
    expect(ch.sent).toEqual(['Upozorenje: instalacija a nije javila licencu 50 h.', 'Oporavljeno: instalacija a ponovo javlja licencu.']);
    await stale([row('a')], ch, st, 3 * HOUR);
    expect(ch.sent).toHaveLength(3);
  });

  it('no "oporavljeno" for a problem nobody was told about', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_500');
    await stale([row('a')], ch, st, 0);
    ch.fail = null;
    await stale([], ch, st, HOUR);
    expect(ch.sent).toEqual([]);
    // The failure stays visible (not "ok") until some alert gets through.
    expect([...st.rows.keys()]).toEqual(['undelivered:stale:a']);
    expect(st.rows.get('undelivered:stale:a')).toMatchObject({ attempts: 1, nextTryAt: null });
    await stale([row('b')], ch, st, 2 * HOUR);
    expect(ch.sent).toEqual(['Upozorenje: instalacija b nije javila licencu 50 h.']);
    expect([...st.rows.keys()]).toEqual(['stale:b']);
  });

  it('a problem that never failed to send (no attempt made) is removed as before, not kept as undelivered', async () => {
    const st = new MemoryAlertStore();
    st.rows.set('stale:a', { key: 'stale:a', sentAt: null, attempts: 0, nextTryAt: null, gaveUp: false, claimedUntil: null });
    await stale([], new FakeChannel(), st, HOUR);
    expect(st.rows.size).toBe(0);
  });

  it.each([0, 1000])('clears older failures and keeps a new abandonment when the clock moves back by %i ms', async (clockRollbackMs) => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_500');
    await stale([row('old')], ch, st, 0);
    await stale([row('new')], ch, st, HOUR);
    expect(st.rows.has('undelivered:stale:old')).toBe(true);

    let clock = 2 * HOUR;
    const liveChannel: AlertChannel = {
      enabled: true,
      send: async (message) => {
        clock -= clockRollbackMs;
        ch.sent.push(message);
      },
    };
    await stale([row('live')], liveChannel, st, clock, { ...opts, tick: () => clock });
    expect(ch.sent).toEqual([staleLicenseMessage('live', 50)]);
    expect([...st.rows.keys()]).toEqual(['stale:live', 'undelivered:stale:new']);
  });

  it('a provider failure is failed, not sent; the retry waits and the log has only the code', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_500');
    expect(await stale([row('a')], ch, st, 0)).toMatchObject({ sent: 0, failed: 1 });
    expect(await stale([row('a')], ch, st, FAILED_RETRY_MS - 1)).toMatchObject({ sent: 0, failed: 0 });
    ch.fail = null;
    expect(await stale([row('a')], ch, st, FAILED_RETRY_MS)).toMatchObject({ sent: 1, failed: 0 });
    expect(logs.join('\n')).toContain('telegram_http_500');
  });

  const MIN = 60_000;
  // Fails five times (literal 5, not MAX_ATTEMPTS: the test must not move with the constant it checks); returns the time of the 5th failure.
  async function failFiveTimes(ch: FakeChannel, st: MemoryAlertStore, code = 'telegram_http_401') {
    ch.fail = new AlertDeliveryError(code);
    let now = 0;
    let last = await stale([row('a')], ch, st, now);
    for (let i = 1; i < 4; i++) {
      now += FAILED_RETRY_MS * i;
      last = await stale([row('a')], ch, st, now);
    }
    expect(last.gaveUp).toBe(0);
    now += FAILED_RETRY_MS * 4;
    last = await stale([row('a')], ch, st, now);
    expect(last.gaveUp).toBe(1);
    expect(ch.calls).toBe(5);
    return now;
  }

  it('after MAX_ATTEMPTS it logs once, makes no attempt inside the backoff window and tries again after it', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    expect(logs.filter((l) => l.includes('slower schedule'))).toHaveLength(1);
    expect(await stale([row('a')], ch, st, gave + 15 * MIN - 1)).toMatchObject({ sent: 0, failed: 0 });
    expect(ch.calls).toBe(5);
    // Still failing: the 6th attempt is made, but it is not a second give-up.
    expect(await stale([row('a')], ch, st, gave + 15 * MIN)).toMatchObject({ failed: 1, gaveUp: 0 });
    expect(ch.calls).toBe(6);
    expect(logs.filter((l) => l.includes('slower schedule'))).toHaveLength(1);
  });

  it('the backoff doubles 15, 30, 60 minutes and stops growing at ALERT_RETRY_MAX_MINUTES', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    let now = await failFiveTimes(ch, st);
    for (const wait of [15, 30, 60, 60, 60]) {
      const before = ch.calls;
      await stale([row('a')], ch, st, now + wait * MIN - 1);
      expect(ch.calls).toBe(before);
      now += wait * MIN;
      await stale([row('a')], ch, st, now);
      expect(ch.calls).toBe(before + 1);
    }
  });

  it('a smaller retryMaxMs caps the backoff lower', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    const o = { ...opts, retryMaxMs: 20 * MIN };
    await stale([row('a')], ch, st, gave + 15 * MIN, o);
    expect(ch.calls).toBe(6);
    await stale([row('a')], ch, st, gave + 15 * MIN + 20 * MIN - 1, o);
    expect(ch.calls).toBe(6);
    await stale([row('a')], ch, st, gave + 15 * MIN + 20 * MIN, o);
    expect(ch.calls).toBe(7);
  });

  it('a 429 Retry-After longer than the backoff is respected after the give-up as well', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    ch.fail = new AlertDeliveryError('telegram_http_429', 3 * HOUR);
    await stale([row('a')], ch, st, gave + 15 * MIN);
    expect(ch.calls).toBe(6);
    // Backoff alone would be 30 min; Telegram asked for 3 h.
    await stale([row('a')], ch, st, gave + 15 * MIN + 3 * HOUR - 1);
    expect(ch.calls).toBe(6);
    await stale([row('a')], ch, st, gave + 15 * MIN + 3 * HOUR);
    expect(ch.calls).toBe(7);
  });

  it('a short Retry-After does not shorten the backoff after the give-up', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    ch.fail = new AlertDeliveryError('telegram_http_429', 1000);
    await stale([row('a')], ch, st, gave + 15 * MIN);
    await stale([row('a')], ch, st, gave + 15 * MIN + 30 * MIN - 1);
    expect(ch.calls).toBe(6);
  });

  it('success after the give-up delivers once, resets the counter and sends one delayed note without ids or names', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    ch.fail = null;
    const r = await stale([row('a')], ch, st, gave + 15 * MIN);
    expect(r).toMatchObject({ sent: 1, failed: 0 });
    expect(ch.sent).toEqual([staleLicenseMessage('a', 50), DELAYED_NOTE]);
    expect(DELAYED_NOTE).toBe('Alarm kasni: isporučen sa zakašnjenjem.');
    expect(DELAYED_NOTE).not.toMatch(/\d|instalacij/);
    expect(st.rows.get('stale:a')).toMatchObject({ attempts: 0, nextTryAt: null, gaveUp: false, sentAt: gave + 15 * MIN });
    // No second note and no repeat inside the repeat interval.
    await stale([row('a')], ch, st, gave + 16 * MIN);
    await stale([row('a')], ch, st, gave + 15 * MIN + 24 * HOUR - 1);
    expect(ch.sent).toHaveLength(2);
    // The next repeat is an ordinary alert: no note.
    await stale([row('a')], ch, st, gave + 15 * MIN + 24 * HOUR);
    expect(ch.sent).toHaveLength(3);
    expect(ch.sent[2]).toBe(staleLicenseMessage('a', 50));
  });

  it('an alert delivered without ever giving up gets no delayed note', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_500');
    await stale([row('a')], ch, st, 0);
    ch.fail = null;
    await stale([row('a')], ch, st, FAILED_RETRY_MS);
    expect(ch.sent).toEqual([staleLicenseMessage('a', 50)]);
  });

  it('a failing delayed note does not undo the delivered alert or retry it', async () => {
    const st = new MemoryAlertStore();
    const gaveCh = new FakeChannel();
    const gave = await failFiveTimes(gaveCh, st);
    const sent: string[] = [];
    const ch: AlertChannel = {
      enabled: true,
      send: async (t) => {
        if (t === DELAYED_NOTE) throw new AlertDeliveryError('telegram_http_500');
        sent.push(t);
      },
    };
    expect(await stale([row('a')], ch, st, gave + 15 * MIN)).toMatchObject({ sent: 1, failed: 0 });
    expect(sent).toEqual([staleLicenseMessage('a', 50)]);
    expect(st.rows.get('stale:a')?.gaveUp).toBe(false);
  });

  it('a given-up alert whose problem clears sends no "oporavljeno" and is kept as abandoned, so the failure stays visible', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const gave = await failFiveTimes(ch, st);
    ch.fail = null;
    await stale([], ch, st, gave + 15 * MIN);
    expect(ch.sent).toEqual([]);
    // Nobody was told, so the row moves to the abandoned key instead of vanishing (it is dropped once an alert is delivered).
    expect([...st.rows.keys()]).toEqual([ABANDONED_PREFIX + 'stale:a']);
  });

  it('20 delayed alerts delivered in one sweep send 20 alerts and exactly one note', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const rows = Array.from({ length: MAX_PER_SWEEP }, (_, i) => row(`a${i}`));
    for (const r of rows) st.rows.set(`stale:${r.id}`, { key: `stale:${r.id}`, sentAt: null, attempts: 5, nextTryAt: 0, gaveUp: true, claimedUntil: null });
    const res = await stale(rows, ch, st, 1000);
    expect(res.sent).toBe(MAX_PER_SWEEP);
    expect(ch.sent).toHaveLength(MAX_PER_SWEEP + 1);
    expect(ch.sent.filter((t) => t === DELAYED_NOTE)).toHaveLength(1);
    expect(ch.sent[MAX_PER_SWEEP]).toBe(DELAYED_NOTE);
  });

  it('a recovery that failed MAX_ATTEMPTS times is retried on the backoff and delivered once, with one delayed note', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    // Problem delivered at 0, now cleared; four recovery sends have already failed.
    st.rows.set('stale:a', { key: 'stale:a', sentAt: 0, attempts: 4, nextTryAt: 0, gaveUp: false, claimedUntil: null });
    ch.fail = new AlertDeliveryError('telegram_http_500');
    expect(await stale([], ch, st, 1000)).toMatchObject({ failed: 1, gaveUp: 1 });
    expect(st.rows.get('stale:a')).toMatchObject({ gaveUp: true, attempts: 5, nextTryAt: 1000 + 15 * MIN });
    ch.fail = null;
    // Inside the backoff window nothing is sent and the row is kept.
    await stale([], ch, st, 1000 + 15 * MIN - 1);
    expect(ch.sent).toEqual([]);
    expect(st.rows.has('stale:a')).toBe(true);
    const r = await stale([], ch, st, 1000 + 15 * MIN);
    expect(r).toMatchObject({ sent: 1, failed: 0 });
    expect(ch.sent).toEqual([staleLicenseRecovered('a'), DELAYED_NOTE]);
    expect(st.rows.size).toBe(0);
    // Delivered once: a later sweep sends nothing more.
    await stale([], ch, st, 1000 + 16 * MIN);
    expect(ch.sent).toHaveLength(2);
  });

  it('waits what Telegram asked for after a 429', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_429', 3 * HOUR);
    await stale([row('a')], ch, st, 0);
    ch.fail = null;
    expect(await stale([row('a')], ch, st, 3 * HOUR - 1)).toMatchObject({ sent: 0 });
    expect(await stale([row('a')], ch, st, 3 * HOUR)).toMatchObject({ sent: 1 });
  });

  it('skips an alert another sweep is sending right now, until its claim lapses', async () => {
    const st = new MemoryAlertStore();
    await st.claim('stale:a', 0, CLAIM_TTL_MS, 24 * HOUR, false);
    const ch = new FakeChannel();
    expect(await stale([row('a')], ch, st, 1)).toMatchObject({ sent: 0 });
    expect(await stale([row('a')], ch, st, CLAIM_TTL_MS + 1)).toMatchObject({ sent: 1 });
  });

  // A sweep that read the state before another one finished must not send the same message again.
  const stale2 = (st: MemoryAlertStore) => ({ ...st, list: async () => [], claim: st.claim.bind(st), markSent: st.markSent.bind(st), markFailed: st.markFailed.bind(st), remove: st.remove.bind(st), abandon: st.abandon.bind(st), clearAbandoned: st.clearAbandoned.bind(st) });

  it('a sweep with an outdated read does not send what another sweep already sent', async () => {
    const st = new MemoryAlertStore();
    const a = new FakeChannel();
    const b = new FakeChannel();
    await stale([row('a')], a, st, 0);
    await sweepStaleLicenseAlerts([row('a')], b, stale2(st) as MemoryAlertStore, cfg, 1, opts);
    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
  });

  it('the same for "oporavljeno": the second sweep does not announce it again', async () => {
    const st = new MemoryAlertStore();
    const a = new FakeChannel();
    const b = new FakeChannel();
    await stale([row('a')], a, st, 0);
    const snapshot = { ...st.rows.get('stale:a')! };
    const outdated = { ...st, list: async () => [snapshot], claim: st.claim.bind(st), markSent: st.markSent.bind(st), markFailed: st.markFailed.bind(st), remove: st.remove.bind(st), abandon: st.abandon.bind(st), clearAbandoned: st.clearAbandoned.bind(st) };
    await stale([], a, st, HOUR);
    await sweepStaleLicenseAlerts([], b, outdated as MemoryAlertStore, cfg, HOUR + 1, opts);
    expect(a.sent).toHaveLength(2);
    expect(b.sent).toHaveLength(0);
  });

  it('does not announce "oporavljeno" for a newer episode of the same key', async () => {
    const st = new MemoryAlertStore();
    const a = new FakeChannel();
    await stale([row('a')], a, st, 0);
    const episodeOne = { ...st.rows.get('stale:a')! };
    // Another sweep ended episode one and announced a new outage in the meantime.
    st.rows.set('stale:a', { ...episodeOne, sentAt: 5 * HOUR });
    const outdated = Object.assign(Object.create(st), { list: async () => [episodeOne] });
    const b = new FakeChannel();
    await sweepStaleLicenseAlerts([], b, outdated as MemoryAlertStore, cfg, 6 * HOUR, opts);
    expect(b.sent).toEqual([]);
    expect(st.rows.get('stale:a')?.sentAt).toBe(5 * HOUR);
  });

  it('the claim lasts from the moment it is taken, not from the start of the sweep', async () => {
    const st = new MemoryAlertStore();
    let t = 1_000_000;
    const claimedUntilDuringSend: Record<string, number | null | undefined> = {};
    const ch: AlertChannel = {
      enabled: true,
      send: async (text) => {
        const key = text.includes('instalacija a ') ? 'stale:a' : 'stale:b';
        claimedUntilDuringSend[key] = st.rows.get(key)?.claimedUntil;
        t += 5 * 60_000; // a Telegram that hangs for 5 minutes
      },
    };
    await sweepStaleLicenseAlerts([row('a'), row('b')], ch, st, cfg, 0, { ...opts, tick: () => t });
    expect(claimedUntilDuringSend['stale:a']).toBe(CLAIM_TTL_MS);
    expect(claimedUntilDuringSend['stale:b']).toBe(5 * 60_000 + CLAIM_TTL_MS);
  });

  it('noop is reported as disabled and touches neither the channel nor the state', async () => {
    const st = new MemoryAlertStore();
    expect(await stale([row('a')], new NoopAlertChannel(), st, 0)).toEqual({ status: 'disabled', sent: 0, failed: 0, gaveUp: 0 });
    expect(st.rows.size).toBe(0);
  });

  it('sends at most MAX_PER_SWEEP per sweep; the rest follow on the next one', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const rows = Array.from({ length: MAX_PER_SWEEP + 5 }, (_, i) => row(`i${String(i).padStart(2, '0')}`));
    expect((await stale(rows, ch, st, 0)).sent).toBe(MAX_PER_SWEEP);
    expect((await stale(rows, ch, st, 1)).sent).toBe(5);
    expect(ch.sent).toHaveLength(MAX_PER_SWEEP + 5);
  });

  it('pauses between messages but not before the first', async () => {
    const sleeps: number[] = [];
    await stale([row('a'), row('b'), row('c')], new FakeChannel(), new MemoryAlertStore(), 0, { sleep: async (ms) => void sleeps.push(ms) });
    expect(sleeps).toEqual([SEND_PAUSE_MS, SEND_PAUSE_MS]);
  });

  it('an unexpected error text from a channel does not reach the log', async () => {
    const ch = new FakeChannel();
    ch.fail = new Error('https://api.telegram.org/botSECRET123/sendMessage refused');
    for (let i = 0; i < 5; i++) await stale([row('a')], ch, new MemoryAlertStore(), 0);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('SECRET123');
  });
});

describe('stuck outbox alerts', () => {
  const ev = (id: string, attempts = 10) => ({ id, kind: 'subscription.changed', attempts });
  const stuck = (rows: ReturnType<typeof ev>[], ch: AlertChannel, st: MemoryAlertStore, now: number) =>
    sweepStuckOutboxAlerts({ rows, total: rows.length, beyond: [] }, ch, st, cfg, now, opts);
  // What findStuckOutboxEvents returns when more than MAX_STUCK_LISTED events are stuck: the oldest listed, the rest as ids.
  const overflowing = (listed: ReturnType<typeof ev>[], beyond: string[]) => ({ rows: listed, total: listed.length + beyond.length, beyond });
  const ids = (from: number, n: number) => Array.from({ length: n }, (_, i) => `e${from + i}`);

  it('past the limit: one summary "još N zapelih", the listed ones get their own alert, nothing is called recovered', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    const listed = ids(1, MAX_STUCK_LISTED).map((i) => ev(i));
    const r = await sweepStuckOutboxAlerts(overflowing(listed, ['e11', 'e12', 'e13']), ch, st, cfg, 0, opts);
    expect(r).toMatchObject({ sent: MAX_STUCK_LISTED + 1, failed: 0 });
    expect(ch.sent.filter((m) => m.startsWith('Oporavljeno'))).toEqual([]);
    expect(ch.sent[ch.sent.length - 1]).toBe(stuckOutboxOverflowMessage(3));
    expect(ch.sent[ch.sent.length - 1]).toContain('3');
  });

  it('an event that moves past the limit is still stuck: no "oporavljeno" for it, and the summary says how many', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    // Sweep 1: e5..e14 are stuck and all listed.
    await stuck(ids(5, 10).map((i) => ev(i)), ch, st, 0);
    ch.sent.length = 0;
    // Sweep 2: older e1 became stuck too, so e14 falls past the limit (it is still stuck).
    await sweepStuckOutboxAlerts(overflowing(['e1', ...ids(5, 9)].map((i) => ev(i)), ['e14']), ch, st, cfg, HOUR, opts);
    expect(ch.sent).toEqual([stuckOutboxMessage('e1', 'subscription.changed', 10), stuckOutboxOverflowMessage(1)]);
    expect(st.rows.has('outbox:e14')).toBe(true);
    // Sweep 3: e14 really is processed (not stuck, not beyond): now it is recovered, and the summary ends.
    ch.sent.length = 0;
    await stuck(['e1', ...ids(5, 9)].map((i) => ev(i)), ch, st, 2 * HOUR);
    expect([...ch.sent].sort()).toEqual([stuckOutboxRecovered('e14'), 'Oporavljeno: nema više viška zapelih outbox događaja.'].sort());
  });

  it('sends exactly one message with only the event id, kind and attempts, keyed outbox:<id>', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    expect(await stuck([ev('e1', 10)], ch, st, 0)).toEqual({ status: 'ok', sent: 1, failed: 0, gaveUp: 0 });
    expect(ch.sent).toEqual([stuckOutboxMessage('e1', 'subscription.changed', 10)]);
    expect(ch.sent[0]).toContain('e1');
    expect(ch.sent[0]).toContain('subscription.changed');
    expect(ch.sent[0]).toContain('10');
    expect([...st.rows.keys()]).toEqual(['outbox:e1']);
  });

  it('does not repeat within repeatHours, repeats after', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await stuck([ev('e1')], ch, st, 0);
    await stuck([ev('e1', 11)], ch, st, 23 * HOUR);
    expect(ch.sent).toHaveLength(1);
    await stuck([ev('e1', 30)], ch, st, 24 * HOUR);
    expect(ch.sent).toHaveLength(2);
  });

  it('says "oporavljeno" once when the event is processed (no longer listed)', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await stuck([ev('e1')], ch, st, 0);
    await stuck([], ch, st, HOUR);
    await stuck([], ch, st, 2 * HOUR);
    expect(ch.sent).toEqual([stuckOutboxMessage('e1', 'subscription.changed', 10), stuckOutboxRecovered('e1')]);
    expect(ch.sent[1]).toMatch(/^Oporavljeno/);
    expect(st.rows.size).toBe(0);
  });

  it('a Telegram failure reuses the give-up path: retried with a wait, slower schedule after MAX_ATTEMPTS, delivered later with one note', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    ch.fail = new AlertDeliveryError('telegram_http_401');
    expect(await stuck([ev('e1')], ch, st, 0)).toMatchObject({ sent: 0, failed: 1 });
    expect(await stuck([ev('e1')], ch, st, FAILED_RETRY_MS - 1)).toMatchObject({ failed: 0 });
    let now = FAILED_RETRY_MS;
    let last = await stuck([ev('e1')], ch, st, now);
    for (let i = 3; i < 5; i++) {
      now += FAILED_RETRY_MS * i;
      last = await stuck([ev('e1')], ch, st, now);
    }
    now += FAILED_RETRY_MS * 5;
    last = await stuck([ev('e1')], ch, st, now);
    expect(last.gaveUp).toBe(1);
    ch.fail = null;
    expect(await stuck([ev('e1')], ch, st, now + 14 * 60_000)).toMatchObject({ sent: 0, failed: 0 });
    expect(await stuck([ev('e1')], ch, st, now + 15 * 60_000)).toMatchObject({ sent: 1, failed: 0 });
    expect(ch.sent).toEqual([stuckOutboxMessage('e1', 'subscription.changed', 10), DELAYED_NOTE]);
  });

  it('noop is disabled and leaves no state', async () => {
    const st = new MemoryAlertStore();
    expect((await stuck([ev('e1')], new NoopAlertChannel(), st, 0)).status).toBe('disabled');
    expect(st.rows.size).toBe(0);
  });
});

describe('worker job failure alert', () => {
  const run = (f: Record<string, number>, ch: FakeChannel, st: MemoryAlertStore, now = 0) => sweepJobFailureAlerts(new Map(Object.entries(f)), ch, st, cfg, now, opts);

  it('stays quiet below the threshold', async () => {
    const ch = new FakeChannel();
    await run({ 'invoice-delivery': JOB_FAILURE_THRESHOLD - 1 }, ch, new MemoryAlertStore());
    expect(ch.sent).toHaveLength(0);
  });

  it('alerts once per job at the threshold with the name and count only, then dedups', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run({ 'invoice-delivery': 3, 'prune-nonces': 1 }, ch, st, 0);
    await run({ 'invoice-delivery': 4 }, ch, st, HOUR);
    expect(ch.sent).toEqual([jobFailedMessage('invoice-delivery', 3)]);
    expect(ch.sent[0]).toContain('invoice-delivery');
  });

  it('says it is back once the streak is cleared, and a new streak alerts again', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run({ a: 3 }, ch, st, 0);
    await run({}, ch, st, HOUR);
    expect(ch.sent[1]).toBe('Oporavljeno: posao a u workeru ponovo uspeva.');
    await run({ a: 3 }, ch, st, 2 * HOUR);
    expect(ch.sent).toHaveLength(3);
  });

  it('noop is disabled', async () => {
    expect((await run({ a: 9 }, new NoopAlertChannel() as unknown as FakeChannel, new MemoryAlertStore())).status).toBe('disabled');
  });

  // After a restart the in-memory streak is empty even for a job that is still broken. Kills a sweep that treats
  // "not in the map" as "recovered" (the false "Oporavljeno" the orchestrator found at alerts.ts:372).
  it('a restart does not announce recovery for a job that has not succeeded since the start', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run({ a: 3 }, ch, st, 0);
    await sweepJobFailureAlerts(new Map(), ch, st, cfg, HOUR, opts, ['a']);
    expect(ch.sent).toEqual([jobFailedMessage('a', 3)]);
    expect(st.rows.has('job:a')).toBe(true);
  });

  it('says it is back once the job really succeeded after the restart', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run({ a: 3 }, ch, st, 0);
    await sweepJobFailureAlerts(new Map(), ch, st, cfg, HOUR, opts, ['a']);
    await sweepJobFailureAlerts(new Map(), ch, st, cfg, 2 * HOUR, opts, []);
    expect(ch.sent[1]).toBe('Oporavljeno: posao a u workeru ponovo uspeva.');
    expect(ch.sent).toHaveLength(2);
  });

  it('a daily job keeps its alert across restarts and fires again on a new streak', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run({ daily: 3 }, ch, st, 0);
    for (let i = 1; i <= 3; i++) await sweepJobFailureAlerts(new Map(), ch, st, cfg, i * HOUR, opts, ['daily']);
    expect(ch.sent).toHaveLength(1);
  });
});

describe('worker heartbeat alert', () => {
  const run = (age: number | null, ch: FakeChannel, st: MemoryAlertStore, now = 0) => sweepWorkerHeartbeatAlert(age, ch, st, cfg, now, opts);

  it('stays quiet while the beat is fresh (180 s is still ok)', async () => {
    const ch = new FakeChannel();
    await run(10, ch, new MemoryAlertStore());
    await run(180, ch, new MemoryAlertStore());
    expect(ch.sent).toHaveLength(0);
  });

  it('alerts once when stale (181 s) and when it never beat, then dedups', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    expect(await run(181, ch, st, 0)).toMatchObject({ sent: 1 });
    await run(400, ch, st, HOUR);
    expect(ch.sent).toEqual(['Upozorenje: worker ne javlja signal 3 min. Fakture i istek licenci se ne obrađuju.']);
    const never = new FakeChannel();
    await run(null, never, new MemoryAlertStore());
    expect(never.sent[0]).toContain('još nije javio');
  });

  it('says it is back, and a new outage alerts straight away', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    await run(500, ch, st, 0);
    await run(5, ch, st, HOUR);
    expect(ch.sent[1]).toBe('Oporavljeno: worker ponovo javlja signal.');
    await run(600, ch, st, 2 * HOUR);
    expect(ch.sent).toHaveLength(3);
  });

  it('noop is disabled', async () => {
    expect((await run(999, new NoopAlertChannel() as unknown as FakeChannel, new MemoryAlertStore())).status).toBe('disabled');
  });
});
