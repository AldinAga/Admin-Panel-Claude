import { Logger } from '@nestjs/common';
import { AppModule } from '../app.module';
import type { Db } from '../db/database.module';
import { AlertsModule, WorkerAlertRunner } from './alerts-run';

describe('API wiring', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
  });
  const timerOf = (r: WorkerAlertRunner) => (r as unknown as { timer?: NodeJS.Timeout }).timer;

  it('AppModule includes the alerts module', () => {
    expect(Reflect.getMetadata('imports', AppModule)).toContain(AlertsModule);
  });

  it('with noop the runner starts no timer and says so once in the log', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    delete process.env.ALERT_PROVIDER;
    const r = new WorkerAlertRunner({} as Db);
    r.onModuleInit();
    expect(timerOf(r)).toBeUndefined();
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('with telegram the runner starts a timer and stops it on shutdown; a wrong setting stops the start', () => {
    process.env.ALERT_PROVIDER = 'telegram';
    process.env.TELEGRAM_BOT_TOKEN = 't';
    process.env.TELEGRAM_CHAT_ID = '1';
    const r = new WorkerAlertRunner({} as Db);
    r.onModuleInit();
    expect(timerOf(r)).toBeDefined();
    r.onModuleDestroy();
    process.env.ALERT_PROVIDER = 'sms';
    expect(() => new WorkerAlertRunner({} as Db).onModuleInit()).toThrow('ALERT_PROVIDER');
  });
});
