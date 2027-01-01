import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { alertChannelFromEnv } from '../src/alerts/alert-config';
import { ALERT_CHANNEL, AlertsTestService } from '../src/alerts/alerts-test';
import { TelegramAlertChannel } from '../src/alerts/telegram';
import { alertState } from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';

// No manual channel here: the app is built with a telegram environment, so what answers is the channel the
// module itself wires through alertChannelFromEnv. Telegram's HTTP call is a fake fetch; nothing leaves the machine.
const KEYS = ['ALERT_PROVIDER', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'] as const;
const FAKE_TOKEN = '999:FAKE-WIRING-TOKEN';

describe('test alert: the module wires the channel from the environment (e2e)', () => {
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
  const realFetch = globalThis.fetch;
  const calls: Array<{ url: string; body: string }> = [];
  let app: INestApplication;
  let db: Awaited<ReturnType<typeof createTestApp>>['db'];

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.ALERT_PROVIDER = 'telegram';
    process.env.TELEGRAM_BOT_TOKEN = FAKE_TOKEN;
    process.env.TELEGRAM_CHAT_ID = '42';
    // The channel reads globalThis.fetch when it is built, so the fake goes in before the app.
    (globalThis as { fetch: unknown }).fetch = async (url: string, init: { body: string }) => {
      calls.push({ url, body: init.body });
      return { ok: true, status: 200 };
    };
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
    (globalThis as { fetch: unknown }).fetch = realFetch;
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('the wired channel is a Telegram instance from the factory and the service uses exactly that instance', () => {
    const wired = app.get(ALERT_CHANNEL);
    expect(wired).toBeInstanceOf(TelegramAlertChannel);
    expect(wired.enabled).toBe(true);
    expect(wired).toBeInstanceOf(alertChannelFromEnv(process.env).constructor);
    expect((app.get(AlertsTestService) as unknown as { channel: unknown }).channel).toBe(wired);
  });

  it('a delivered test alert makes one Telegram call and restores health when only an abandoned alert was failing', async () => {
    const health = () => request(app.getHttpServer()).get('/v1/health/alerts');
    await db.insert(alertState).values({ key: 'undelivered:stale:a', attempts: 1 });
    expect((await health().expect(503)).body.status).toBe('failing');
    const op = await seedOperator(db, { email: 'wired-owner@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    const res = await request(app.getHttpServer()).post('/admin/v1/alerts/test').set('Authorization', `Bearer ${token}`).expect(200);
    expect(res.body).toMatchObject({ sent: true, provider: 'telegram' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendMessage`);
    expect(JSON.parse(calls[0].body)).toMatchObject({ chat_id: '42' });
    expect(calls[0].body).toContain('Probni alarm Centralni admin');
    expect(JSON.stringify(res.body)).not.toContain('FAKE-WIRING-TOKEN');
    expect((await health().expect(200)).body).toEqual({ status: 'ok', undelivered: 0, gaveUp: 0 });
  });
});
