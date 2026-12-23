import { STUCK_AFTER_ATTEMPTS } from '../outbox/stuck';
import { effectiveAlertProvider } from './alert-provider';
import { AlertChannel,NoopAlertChannel, TelegramAlertChannel } from './telegram';

export interface AlertConfig {
  provider: 'noop' | 'telegram';
  // Set only when provider is telegram. Hidden from JSON.stringify.
  telegram: { token: string; chatId: string } | null;
  // An on-prem installation with no heartbeat or licence this long is reported (1 to 168 hours).
  staleLicenseHours: number;
  // The same alert is repeated only after this many hours (1 to 168), and only while the condition lasts.
  repeatHours: number;
  // An unprocessed outbox event that failed this many times is reported (integer, 3 or more).
  stuckOutboxAfterAttempts: number;
  // A trial or active subscription whose period ends within this many days is reported once per period (1 to 60).
  expiryDays: number;
  // An alert that failed MAX_ATTEMPTS times is retried at most this often, in minutes (1 to 1440).
  retryMaxMinutes: number;
  // This many refused operator logins inside the window raise one alert (integer, 1 to 1000).
  loginFailuresThreshold: number;
  // The window those refused logins are counted in, in minutes (1 to 1440).
  loginFailuresWindowMinutes: number;
}

function threshold(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || v < 1 || v > 1000) throw new Error(`Environment variable ${name} must be an integer between 1 and 1000`);
  return v;
}

function minutes(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || v < 1 || v > 1440) throw new Error(`Environment variable ${name} must be an integer between 1 and 1440`);
  return v;
}

function days(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || v < 1 || v > 60) throw new Error(`Environment variable ${name} must be an integer between 1 and 60`);
  return v;
}

function attempts(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(v) || v < 3) throw new Error(`Environment variable ${name} must be an integer of 3 or more`);
  return v;
}

function hours(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const v = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || v < 1 || v > 168) throw new Error(`Environment variable ${name} must be an integer between 1 and 168`);
  return v;
}

// Messages name the variable, never its value, so a bad token cannot reach a log through a boot error.
export function parseAlertConfig(env: NodeJS.ProcessEnv): Readonly<AlertConfig> {
  const raw = effectiveAlertProvider(env);
  if (raw !== 'noop' && raw !== 'telegram') {
    throw new Error('Environment variable ALERT_PROVIDER: unknown provider (use "noop" or "telegram")');
  }
  const provider: AlertConfig['provider'] = raw;
  let telegram: AlertConfig['telegram'] = null;
  if (provider === 'telegram') {
    const token = env.TELEGRAM_BOT_TOKEN?.trim();
    const chatId = env.TELEGRAM_CHAT_ID?.trim();
    if (!token) throw new Error('ALERT_PROVIDER=telegram needs TELEGRAM_BOT_TOKEN');
    if (!chatId) throw new Error('ALERT_PROVIDER=telegram needs TELEGRAM_CHAT_ID');
    telegram = { token, chatId };
    Object.defineProperty(telegram, 'toJSON', { value: () => '[hidden]', enumerable: false });
    Object.defineProperty(telegram, Symbol.for('nodejs.util.inspect.custom'), { value: () => '[hidden]', enumerable: false });
  }
  return Object.freeze({
    provider,
    telegram,
    staleLicenseHours: hours(env, 'ALERT_STALE_LICENSE_HOURS', 48),
    repeatHours: hours(env, 'ALERT_REPEAT_HOURS', 24),
    stuckOutboxAfterAttempts: attempts(env, 'STUCK_OUTBOX_AFTER_ATTEMPTS', STUCK_AFTER_ATTEMPTS),
    expiryDays: days(env, 'ALERT_EXPIRY_DAYS', 7),
    retryMaxMinutes: minutes(env, 'ALERT_RETRY_MAX_MINUTES', 60),
    loginFailuresThreshold: threshold(env, 'ALERT_LOGIN_FAILURES_THRESHOLD', 10),
    loginFailuresWindowMinutes: minutes(env, 'ALERT_LOGIN_FAILURES_WINDOW_MINUTES', 15),
  });
}

export function createAlertChannel(cfg: AlertConfig): AlertChannel {
  return cfg.telegram ? new TelegramAlertChannel(cfg.telegram) : new NoopAlertChannel();
}

// The one way to build a channel from the environment (API test alert and worker heartbeat runner alike).
export const alertChannelFromEnv = (env: NodeJS.ProcessEnv): AlertChannel => createAlertChannel(parseAlertConfig(env));
