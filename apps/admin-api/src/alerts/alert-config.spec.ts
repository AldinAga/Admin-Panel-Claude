import { resolve } from 'node:path';
import { loadConfig } from '../config';
import { createAlertChannel, parseAlertConfig } from './alert-config';
import { NoopAlertChannel, TelegramAlertChannel } from './telegram';

const err = (env: NodeJS.ProcessEnv): string => {
  try {
    parseAlertConfig(env);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error('did not throw');
};

describe('parseAlertConfig', () => {
  it('defaults to noop with 48 h and 24 h', () => {
    const c = parseAlertConfig({});
    expect(c).toMatchObject({ provider: 'noop', telegram: null, staleLicenseHours: 48, repeatHours: 24 });
    expect(createAlertChannel(c)).toBeInstanceOf(NoopAlertChannel);
  });

  it('noop ignores a stray token', () => {
    expect(createAlertChannel(parseAlertConfig({ TELEGRAM_BOT_TOKEN: 'x' }))).toBeInstanceOf(NoopAlertChannel);
  });

  it('telegram needs both token and chat id', () => {
    expect(err({ ALERT_PROVIDER: 'telegram', TELEGRAM_CHAT_ID: '1' })).toContain('TELEGRAM_BOT_TOKEN');
    expect(err({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't' })).toContain('TELEGRAM_CHAT_ID');
    expect(createAlertChannel(parseAlertConfig({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }))).toBeInstanceOf(TelegramAlertChannel);
  });

  it('error messages name the variable and never print the value', () => {
    expect(err({ ALERT_PROVIDER: 'sms-SECRETVALUE' })).toContain('ALERT_PROVIDER');
    expect(err({ ALERT_PROVIDER: 'sms-SECRETVALUE' })).not.toContain('SECRETVALUE');
    expect(err({ ALERT_STALE_LICENSE_HOURS: '0SECRETVALUE' })).toContain('ALERT_STALE_LICENSE_HOURS');
    expect(err({ ALERT_STALE_LICENSE_HOURS: '0SECRETVALUE' })).not.toContain('SECRETVALUE');
    expect(err({ ALERT_REPEAT_HOURS: '' })).toContain('ALERT_REPEAT_HOURS');
  });

  it('hours accept 1 to 168 and refuse 0 and 169', () => {
    expect(parseAlertConfig({ ALERT_STALE_LICENSE_HOURS: '1', ALERT_REPEAT_HOURS: '168' })).toMatchObject({ staleLicenseHours: 1, repeatHours: 168 });
    expect(err({ ALERT_STALE_LICENSE_HOURS: '0' })).toContain('ALERT_STALE_LICENSE_HOURS');
    expect(err({ ALERT_STALE_LICENSE_HOURS: '169' })).toContain('ALERT_STALE_LICENSE_HOURS');
    expect(err({ ALERT_REPEAT_HOURS: '169' })).toContain('ALERT_REPEAT_HOURS');
    expect(err({ ALERT_REPEAT_HOURS: '1.5' })).toContain('ALERT_REPEAT_HOURS');
  });

  it('ALERT_RETRY_MAX_MINUTES defaults to 60 and accepts 1 to 1440', () => {
    expect(parseAlertConfig({}).retryMaxMinutes).toBe(60);
    expect(parseAlertConfig({ ALERT_RETRY_MAX_MINUTES: '1' }).retryMaxMinutes).toBe(1);
    expect(parseAlertConfig({ ALERT_RETRY_MAX_MINUTES: '1440' }).retryMaxMinutes).toBe(1440);
    for (const bad of ['0', '1441', '1.5', '', 'x']) expect(err({ ALERT_RETRY_MAX_MINUTES: bad })).toContain('ALERT_RETRY_MAX_MINUTES');
  });
});

describe('login failure alert settings', () => {
  it('default to 10 failures in 15 minutes', () => {
    expect(parseAlertConfig({})).toMatchObject({ loginFailuresThreshold: 10, loginFailuresWindowMinutes: 15 });
  });

  it('are read from ALERT_LOGIN_FAILURES_THRESHOLD (1 to 1000) and ALERT_LOGIN_FAILURES_WINDOW_MINUTES (1 to 1440)', () => {
    expect(parseAlertConfig({ ALERT_LOGIN_FAILURES_THRESHOLD: '1', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '1' })).toMatchObject({ loginFailuresThreshold: 1, loginFailuresWindowMinutes: 1 });
    expect(parseAlertConfig({ ALERT_LOGIN_FAILURES_THRESHOLD: '1000', ALERT_LOGIN_FAILURES_WINDOW_MINUTES: '1440' })).toMatchObject({ loginFailuresThreshold: 1000, loginFailuresWindowMinutes: 1440 });
  });

  it.each(['0', '1001', '1.5', '', 'x', '-1'])('refuse a threshold of %j and name the variable', (v) => {
    expect(err({ ALERT_LOGIN_FAILURES_THRESHOLD: v })).toContain('ALERT_LOGIN_FAILURES_THRESHOLD');
  });

  it.each(['0', '1441', '1.5', '', 'x', '-1'])('refuse a window of %j and name the variable', (v) => {
    expect(err({ ALERT_LOGIN_FAILURES_WINDOW_MINUTES: v })).toContain('ALERT_LOGIN_FAILURES_WINDOW_MINUTES');
  });

  it('stop the boot on a wrong value', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', SIGNING_KEYS_DIR: resolve('keys'), ALERT_LOGIN_FAILURES_THRESHOLD: '0' })).toThrow('ALERT_LOGIN_FAILURES_THRESHOLD');
  });
});

describe('STUCK_OUTBOX_AFTER_ATTEMPTS', () => {
  it('is 10 when absent and accepts an integer of 3 or more', () => {
    expect(parseAlertConfig({}).stuckOutboxAfterAttempts).toBe(10);
    expect(parseAlertConfig({ STUCK_OUTBOX_AFTER_ATTEMPTS: '3' }).stuckOutboxAfterAttempts).toBe(3);
    expect(parseAlertConfig({ STUCK_OUTBOX_AFTER_ATTEMPTS: '25' }).stuckOutboxAfterAttempts).toBe(25);
  });

  it.each(['2', '0', '-5', '10x', '1.5', '', ' ', '1e3'])('refuses %j and names the variable, not the value', (v) => {
    const msg = err({ STUCK_OUTBOX_AFTER_ATTEMPTS: v });
    expect(msg).toContain('STUCK_OUTBOX_AFTER_ATTEMPTS');
    if (v.trim()) expect(msg).not.toContain(v);
  });
});

describe('boot check', () => {
  const base = { DATABASE_URL: 'postgres://x', SIGNING_KEYS_DIR: resolve('keys') };
  it('loadConfig (API and worker start) stops on a wrong alert setting', () => {
    expect(() => loadConfig({ ...base, ALERT_PROVIDER: 'sms' })).toThrow('ALERT_PROVIDER');
    expect(() => loadConfig({ ...base, ALERT_PROVIDER: 'telegram' })).toThrow('TELEGRAM_BOT_TOKEN');
    expect(() => loadConfig({ ...base, STUCK_OUTBOX_AFTER_ATTEMPTS: '10x' })).toThrow('STUCK_OUTBOX_AFTER_ATTEMPTS');
    expect(() => loadConfig(base)).not.toThrow();
  });
});
