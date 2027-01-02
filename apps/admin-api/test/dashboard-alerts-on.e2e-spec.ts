import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

// The dashboard reports `channel: 'on'` when the environment configures Telegram. Telegram itself is never called here.
const KEYS = ['ALERT_PROVIDER', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'] as const;

describe('dashboard alerts with a configured channel (e2e)', () => {
  const saved: Partial<Record<(typeof KEYS)[number], string | undefined>> = {};
  let app: INestApplication;
  let db: Db;

  beforeAll(async () => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.ALERT_PROVIDER = 'telegram';
    process.env.TELEGRAM_BOT_TOKEN = '999:FAKE-DASHBOARD-TOKEN';
    process.env.TELEGRAM_CHAT_ID = '42';
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  it('is on with nothing waiting, and counts an alert that gave up and one kept after its problem went away', async () => {
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const auth = { Authorization: `Bearer ${await loginToken(app, op)}` };
    const get = () => request(app.getHttpServer()).get('/admin/v1/dashboard').set(auth);
    expect((await get()).body.alerts).toEqual({ channel: 'on', undelivered: 0, gaveUp: 0, abandoned: 0 });
    await db.insert(schema.alertState).values([
      { key: 'job:invoice-delivery', attempts: 5, gaveUp: true, nextTryAtMs: 9000 },
      { key: 'undelivered:stale:abc', attempts: 1 },
      { key: 'undelivered:stale:def', attempts: 5, gaveUp: true },
    ]);
    expect((await get()).body.alerts).toEqual({ channel: 'on', undelivered: 3, gaveUp: 1, abandoned: 2 });
  });
});
