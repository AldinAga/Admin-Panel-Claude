import { Logger } from '@nestjs/common';
import type { Db } from '../db/database.module';
import { parseAlertConfig } from './alert-config';
import { runExpiryAlerts } from './alerts-run';

describe('expiry alerts without a token', () => {
  afterEach(() => jest.restoreAllMocks());

  // Mutant: dropping the enabled check calls Telegram (fetch spy) or the `{}` db, which throws.
  it('with token and chat id unset nothing is sent or queried, and the "disabled" line appears once', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    await runExpiryAlerts({} as Db, {});
    await runExpiryAlerts({} as Db, {});
    await runExpiryAlerts({} as Db, { ALERT_PROVIDER: 'noop', TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: '1' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(warn.mock.calls.filter(([m]) => String(m).includes('no alerts will be sent'))).toHaveLength(1);
  });
});

describe('ALERT_EXPIRY_DAYS', () => {
  it('defaults to 7 and accepts 1 to 60', () => {
    expect(parseAlertConfig({}).expiryDays).toBe(7);
    expect(parseAlertConfig({ ALERT_EXPIRY_DAYS: '1' }).expiryDays).toBe(1);
    expect(parseAlertConfig({ ALERT_EXPIRY_DAYS: '60' }).expiryDays).toBe(60);
  });

  // Mutant: widening the range, or skipping the digits check, lets one of these through.
  it.each(['0', '61', '-3', '1.5', 'abc', ''])('rejects %j and names the variable', (v) => {
    expect(() => parseAlertConfig({ ALERT_EXPIRY_DAYS: v })).toThrow('ALERT_EXPIRY_DAYS');
  });
});
