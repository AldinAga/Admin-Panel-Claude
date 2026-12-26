import { Logger } from '@nestjs/common';
import { MemoryAlertStore } from './alert-store';
import { backupRecovered, backupStaleMessage, sweepBackupAlert } from './alerts';
import { BACKUP_STALE_AFTER_HOURS, backupStaleAfterHours, readBackupStatus } from './backup-status';
import { AlertChannel, NoopAlertChannel } from './telegram';

const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-27T12:00:00Z');
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString().replace(/\.\d{3}Z$/, 'Z');
const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ BACKUP_STATUS_FILE: '/run/backup-status/last-success.json', ...extra });
const file = (content: string) => async () => content;
const missing = async (): Promise<string> => {
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
};

describe('readBackupStatus', () => {
  it('is off without BACKUP_STATUS_FILE: never stale, so nothing is shown or alerted', async () => {
    expect(await readBackupStatus({}, NOW, missing)).toEqual({ configured: false, lastSuccessAt: null, ageHours: null, stale: false, staleAfterHours: 26 });
    expect((await readBackupStatus({ BACKUP_STATUS_FILE: '  ' }, NOW, missing)).configured).toBe(false);
  });

  it('is fresh at 25.9 h and at the limit, stale just past 26 h', async () => {
    const s = (h: number) => readBackupStatus(env(), NOW, file(JSON.stringify({ lastSuccessAt: at(h) })));
    expect(await s(3)).toMatchObject({ configured: true, stale: false, ageHours: 3, lastSuccessAt: at(3).replace('Z', '.000Z') });
    expect((await s(26)).stale).toBe(false);
    expect(await s(26.01)).toMatchObject({ stale: true, ageHours: 26 });
    expect((await s(30)).stale).toBe(true);
  });

  it('treats a missing, empty, malformed or wrong-shaped file as "no status" (stale)', async () => {
    for (const read of [missing, file(''), file('not json'), file('null'), file('{}'), file('{"lastSuccessAt":123}'), file('{"lastSuccessAt":"yesterday"}'), file('{"lastSuccessAt":"2026-12-27 10:00:00"}')]) {
      expect(await readBackupStatus(env(), NOW, read)).toEqual({ configured: true, lastSuccessAt: null, ageHours: null, stale: true, staleAfterHours: 26 });
    }
  });

  it('does not trust a stamp from the future (clock fault), but tolerates a few minutes of skew', async () => {
    expect((await readBackupStatus(env(), NOW, file(JSON.stringify({ lastSuccessAt: at(-1) })))).stale).toBe(true);
    expect(await readBackupStatus(env(), NOW, file(JSON.stringify({ lastSuccessAt: new Date(NOW + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z') })))).toMatchObject({ stale: false, ageHours: 0 });
  });

  it('honours BACKUP_STALE_AFTER_HOURS and falls back to 26 on a bad value', async () => {
    const read = file(JSON.stringify({ lastSuccessAt: at(10) }));
    expect((await readBackupStatus(env({ BACKUP_STALE_AFTER_HOURS: '8' }), NOW, read)).stale).toBe(true);
    expect(backupStaleAfterHours({ BACKUP_STALE_AFTER_HOURS: '8' })).toBe(8);
    for (const bad of ['', 'abc', '0', '-3', '1.5', '999']) expect(backupStaleAfterHours({ BACKUP_STALE_AFTER_HOURS: bad })).toBe(BACKUP_STALE_AFTER_HOURS);
    expect(backupStaleAfterHours({})).toBe(26);
  });
});

class FakeChannel implements AlertChannel {
  readonly enabled = true;
  sent: string[] = [];
  async send(text: string) {
    this.sent.push(text);
  }
}

describe('backup age alert', () => {
  const cfg = { repeatHours: 24 };
  const opts = { sleep: async () => undefined };
  const status = (hoursAgo: number | null) =>
    readBackupStatus(env(), NOW, hoursAgo === null ? missing : file(JSON.stringify({ lastSuccessAt: at(hoursAgo) })));
  const run = async (hoursAgo: number | null, ch: AlertChannel, st: MemoryAlertStore, now = NOW) => sweepBackupAlert(await status(hoursAgo), ch, st, cfg, now, opts);

  beforeEach(() => {
    for (const m of ['warn', 'error', 'log'] as const) jest.spyOn(Logger.prototype, m).mockImplementation((() => undefined) as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('stays quiet while the backup is fresh', async () => {
    const ch = new FakeChannel();
    await run(12, ch, new MemoryAlertStore());
    expect(ch.sent).toEqual([]);
  });

  it('alerts once when older than 26 h, dedups, and says it is back after a newer backup', async () => {
    const ch = new FakeChannel();
    const st = new MemoryAlertStore();
    expect(await run(30, ch, st)).toMatchObject({ sent: 1 });
    await run(30, ch, st, NOW + HOUR);
    expect(ch.sent).toEqual(['Upozorenje: poslednji uspešan backup Centralnog admina je star 30 h (granica 26 h).']);
    await run(1, ch, st, NOW + 2 * HOUR);
    expect(ch.sent[1]).toBe(backupRecovered());
    expect(ch.sent).toHaveLength(2);
    await run(40, ch, st, NOW + 3 * HOUR);
    expect(ch.sent).toHaveLength(3);
  });

  it('alerts when there is no status file at all, with its own wording', async () => {
    const ch = new FakeChannel();
    await run(null, ch, new MemoryAlertStore());
    expect(ch.sent).toEqual([backupStaleMessage({ ageHours: null, staleAfterHours: 26 })]);
    expect(ch.sent[0]).toContain('nema podatka');
  });

  it('does nothing when the feature is not configured, and noop is disabled', async () => {
    const ch = new FakeChannel();
    await sweepBackupAlert(await readBackupStatus({}, NOW, missing), ch, new MemoryAlertStore(), cfg, NOW, opts);
    expect(ch.sent).toEqual([]);
    expect((await run(99, new NoopAlertChannel() as unknown as AlertChannel, new MemoryAlertStore())).status).toBe('disabled');
  });
});
