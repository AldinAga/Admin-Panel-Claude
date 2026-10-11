import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { ThrottleLimits } from '../src/operators/login-throttle';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, signedRequest } from './installation-fixtures';
import { seedSubscription } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

// Rate limits on the /v1 routes. Each test builds a fresh app (fresh in-memory
// counters) with the real throttle guards and small limits.
describe('/v1 rate limits (e2e)', () => {
  let app: INestApplication | undefined;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'operability-keys-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    for (const [name, v] of [['SIGNING_KEYS_DIR', saved.dir], ['DATABASE_URL', saved.url]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(
    throttle: ThrottleLimits,
    trustProxy?: number,
  ) {
    ({ app, db } = await createTestApp([], { throttle, trustProxy }));
    keys = app.get(KeysService);
    await keys.rotate(SYSTEM_ACTOR);
  }
  const http = () => request(app!.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  function signed(i: Awaited<ReturnType<typeof activatedInstallation>>, path: string, method = 'GET') {
    const r = signedRequest(i, { path, method, body: method === 'POST' ? '{"version":"1.0.0"}' : '' });
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  }
  async function tokenFor(productId: string, role: ServiceTokenRole) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role, name: 't', tokenHash: hashServiceToken(token) });
    return token;
  }

  it('GET /v1/license and POST /v1/heartbeat share one bucket per installation; another installation is unaffected', async () => {
    await start({ installationLimit: 3 });
    const a = await activatedInstallation(db, keys);
    const b = await activatedInstallation(db, keys);
    await signed(a, '/v1/license').expect(200);
    await signed(a, '/v1/license').expect(200);
    await signed(a, '/v1/heartbeat', 'POST').expect(200);
    // The 4th request, on the OTHER route, trips the shared bucket.
    const blocked = await signed(a, '/v1/heartbeat', 'POST').expect(429);
    expect(blocked.body.code).toBe('rate_limited');
    expect((await signed(a, '/v1/license').expect(429)).body.code).toBe('rate_limited');
    await signed(b, '/v1/license').expect(200);
  });

  it('is applied before authentication: unauthenticated requests are limited too', async () => {
    await start({ installationLimit: 3 });
    const id = randomUUID();
    for (let i = 0; i < 3; i++) {
      const res = await http().get('/v1/license').set('X-Installation-Id', id).expect(401);
      expect(res.body.code).toBe('request_unauthenticated');
    }
    await http().get('/v1/license').set('X-Installation-Id', id).expect(429);
    // A different (valid) id is a different bucket.
    await http().get('/v1/license').set('X-Installation-Id', randomUUID()).expect(401);
  });

  it('a header that is not a uuid cannot mint buckets: those requests share the caller IP bucket', async () => {
    await start({ installationLimit: 3 });
    for (let i = 0; i < 3; i++) await http().get('/v1/license').set('X-Installation-Id', `junk-${i}`).expect(401);
    await http().get('/v1/license').set('X-Installation-Id', 'junk-99').expect(429);
    // No header at all lands in the same IP bucket.
    await http().get('/v1/license').expect(429);
  });

  it('GET /v1/keys: per IP, and X-Forwarded-For does not choose the bucket unless TRUST_PROXY is set', async () => {
    await start({ keysLimit: 2 });
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.1').expect(200);
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.2').expect(200);
    const res = await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.3').expect(429);
    expect(res.body.code).toBe('rate_limited');
  });

  it('GET /v1/keys with trust proxy on: each forwarded client has its own bucket', async () => {
    await start({ keysLimit: 2 }, 1);
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.1').expect(200);
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.1').expect(200);
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.1').expect(429);
    await http().get('/v1/keys').set('X-Forwarded-For', '203.0.113.2').expect(200);
  });

  it('hosted routes: one bucket per token across changes and licences/check; another token unaffected', async () => {
    await start({ hostedLimit: 3 });
    const seed = await seedSubscription(db, { now: new Date() });
    const t1 = await tokenFor(seed.productId, 'hosted_service');
    const t2 = await tokenFor(seed.productId, 'hosted_service');
    const changes = (t: string) => http().get(`/v1/products/${seed.productKey}/changes`).set(bearer(t));
    await changes(t1).expect(200);
    await changes(t1).expect(200);
    await http().post('/v1/licenses/check').set(bearer(t1)).send({}).then((r) => expect(r.status).not.toBe(429));
    expect((await changes(t1).expect(429)).body.code).toBe('rate_limited');
    await changes(t2).expect(200);
  });

  it('hosted routes: a bad token is limited too (before authentication)', async () => {
    await start({ hostedLimit: 2 });
    const bad = newServiceToken();
    for (let i = 0; i < 2; i++) await http().get('/v1/products/x/changes').set(bearer(bad)).expect(401);
    await http().get('/v1/products/x/changes').set(bearer(bad)).expect(429);
  });

  it('POST /v1/products/:productKey/manifests: per publisher token', async () => {
    await start({ publisherLimit: 2 });
    const seed = await seedSubscription(db, { now: new Date() });
    const t1 = await tokenFor(seed.productId, 'product_publisher');
    const t2 = await tokenFor(seed.productId, 'product_publisher');
    const publish = (t: string) => http().post(`/v1/products/${seed.productKey}/manifests`).set(bearer(t)).send({});
    // The body is not a valid manifest: what matters is that it is not throttled.
    for (let i = 0; i < 2; i++) expect((await publish(t1)).status).not.toBe(429);
    expect((await publish(t1).expect(429)).body.code).toBe('rate_limited');
    expect((await publish(t2)).status).not.toBe(429);
  });

  // Rotating the claimed installation id mints a fresh main bucket per request;
  // only the per-address backstop bounds the flood.
  it('installation routes: random valid installation ids from one IP hit the per-IP backstop', async () => {
    await start({ installationLimit: 3, installationIpLimit: 5 });
    for (let i = 0; i < 5; i++) {
      const r = await http().get('/v1/license').set('X-Installation-Id', randomUUID());
      expect(r.status).not.toBe(429);
    }
    expect((await http().get('/v1/license').set('X-Installation-Id', randomUUID()).expect(429)).body.code).toBe('rate_limited');
  });

  it('hosted routes: random well-formed tokens from one IP hit the per-IP backstop', async () => {
    await start({ hostedLimit: 3, hostedIpLimit: 5 });
    for (let i = 0; i < 5; i++) {
      const r = await http().get('/v1/products/x/changes').set(bearer(newServiceToken()));
      expect(r.status).not.toBe(429);
    }
    expect((await http().get('/v1/products/x/changes').set(bearer(newServiceToken())).expect(429)).body.code).toBe('rate_limited');
  });

  it('publisher route: random well-formed tokens from one IP hit the per-IP backstop', async () => {
    await start({ publisherLimit: 3, publisherIpLimit: 5 });
    const seed = await seedSubscription(db, { now: new Date() });
    const publish = () => http().post(`/v1/products/${seed.productKey}/manifests`).set(bearer(newServiceToken())).send({});
    for (let i = 0; i < 5; i++) expect((await publish()).status).not.toBe(429);
    expect((await publish().expect(429)).body.code).toBe('rate_limited');
  });

  it('the per-IP backstops default to 600 a minute and are separate from the keys bucket', async () => {
    const { loginThrottlers } = await import('../src/operators/login-throttle');
    const byName = Object.fromEntries(loginThrottlers().map((t) => [t.name, t.limit]));
    expect(byName['installation-ip']).toBe(600);
    expect(byName['hosted-ip']).toBe(600);
    expect(byName['publisher-ip']).toBe(600);
  });

  it('the /v1 buckets do not touch operator login or activation, and login does not touch them', async () => {
    await start({ installationLimit: 1, keysLimit: 1, hostedLimit: 1, publisherLimit: 1, ipLimit: 50, emailLimit: 50, activationLimit: 50 });
    await http().get('/v1/keys').expect(200);
    await http().get('/v1/keys').expect(429);
    // Login (a different named throttler) is still open from the same IP.
    for (let i = 0; i < 3; i++) await http().post('/admin/v1/auth/login').send({ email: 'x@example.com', password: 'p', totp: '000000' }).expect(401);
    for (let i = 0; i < 3; i++) await http().post('/v1/installations/activate').send({ code: 'XXXX', publicKey: 'x' }).then((r) => expect(r.status).not.toBe(429));
  });
});

describe('outbox operator tool (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function operator(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  type Who = Awaited<ReturnType<typeof operator>>;
  const get = (who: Who, qs = '') => http().get(`/admin/v1/outbox${qs}`).set('Authorization', `Bearer ${who.token}`);
  async function discard(who: Who, seq: number | string, body: unknown = { reason: 'Pogrešan događaj' }, totp = true) {
    const r = http().post(`/admin/v1/outbox/${seq}/discard`).set('Authorization', `Bearer ${who.token}`);
    if (totp) r.set('X-TOTP', await totpFor(who.op.totpSecret));
    return r.send(body as object);
  }
  async function event(over: Partial<typeof schema.outboxEvent.$inferInsert> = {}) {
    const [row] = await db
      .insert(schema.outboxEvent)
      .values({ kind: 'subscription.changed', payload: { subscriptionId: randomUUID() }, ...over })
      .returning();
    return row;
  }
  const audits = () => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, 'outbox.discard'));
  const rowOf = async (id: string) => (await db.select().from(schema.outboxEvent).where(eq(schema.outboxEvent.id, id)))[0];

  describe('GET /admin/v1/outbox', () => {
    it('stuck=true lists only unprocessed events with 10 or more attempts, newest seq first, with the documented fields', async () => {
      const owner = await operator('owner');
      const fresh = await event({ attempts: 9 });
      const stuck10 = await event({ attempts: 10, lastError: 'boom', lastAttemptAt: new Date() });
      const stuck30 = await event({ attempts: 30, lastError: 'worse' });
      await event({ attempts: 50, processedAt: new Date() });
      const res = await get(owner, '?stuck=true').expect(200);
      expect(res.body.items.map((i: { seq: number }) => i.seq)).toEqual([stuck30.seq, stuck10.seq]);
      expect(res.body.nextCursor).toBeNull();
      expect(Object.keys(res.body.items[1]).sort()).toEqual(['attempts', 'createdAt', 'kind', 'lastAttemptAt', 'lastError', 'payload', 'seq']);
      expect(res.body.items[1]).toMatchObject({ kind: 'subscription.changed', attempts: 10, lastError: 'boom', payload: stuck10.payload });
      expect(typeof res.body.items[1].createdAt).toBe('string');
      expect(res.body.items.map((i: { seq: number }) => i.seq)).not.toContain(fresh.seq);
    });

    it('without stuck it lists every unprocessed event, and never a processed one', async () => {
      const owner = await operator('owner');
      const a = await event({ attempts: 0 });
      const b = await event({ attempts: 12 });
      await event({ processedAt: new Date() });
      const res = await get(owner).expect(200);
      expect(res.body.items.map((i: { seq: number }) => i.seq)).toEqual([b.seq, a.seq]);
    });

    it('pages by seq with a cursor and rejects malformed parameters', async () => {
      const owner = await operator('owner');
      const rows = [await event(), await event(), await event()];
      const first = await get(owner, '?limit=2').expect(200);
      expect(first.body.items.map((i: { seq: number }) => i.seq)).toEqual([rows[2].seq, rows[1].seq]);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await get(owner, `?limit=2&cursor=${first.body.nextCursor}`).expect(200);
      expect(second.body.items.map((i: { seq: number }) => i.seq)).toEqual([rows[0].seq]);
      expect(second.body.nextCursor).toBeNull();
      await get(owner, '?cursor=not-a-cursor').expect(400);
      await get(owner, '?stuck=maybe').expect(400);
      await get(owner, '?limit=0').expect(400);
    });

    it('is owner only: sales and support get 403, no session gets 401', async () => {
      await event();
      const sales = await operator('sales');
      expect((await get(sales).expect(403)).body.code).toBe('forbidden');
      const support = await operator('support');
      await get(support).expect(403);
      await http().get('/admin/v1/outbox').expect(401);
    });
  });

  describe('POST /admin/v1/outbox/:seq/discard', () => {
    it('discards a stuck event: processed, reason recorded, audited with before and after, and no longer pending', async () => {
      const owner = await operator('owner');
      const ev = await event({ attempts: 14, lastError: 'issue failed' });
      const res = await discard(owner, ev.seq, { reason: '  Pretplata je obrisana  ' }).then((r) => {
        expect(r.status).toBe(200);
        return r;
      });
      expect(res.body).toEqual({ seq: ev.seq, discarded: true });
      const row = await rowOf(ev.id);
      expect(row.processedAt).not.toBeNull();
      expect(row.lastError).toBe('discarded: Pretplata je obrisana');
      // The worker selects `processed_at IS NULL`; the event is gone from that set and from the list.
      const pending = await db.execute(sql`SELECT seq FROM outbox_event WHERE processed_at IS NULL`);
      expect(pending.rows).toHaveLength(0);
      expect((await get(owner, '?stuck=true').expect(200)).body.items).toEqual([]);
      const [audit] = await audits();
      expect(audit).toMatchObject({
        actorType: 'operator',
        actorId: owner.op.id,
        entityType: 'outbox_event',
        entityId: ev.id,
        before: { attempts: 14, lastError: 'issue failed' },
        after: { discarded: true, reason: 'Pretplata je obrisana', seq: ev.seq },
      });
    });

    it('an already processed event is 409 outbox_event_not_pending and writes no audit', async () => {
      const owner = await operator('owner');
      const done = await event({ attempts: 1, processedAt: new Date(), lastError: null });
      const res = await discard(owner, done.seq);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('outbox_event_not_pending');
      expect(await audits()).toHaveLength(0);
      // The processed row was not rewritten by the failed discard.
      expect((await rowOf(done.id)).lastError).toBeNull();
    });

    it('discarding twice: the second is 409 and the first reason is kept', async () => {
      const owner = await operator('owner');
      const ev = await event({ attempts: 11 });
      expect((await discard(owner, ev.seq, { reason: 'prvi' })).status).toBe(200);
      expect((await discard(owner, ev.seq, { reason: 'drugi' })).status).toBe(409);
      expect((await rowOf(ev.id)).lastError).toBe('discarded: prvi');
      expect(await audits()).toHaveLength(1);
    });

    it('an unknown seq is 404, a malformed seq is 404, neither audits', async () => {
      const owner = await operator('owner');
      const res = await discard(owner, 999999);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('outbox_event_not_found');
      expect((await discard(owner, 'abc')).status).toBe(404);
      expect((await discard(owner, '99999999999999999999999')).status).toBe(404);
      expect(await audits()).toHaveLength(0);
    });

    it('validates the reason (1-500 characters) and rejects unknown fields; the event stays pending', async () => {
      const owner = await operator('owner');
      const ev = await event({ attempts: 11 });
      for (const body of [{}, { reason: '' }, { reason: '   ' }, { reason: 'x'.repeat(501) }, { reason: 5 }, { reason: 'ok', extra: 1 }]) {
        expect((await discard(owner, ev.seq, body)).status).toBe(422);
      }
      expect((await rowOf(ev.id)).processedAt).toBeNull();
      expect(await audits()).toHaveLength(0);
      expect((await discard(owner, ev.seq, { reason: 'x'.repeat(500) })).status).toBe(200);
    });

    it('needs a fresh TOTP: without X-TOTP it is refused and nothing changes', async () => {
      const owner = await operator('owner');
      const ev = await event({ attempts: 11 });
      const res = await discard(owner, ev.seq, { reason: 'bez totp' }, false);
      expect(res.status).toBe(401);
      expect((await rowOf(ev.id)).processedAt).toBeNull();
      expect(await audits()).toHaveLength(0);
    });

    it('sales and support get 403 and the event stays pending', async () => {
      const ev = await event({ attempts: 11 });
      for (const role of ['sales', 'support']) {
        const who = await operator(role);
        expect((await discard(who, ev.seq)).status).toBe(403);
      }
      expect((await rowOf(ev.id)).processedAt).toBeNull();
      expect(await audits()).toHaveLength(0);
    });
  });
});
