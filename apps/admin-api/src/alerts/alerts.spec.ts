import { Logger } from '@nestjs/common';
import type { Tx } from '../db/database.module';
import { AlertState, FAILED_RETRY_MS, sweepStaleLicenseAlerts, sweepWorkerHeartbeatAlert } from './alerts';
import { AlertChannel, AlertDeliveryError, NoopAlertChannel } from './telegram';

const HOUR = 3_600_000;
const cfg = { staleLicenseHours: 48, repeatHours: 24 };
const fakeTx = (rows: unknown[]) => ({ execute: async () => ({ rows }) }) as unknown as Tx;
const stale = (id: string, name = 'Kasa 1', client = 'Restoran Test', h = 50) => ({ id, name, client_name: client, stale_hours: h });

class FakeChannel implements AlertChannel {
  readonly enabled = true;
  sent: string[] = [];
  fail: string | null = null;
  async send(text: string) {
    if (this.fail) throw new AlertDeliveryError(this.fail);
    this.sent.push(text);
  }
}

describe('stale licence alerts', () => {
  it('sends a short Serbian message with client and installation', async () => {
    const ch = new FakeChannel();
    expect(await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, new AlertState(), cfg, 0)).toEqual({ sent: 1, failed: 0 });
    expect(ch.sent[0]).toBe('Upozorenje: instalacija „Kasa 1“ (klijent Restoran Test) nije javila licencu 50 h. Proverite vezu i uređaj.');
  });

  it('does not repeat every sweep, repeats after the interval', async () => {
    const ch = new FakeChannel();
    const st = new AlertState();
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 0);
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 23 * HOUR);
    expect(ch.sent).toHaveLength(1);
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 24 * HOUR);
    expect(ch.sent).toHaveLength(2);
  });

  it('alerts again at once when an installation recovers and goes stale anew', async () => {
    const ch = new FakeChannel();
    const st = new AlertState();
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 0);
    await sweepStaleLicenseAlerts(fakeTx([]), ch, st, cfg, HOUR);
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 2 * HOUR);
    expect(ch.sent).toHaveLength(2);
  });

  it('a provider failure is reported as failed, not sent, and retried only after the cooldown', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const ch = new FakeChannel();
    const st = new AlertState();
    ch.fail = 'telegram_http_500';
    expect(await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, 0)).toEqual({ sent: 0, failed: 1 });
    expect(await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, FAILED_RETRY_MS - 1)).toEqual({ sent: 0, failed: 0 });
    ch.fail = null;
    expect(await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, st, cfg, FAILED_RETRY_MS)).toEqual({ sent: 1, failed: 0 });
    expect(warn.mock.calls[0][0]).toContain('telegram_http_500');
    warn.mockRestore();
  });

  it('noop sends nothing and does not even query', async () => {
    let queried = false;
    const tx = { execute: async () => ((queried = true), { rows: [stale('a')] }) } as unknown as Tx;
    expect(await sweepStaleLicenseAlerts(tx, new NoopAlertChannel(), new AlertState(), cfg, 0)).toEqual({ sent: 0, failed: 0 });
    expect(queried).toBe(false);
  });

  it('an unexpected error text from a channel does not reach the log', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const ch: AlertChannel = { enabled: true, send: async () => { throw new Error('https://api.telegram.org/botSECRET123/sendMessage'); } };
    await sweepStaleLicenseAlerts(fakeTx([stale('a')]), ch, new AlertState(), cfg, 0);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET123');
    warn.mockRestore();
  });
});

describe('worker heartbeat alert', () => {
  const run = (age: number | null, ch: FakeChannel, st: AlertState, now = 0) => sweepWorkerHeartbeatAlert(fakeTx([{ age }]), ch, st, cfg, now);

  it('stays quiet while the beat is fresh (180 s is still ok)', async () => {
    const ch = new FakeChannel();
    await run(10, ch, new AlertState());
    await run(180, ch, new AlertState());
    expect(ch.sent).toHaveLength(0);
  });

  it('alerts once when stale (181 s) and when it never beat, then dedups', async () => {
    const ch = new FakeChannel();
    const st = new AlertState();
    expect(await run(181, ch, st, 0)).toEqual({ sent: 1, failed: 0 });
    await run(400, ch, st, HOUR);
    expect(ch.sent).toEqual(['Upozorenje: worker ne javlja signal 3 min. Fakture i istek licenci se ne obrađuju.']);
    const never = new FakeChannel();
    await run(null, never, new AlertState());
    expect(never.sent[0]).toContain('još nije javio');
  });
});
