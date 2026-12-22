import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { ALERT_CHANNEL, AlertsTestService, alertChannelFromEnv } from '../src/alerts/alerts-test';
import { AlertChannel, AlertDeliveryError } from '../src/alerts/telegram';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

const SECRET = '123456:SECRET-TOKEN-VALUE';

// The real channel is never built here: a fake stands in for Telegram, so nothing touches the network.
function fakeChannel(enabled: boolean, send: (text: string) => Promise<void> = async () => undefined) {
  const sent: string[] = [];
  const channel: AlertChannel = {
    enabled,
    send: async (text) => {
      sent.push(text);
      await send(text);
    },
  };
  return { channel, sent };
}

describe('POST /admin/v1/alerts/test (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let svc: AlertsTestService;
  const http = () => request(app.getHttpServer());
  const useChannel = (channel: AlertChannel) => {
    (svc as unknown as { channel: AlertChannel }).channel = channel;
  };

  let wired: AlertChannel;
  beforeAll(async () => {
    ({ app, db } = await createTestApp());
    svc = app.get(AlertsTestService);
    wired = app.get<AlertChannel>(ALERT_CHANNEL);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    svc.clearCooldown();
    useChannel(wired);
  });

  async function as(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const fire = (token: string) => http().post('/admin/v1/alerts/test').set('Authorization', `Bearer ${token}`);
  const audits = () => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, 'alerts.test'));

  it('owner with a telegram channel: 200 sent:true, one message "Probni alarm Centralni admin <time>", one audit row', async () => {
    const { channel, sent } = fakeChannel(true);
    useChannel(channel);
    const owner = await as('owner');
    const res = await fire(owner.token).expect(200);
    expect(res.body).toMatchObject({ sent: true, provider: 'telegram' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/^Probni alarm Centralni admin \d{4}-\d{2}-\d{2}T/);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: 'operator', actorId: owner.op.id, entityType: 'alert_channel', entityId: 'telegram', after: { sent: true, provider: 'telegram', code: null } });
  });

  it('noop provider: 200 sent:false, says plainly that nothing was sent, nothing is delivered, still audited', async () => {
    const { channel, sent } = fakeChannel(false);
    useChannel(channel);
    const owner = await as('owner');
    const res = await fire(owner.token).expect(200);
    expect(res.body).toMatchObject({ sent: false, provider: 'noop' });
    expect(res.body.message).toContain('NIJE poslat');
    expect(res.body.message).toContain('noop');
    expect(sent).toHaveLength(0);
    const rows = await audits();
    expect(rows).toHaveLength(1);
    expect(rows[0].after).toMatchObject({ sent: false, provider: 'noop' });
  });

  it('a delivery failure is sent:false with the code only, never the transport text or the token', async () => {
    const { channel } = fakeChannel(true, async () => {
      throw new AlertDeliveryError('telegram_http_401');
    });
    useChannel(channel);
    const owner = await as('owner');
    const res = await fire(owner.token).expect(200);
    expect(res.body).toMatchObject({ sent: false, provider: 'telegram' });
    expect(res.body.message).toContain('telegram_http_401');
    // An unexpected error carrying the token in its text must not reach the answer or the audit trail.
    useChannel(fakeChannel(true, async () => { throw new Error(`fetch failed https://api.telegram.org/bot${SECRET}/sendMessage`); }).channel);
    svc.clearCooldown();
    const res2 = await fire(owner.token).expect(200);
    expect(res2.body.sent).toBe(false);
    expect(JSON.stringify(res2.body)).not.toContain('SECRET-TOKEN-VALUE');
    expect(JSON.stringify(await audits())).not.toContain('SECRET-TOKEN-VALUE');
  });

  it('an operator without outbox.manage gets 403 and nothing is sent or audited; no session gets 401', async () => {
    const { channel, sent } = fakeChannel(true);
    useChannel(channel);
    for (const role of ['support', 'sales']) {
      const who = await as(role);
      await fire(who.token).expect(403);
    }
    await http().post('/admin/v1/alerts/test').expect(401);
    expect(sent).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it('two simultaneous calls: one is sent (200), the other is 429, and only one message goes out', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { channel, sent } = fakeChannel(true, () => gate);
    useChannel(channel);
    const owner = await as('owner');
    const a = fire(owner.token).then((r) => r);
    const b = fire(owner.token).then((r) => r);
    // Let the second request reach the service while the first is still waiting on the (fake) Telegram.
    await new Promise((r) => setTimeout(r, 300));
    release();
    const statuses = [(await a).status, (await b).status].sort();
    expect(statuses).toEqual([200, 429]);
    expect(sent).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });

  it('the channel the module wires from the environment is used (default noop: sent:false, nothing delivered)', async () => {
    const env = { ...process.env };
    delete env.ALERT_PROVIDER;
    expect(wired.enabled).toBe(alertChannelFromEnv(env).enabled);
    expect(alertChannelFromEnv(env).enabled).toBe(false);
    // With telegram settings the factory builds an enabled channel that does not print the token.
    const tg = alertChannelFromEnv({ ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: SECRET, TELEGRAM_CHAT_ID: '1' });
    expect(tg.enabled).toBe(true);
    expect(JSON.stringify(tg) + String(tg)).not.toContain('SECRET-TOKEN-VALUE');
    if (process.env.ALERT_PROVIDER === undefined) {
      const owner = await as('owner');
      const res = await fire(owner.token).expect(200);
      expect(res.body).toMatchObject({ sent: false, provider: 'noop' });
    }
  });

  it('a second call within a minute is 429 rate_limited: no second message, no second audit row', async () => {
    const { channel, sent } = fakeChannel(true);
    useChannel(channel);
    const owner = await as('owner');
    await fire(owner.token).expect(200);
    const res = await fire(owner.token).expect(429);
    expect(res.body.code).toBe('rate_limited');
    expect(sent).toHaveLength(1);
    expect(await audits()).toHaveLength(1);
  });
});
