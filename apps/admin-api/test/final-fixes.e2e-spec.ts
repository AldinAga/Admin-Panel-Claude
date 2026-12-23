import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Pool } from 'pg';
import request from 'supertest';
import { generateSigningKeyPair } from '@platform/licensing';
import { Db, PG_POOL } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KEY_ROTATION_LOCK, KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';

// Final-review fix wave, Ruling R20 minors that need the whole HTTP stack.
const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DAY = 86_400_000;

describe('final-review fixes (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  const tokens = new Map<string, string>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'final-fixes-keys-e2e-'));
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
    tokens.clear();
    await app.get(KeysService).rotate(SYSTEM_ACTOR);
    await login();
  });

  async function login(role = 'owner') {
    const known = tokens.get(role);
    if (known) return known;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const token = await loginToken(app, op);
    tokens.set(role, token);
    return token;
  }
  const createInstallation = async (subscriptionId: string, body: unknown = { kind: 'on_prem', name: 'Lokal' }) =>
    http().post(`/admin/v1/subscriptions/${subscriptionId}/installations`).set(bearer(await login())).send(body as object);
  const planBody = { name: 'Novi plan', modules: [], limits: {}, priceMinor: 100, currency: 'RSD', period: 'month' };
  const subBody = (planId: string) => ({
    planId,
    status: 'active',
    currentPeriodStart: new Date(Date.now() - DAY).toISOString(),
    currentPeriodEnd: new Date(Date.now() + 30 * DAY).toISOString(),
  });
  // The key rotation in beforeEach is audited too; everything else is what a test caused.
  const audits = async () => (await db.select().from(schema.auditEvent)).filter((a) => a.action !== 'key.rotate' && !a.action.startsWith('operator.login'));
  const archiveProduct = (id: string) => db.update(schema.product).set({ status: 'archived' }).where(eq(schema.product.id, id));
  const archiveClient = (id: string) => db.update(schema.client).set({ status: 'archived' }).where(eq(schema.client.id, id));

  describe('installation kind must be one the product delivers (R20.1)', () => {
    it('a hosted installation on an on_prem-only product -> 422 delivery_kind_not_allowed, nothing written', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      await db.update(schema.product).set({ deliveryKinds: ['on_prem'] }).where(eq(schema.product.id, seed.productId));
      const res = await createInstallation(seed.subscriptionId, { kind: 'hosted', name: 'Oblak' });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('delivery_kind_not_allowed');
      expect(await db.select().from(schema.installation)).toHaveLength(0);
      expect(await db.select().from(schema.activationCode)).toHaveLength(0);
      expect(await audits()).toEqual([]);
      expect((await createInstallation(seed.subscriptionId, { kind: 'on_prem', name: 'Lokal' })).status).toBe(201);
    });

    it('an on_prem installation on a hosted-only product is refused the same way', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      await db.update(schema.product).set({ deliveryKinds: ['hosted'] }).where(eq(schema.product.id, seed.productId));
      const res = await createInstallation(seed.subscriptionId);
      expect(res.body.code).toBe('delivery_kind_not_allowed');
      expect((await createInstallation(seed.subscriptionId, { kind: 'hosted', name: 'Oblak' })).status).toBe(201);
    });
  });

  describe('archived products and clients take no new grants (R20.2)', () => {
    it('installation on an archived product -> 409 product_archived, nothing written', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      await archiveProduct(seed.productId);
      const res = await createInstallation(seed.subscriptionId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('product_archived');
      expect(await db.select().from(schema.installation)).toHaveLength(0);
      expect(await audits()).toEqual([]);
    });

    it('plan on an archived product -> 409 product_archived; existing plans stay readable', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const before = (await db.select().from(schema.plan)).length;
      await archiveProduct(seed.productId);
      const res = await http().post(`/admin/v1/products/${seed.productId}/plans`).set(bearer(await login())).send(planBody);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('product_archived');
      expect(await db.select().from(schema.plan)).toHaveLength(before);
      await http().get(`/admin/v1/products/${seed.productId}/plans/${seed.planId}`).set(bearer(await login())).expect(200);
    });

    it('subscription on an archived product -> 409 product_archived', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const [other] = await db.insert(schema.client).values({ name: 'Drugi klijent' }).returning();
      await archiveProduct(seed.productId);
      const res = await http().post(`/admin/v1/clients/${other.id}/subscriptions`).set(bearer(await login())).send(subBody(seed.planId));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('product_archived');
      expect(await db.select().from(schema.subscription)).toHaveLength(1);
    });

    it('subscription for an archived client -> 409 client_archived', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const [other] = await db.insert(schema.client).values({ name: 'Drugi klijent' }).returning();
      await archiveClient(other.id);
      const res = await http().post(`/admin/v1/clients/${other.id}/subscriptions`).set(bearer(await login())).send(subBody(seed.planId));
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('client_archived');
      expect(await db.select().from(schema.subscription)).toHaveLength(1);
      // The same request for an active client works, so the refusal is about the client.
      const [fine] = await db.insert(schema.client).values({ name: 'Treći klijent' }).returning();
      await http().post(`/admin/v1/clients/${fine.id}/subscriptions`).set(bearer(await login())).send(subBody(seed.planId)).expect(201);
    });

    it('manifest publish against an archived product -> 409 product_archived, nothing written', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const token = newServiceToken();
      await db.insert(schema.serviceToken).values({ productId: seed.productId, role: 'product_publisher', name: 'ci', tokenHash: hashServiceToken(token) });
      await archiveProduct(seed.productId);
      const res = await http()
        .post(`/v1/products/${seed.productKey}/manifests`)
        .set(bearer(token))
        .send({ version: '1.0.0', modules: [], limit_types: [], metric_types: [], expiry_modes: ['hard_lock'] });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('product_archived');
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
    });
  });

  describe('a product edit that changes lease, grace or expiry mode reaches its live subscriptions (R20.3)', () => {
    async function twoLiveOneCancelled() {
      const seed = await seedSubscription(db, { now: new Date() });
      const addSub = async (status: string) => {
        const [client] = await db.insert(schema.client).values({ name: `K-${status}` }).returning();
        const [sub] = await db
          .insert(schema.subscription)
          .values({
            clientId: client.id,
            productId: seed.productId,
            planId: seed.planId,
            status,
            currentPeriodStart: new Date(Date.now() - DAY),
            currentPeriodEnd: new Date(Date.now() + 30 * DAY),
          })
          .returning();
        return sub.id;
      };
      const second = await addSub('trial');
      const cancelled = await addSub('cancelled');
      return { seed, live: [seed.subscriptionId, second].sort(), cancelled };
    }
    const patch = (id: string, body: object) =>
      http().patch(`/admin/v1/products/${id}`).set(bearer(tokens.get('owner')!)).send(body);
    const queued = async () =>
      (await db.select().from(schema.outboxEvent)).filter((e) => e.kind === 'subscription.changed').map((e) => (e.payload as { subscriptionId: string }).subscriptionId).sort();

    it.each([
      ['leaseDays', { leaseDays: 20 }],
      ['graceDays', { graceDays: 3 }],
      ['defaultExpiryMode', { defaultExpiryMode: 'safe_mode' }],
    ])('changing %s enqueues one subscription.changed per live subscription (not the cancelled one) and one change-feed row each', async (_name, body) => {
      const { seed, live, cancelled } = await twoLiveOneCancelled();
      await patch(seed.productId, body).expect(200);
      const events = await queued();
      expect(events).toEqual(live);
      expect(events).not.toContain(cancelled);
      const feed = await db.select().from(schema.subscriptionChange);
      expect(feed.map((f) => f.subscriptionId).sort()).toEqual(live);
      expect(feed.every((f) => f.kind === 'updated' && f.productId === seed.productId)).toBe(true);
      // Audit is unchanged: exactly the one product.update, not one per subscription.
      expect((await audits()).map((a) => a.action)).toEqual(['product.update']);
    });

    it('a name-only or status-only edit, and a no-op edit, enqueue nothing', async () => {
      const { seed } = await twoLiveOneCancelled();
      await patch(seed.productId, { name: 'Novo ime' }).expect(200);
      await patch(seed.productId, { leaseDays: 30 }).expect(200); // same as stored
      await patch(seed.productId, { status: 'archived' }).expect(200);
      expect(await queued()).toEqual([]);
      expect(await db.select().from(schema.subscriptionChange)).toHaveLength(0);
    });
  });

  describe('request bodies and the database session (R20.10, R20.12)', () => {
    const login = () => http().post('/admin/v1/auth/login').set('Content-Type', 'application/json');

    it('a 300 kB JSON body is read (the limit is an explicit 2 MB, not body-parser\'s 100 kB default)', async () => {
      const res = await login().send(JSON.stringify({ email: 'x@example.com', password: 'y'.repeat(300_000), totp: '123456' }));
      expect(res.status).not.toBe(413);
      expect(res.body.code).toBeDefined();
    });

    it('a 1.5 MB body is read: 512 KiB of quotes doubles when JSON-escaped and must still reach the bank-import cap', async () => {
      const res = await login().send(JSON.stringify({ email: 'x@example.com', password: '"'.repeat(524_288), totp: '1' }));
      expect(res.status).not.toBe(413);
      expect(res.body.code).toBeDefined();
    });

    it('a 3 MB JSON body -> 413 in the standard { code, message } shape', async () => {
      const res = await login().send(JSON.stringify({ email: 'x@example.com', password: 'y'.repeat(3_000_000), totp: '1' }));
      expect(res.status).toBe(413);
      expect(Object.keys(res.body).sort()).toEqual(['code', 'message']);
      expect(res.body.code).toBe('payload_too_large');
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('malformed JSON -> 400 invalid_json in the standard shape, without echoing the body', async () => {
      const res = await login().send('{"email": "tajna@example.com", ');
      expect(res.status).toBe(400);
      expect(Object.keys(res.body).sort()).toEqual(['code', 'message']);
      expect(res.body.code).toBe('invalid_json');
      expect(JSON.stringify(res.body)).not.toContain('tajna');
    });

    it('413 and 400 invalid_json from the body parser are logged as one WARN line without the body or the query', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const lines = () => warn.mock.calls.map((c) => c.map(String).join(' '));
      try {
        await login().send(JSON.stringify({ email: 'x@example.com', password: 'y'.repeat(3_000_000), totp: '1' })).expect(413);
        expect(lines()).toEqual(['POST /admin/v1/auth/login 413 payload_too_large']);
        warn.mockClear();
        await http().post('/admin/v1/auth/login?token=SECRETQUERY').set('Content-Type', 'application/json').send('{"email": "tajna@example.com", ').expect(400);
        expect(lines()).toEqual(['POST /admin/v1/auth/login 400 invalid_json']);
      } finally {
        warn.mockRestore();
      }
    });

    it("the application's pool renders timestamps in ISO whatever the database default is", async () => {
      const { rows } = await app.get<Pool>(PG_POOL).query<{ DateStyle: string }>('SHOW DateStyle');
      expect(rows[0].DateStyle).toMatch(/^ISO/);
    });
  });

  describe('activation takes the shared key-rotation lock before any row lock (R20.5)', () => {
    it('while a rotation holds the lock, a waiting activation has not yet locked its code row', async () => {
      const seed = await seedSubscription(db, { now: new Date() });
      const created = (await createInstallation(seed.subscriptionId)).body as { id: string; activationCode: string };
      const pool = app.get<Pool>(PG_POOL);
      const rotation = await pool.connect();
      try {
        await rotation.query('BEGIN');
        await rotation.query('SELECT pg_advisory_xact_lock($1)', [KEY_ROTATION_LOCK]);
        const activation = http()
          .post('/v1/installations/activate')
          .send({ code: created.activationCode, publicKey: generateSigningKeyPair().publicKey })
          .then((r) => r);
        await sleep(400);

        // A revoke (or any operator action) locks the code row first. If the
        // activation already held it, this would fail with 55P03.
        const probe = await pool.connect();
        try {
          await probe.query('BEGIN');
          await probe.query('SELECT id FROM activation_code WHERE installation_id = $1 FOR UPDATE NOWAIT', [created.id]);
          await probe.query('ROLLBACK');
        } finally {
          probe.release();
        }

        await rotation.query('COMMIT');
        expect((await activation).status).toBe(200);
      } finally {
        rotation.release();
      }
    });
  });
});
