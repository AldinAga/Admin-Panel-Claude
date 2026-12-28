import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';

// F5 and F6 of docs/license-state-matrix.md are decisions, not bugs. They are written down there as "looks
// intentional" and "informational", and each piece is already pinned in a spec for its own consumer. This spec puts
// the two sides of each decision next to each other, so changing one side alone fails here with the F number in the
// name. If the owner changes a decision, change the matrix text and this spec together.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const DAY = 86_400_000;
const NO_SUBSCRIPTION_CLIENT = '00000000-0000-4000-8000-000000000000';

describe('licence matrix decisions F5 and F6 (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'matrix-decisions-keys-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    for (const [name, v] of [['SIGNING_KEYS_DIR', saved.dir], ['DATABASE_URL', saved.url]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });
  beforeEach(async () => {
    await resetDb(db);
    await app.get(KeysService).rotate(SYSTEM_ACTOR); // a licence check is signed
  });

  async function serviceToken(productId: string): Promise<string> {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'test', tokenHash: hashServiceToken(token), revokedAt: null });
    return token;
  }
  const check = (token: string, clientId: string) => http().post('/v1/licenses/check').set(bearer(token)).send({ clientId });
  const setEnd = (id: string, end: Date) =>
    db.update(schema.subscription).set({ currentPeriodStart: new Date(end.getTime() - 30 * DAY), currentPeriodEnd: end }).where(eq(schema.subscription.id, id));

  it('F5: a past_due subscription inside grace keeps a hosted customer running, but gets no new installation or activation', async () => {
    const s = await seedSubscription(db, { now: new Date(), status: 'past_due' });
    await setEnd(s.subscriptionId, new Date(Date.now() - 2 * DAY)); // period ended, inside the 7-day grace
    const t = await serviceToken(s.productId);

    // Consumer 1: the hosted check says active, with the real status and the grace date.
    const hosted = await check(t, s.clientId).expect(200);
    expect(hosted.body).toMatchObject({ status: 'active', subscriptionStatus: 'past_due', modules: ['kds', 'pos'] });
    expect(new Date(hosted.body.graceUntil).getTime()).toBeGreaterThan(Date.now());

    // Consumer 2: creating an installation for the same subscription is refused, and nothing is written.
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const created = await http().post(`/admin/v1/subscriptions/${s.subscriptionId}/installations`).set(bearer(await loginToken(app, op))).send({ kind: 'on_prem', name: 'Lokal 1' });
    expect([created.status, created.body.code]).toEqual([409, 'subscription_not_live']);
    expect(await db.select().from(schema.installation)).toHaveLength(0);
  });

  it('F6: on the hosted check a cancelled subscription and a client that never subscribed give the same answer', async () => {
    const cancelled = await seedSubscription(db, { now: new Date(), status: 'cancelled' });
    const t = await serviceToken(cancelled.productId);

    const a = await check(t, cancelled.clientId).expect(200);
    const b = await check(t, NO_SUBSCRIPTION_CLIENT).expect(200);
    // Compare the answer and the fields of the signed payload that carry the verdict; ids and times differ by design.
    const plain = (body: { signed: { payload: Record<string, unknown> } } & Record<string, unknown>) => {
      const { signed, ...rest } = body;
      const { result, modules, limits, subscription_status, current_period_end, grace_until, error_code } = signed.payload;
      return { rest, payload: { result, modules, limits, subscription_status, current_period_end, grace_until, error_code } };
    };
    expect(plain(a.body)).toEqual(plain(b.body));
    expect(plain(a.body).rest).toEqual({ status: 'none', modules: [], limits: {} });
    expect(plain(a.body).payload).toMatchObject({ result: 'none', modules: [], limits: {} });
  });

  it('F6: an expired answer reports subscription_status null although the row says active or past_due', async () => {
    for (const status of ['active', 'past_due']) {
      await resetDb(db);
      await app.get(KeysService).rotate(SYSTEM_ACTOR);
      const s = await seedSubscription(db, { now: new Date(), status });
      await setEnd(s.subscriptionId, new Date(Date.now() - 8 * DAY)); // past the 7-day grace
      const res = await check(await serviceToken(s.productId), s.clientId).expect(200);
      expect({ status, answer: res.body.status, subscription_status: res.body.signed.payload.subscription_status }).toEqual({ status, answer: 'expired', subscription_status: null });
      expect((await db.select().from(schema.subscription).where(eq(schema.subscription.id, s.subscriptionId)))[0].status).toBe(status);
    }
  });
});
