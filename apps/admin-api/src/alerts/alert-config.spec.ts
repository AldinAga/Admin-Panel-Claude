import { createAlertChannel, parseAlertConfig } from './alert-config';
import { NoopAlertChannel, TelegramAlertChannel } from './telegram';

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
    expect(() => parseAlertConfig({ ALERT_PROVIDER: 'telegram', TELEGRAM_CHAT_ID: '1' })).toThrow('TELEGRAM_BOT_TOKEN');
    expect(() => parseAlertConfig({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't' })).toThrow('TELEGRAM_CHAT_ID');
    expect(createAlertChannel(parseAlertConfig({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' }))).toBeInstanceOf(TelegramAlertChannel);
  });

  it('rejects an unknown provider and bad hours without echoing values', () => {
    expect(() => parseAlertConfig({ ALERT_PROVIDER: 'sms' })).toThrow('ALERT_PROVIDER');
    expect(() => parseAlertConfig({ ALERT_STALE_LICENSE_HOURS: '0' })).toThrow('ALERT_STALE_LICENSE_HOURS');
    expect(() => parseAlertConfig({ ALERT_REPEAT_HOURS: '' })).toThrow('ALERT_REPEAT_HOURS');
  });
});
