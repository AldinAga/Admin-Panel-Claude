import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, signedRequest, SignedOptions, ActivatedInstallation } from './installation-fixtures';
import { seedSubscription, Seed } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

// Every /v1 route must appear here with the isolation model that protects it.
// The first test fails on a route that is missing (so a new endpoint cannot be
// added without deciding how it is isolated) and on an entry whose route no
// longer exists (so the map cannot rot into a list of things nobody checks).
// Each class has its own describe block below that attacks the routes of that
// class; adding a route to the map without covering it there is a review
// failure, which is why the blocks name the routes they exercise.
type Isolation = 'public' | 'installation' | 'product-token';
const CLASSIFICATION: Record<string, Isolation> = {
  // Public: nothing installation- or client-specific is served. Activation has
  // its own spec (the caller proves possession of a one-time code).
  'POST /v1/installations/activate': 'public',
  'GET /v1/keys': 'public',
  // Alert counts and an ok/failing status for an external monitor; nothing installation- or client-specific (health.controller.ts).
  'GET /v1/health/alerts': 'public',
  // Signed by the installation's own key; only that installation is visible.
  'GET /v1/license': 'installation',
  'POST /v1/heartbeat': 'installation',
  // Attacked in releases.e2e-spec.ts.
  'GET /v1/releases/target': 'installation',
  // Attacked in crash-reports.e2e-spec.ts.
  'POST /v1/crash-reports': 'installation',
  // Bearer service token bound to exactly one product.
  'POST /v1/products/:productKey/manifests': 'product-token',
  // Attacked in releases.e2e-spec.ts.
  'POST /v1/products/:productKey/releases': 'product-token',
  'GET /v1/products/:productKey/changes': 'product-token',
  'POST /v1/licenses/check': 'product-token',
  // Attacked in hosted-children.e2e-spec.ts: a client or token of another
  // product is a 404 / 403 and nothing is created.
  'GET /v1/products/:productKey/clients/:clientId': 'product-token',
  'POST /v1/products/:productKey/installations': 'product-token',
  // Attacked in owner-invite.e2e-spec.ts: another product's token is a 403, a
  // subscription of another product under the token's own key is a 404.
  'GET /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite': 'product-token',
  'POST /v1/products/:productKey/subscriptions/:subscriptionId/owner-invite/claim': 'product-token',
};

// The number of /v1 routes today. Enumeration reading nothing (a renamed
// private field, a different Express version) would make the comparison below
// vacuously pass, so a floor guards the enumeration itself.
const MIN_V1_ROUTES = 14;

interface ExpressLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

function enumerateV1Routes(app: INestApplication): string[] {
  const router = (app.getHttpAdapter().getInstance() as { _router?: { stack: ExpressLayer[] } })._router;
  const found = new Set<string>();
  for (const layer of router?.stack ?? []) {
    if (!layer.route) continue;
    const { path, methods } = layer.route;
    if (path !== '/v1' && !path.startsWith('/v1/')) continue;
    for (const [method, on] of Object.entries(methods)) if (on) found.add(`${method.toUpperCase()} ${path}`);
  }
  return [...found].sort();
}

describe('installation and product isolation (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'isolation-keys-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
    keys = app.get(KeysService);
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
    await keys.rotate(SYSTEM_ACTOR);
  });

  describe('route coverage', () => {
    it('enumerates at least the known number of /v1 routes', () => {
      expect(enumerateV1Routes(app).length).toBeGreaterThanOrEqual(MIN_V1_ROUTES);
    });

    it('classifies every /v1 route, and lists no route that no longer exists', () => {
      const actual = enumerateV1Routes(app);
      const classified = Object.keys(CLASSIFICATION).sort();
      const unclassified = actual.filter((r) => !classified.includes(r));
      const stale = classified.filter((r) => !actual.includes(r));
      // Compared as messages so a failure names the offending routes.
      expect({ unclassified, stale }).toEqual({ unclassified: [], stale: [] });
    });
  });

  // Two clients, each with an activated installation (and so a licence).
  async function twoInstallations() {
    const a = await activatedInstallation(db, keys);
    const b = await activatedInstallation(db, keys);
    return { a, b };
  }
  function signed(i: ActivatedInstallation, o: SignedOptions) {
    const r = signedRequest(i, o);
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  }
  const installationRow = async (id: string) =>
    (await db.select().from(schema.installation).where(eq(schema.installation.id, id)))[0];

  describe('public routes', () => {
    it('GET /v1/keys returns key material only: no client, installation or subscription data', async () => {
      const { a, b } = await twoInstallations();
      const res = await http().get('/v1/keys').expect(200);
      const text = JSON.stringify(res.body);
      expect(Object.keys(res.body).sort()).toEqual(['format', 'key_id', 'payload', 'signature']);
      for (const secret of [a.installationId, b.installationId, a.seed.clientId, b.seed.clientId, a.seed.subscriptionId, b.seed.subscriptionId, a.publicKey, b.publicKey]) {
        expect(text).not.toContain(secret);
      }
    });

    it('POST /v1/installations/activate with an unknown code reveals nothing about existing installations', async () => {
      const { a } = await twoInstallations();
      const res = await http()
        .post('/v1/installations/activate')
        .send({ code: 'XXXX-XXXX-XXXX', publicKey: a.publicKey, name: 'x' });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(JSON.stringify(res.body)).not.toContain(a.installationId);
      expect(JSON.stringify(res.body)).not.toContain(a.seed.clientId);
    });
  });

  describe('installation routes (GET /v1/license, POST /v1/heartbeat)', () => {
    it('GET /v1/license: each installation gets its own licence only', async () => {
      const { a, b } = await twoInstallations();
      const ra = await signed(a, { path: '/v1/license' }).expect(200);
      const rb = await signed(b, { path: '/v1/license' }).expect(200);
      expect(ra.body.payload.installation_id).toBe(a.installationId);
      expect(rb.body.payload.installation_id).toBe(b.installationId);
      expect(JSON.stringify(ra.body)).not.toContain(b.installationId);
      expect(JSON.stringify(ra.body)).not.toContain(b.seed.clientId);
      expect(JSON.stringify(rb.body)).not.toContain(a.installationId);
    });

    it('GET /v1/license: A claiming B\'s id with A\'s key is refused and nothing of B is returned', async () => {
      const { a, b } = await twoInstallations();
      const res = await signed(a, { path: '/v1/license', installationId: b.installationId });
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).not.toContain(b.seed.clientId);
      expect(res.body.payload).toBeUndefined();
    });

    it('POST /v1/heartbeat: A\'s heartbeat changes A\'s row and leaves B\'s untouched', async () => {
      const { a, b } = await twoInstallations();
      const bBefore = await installationRow(b.installationId);
      const res = await signed(a, { method: 'POST', path: '/v1/heartbeat', body: '{"version":"9.9.9"}' }).expect(200);
      expect(JSON.stringify(res.body)).not.toContain(b.installationId);
      const aAfter = await installationRow(a.installationId);
      expect(aAfter.version).toBe('9.9.9');
      expect(aAfter.lastHeartbeatAt).not.toBeNull();
      expect(await installationRow(b.installationId)).toEqual(bBefore);
    });

    it('POST /v1/heartbeat: A claiming B\'s id with A\'s key is refused and B is untouched', async () => {
      const { a, b } = await twoInstallations();
      const bBefore = await installationRow(b.installationId);
      const res = await signed(a, { method: 'POST', path: '/v1/heartbeat', body: '{"version":"6.6.6"}', installationId: b.installationId });
      expect(res.status).toBe(401);
      expect(await installationRow(b.installationId)).toEqual(bBefore);
    });
  });

  describe('product-token routes', () => {
    async function tokenFor(productId: string, role: ServiceTokenRole) {
      const token = newServiceToken();
      await db.insert(schema.serviceToken).values({ productId, role, name: 'isolation', tokenHash: hashServiceToken(token) });
      return token;
    }
    // A second product that the SAME client also subscribes to, with different
    // modules, so a query that ignores the product returns visibly wrong data.
    async function secondProductFor(first: Seed) {
      const key = `other_${Math.random().toString(36).slice(2, 8)}`;
      const [product] = await db.insert(schema.product).values({ key, name: 'Drugi' }).returning();
      await db.insert(schema.productModule).values([
        { productId: product.id, key: 'other.core', name: 'Core', core: true },
        { productId: product.id, key: 'other.extra', name: 'Extra' },
      ]);
      const [plan] = await db
        .insert(schema.plan)
        .values({ productId: product.id, name: 'P', modules: ['other.extra'], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' })
        .returning();
      const [sub] = await db
        .insert(schema.subscription)
        .values({
          clientId: first.clientId,
          productId: product.id,
          planId: plan.id,
          status: 'active',
          currentPeriodStart: new Date(Date.now() - 86_400_000),
          currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30),
        })
        .returning();
      return { productId: product.id, productKey: key, subscriptionId: sub.id, clientId: first.clientId };
    }
    const manifestBody = (version: string) => ({
      version,
      modules: [{ key: 'isol.core', name: 'Core', depends_on: [], core: true, remote_toggle: false, required_by_profile: [] }],
      limit_types: [],
      metric_types: [],
      expiry_modes: ['hard_lock'],
    });

    it('POST /v1/products/:productKey/manifests: X\'s token writes X only and cannot touch Y', async () => {
      const x = await seedSubscription(db, { now: new Date() });
      const y = await seedSubscription(db, { now: new Date() });
      const tx = await tokenFor(x.productId, 'product_publisher');

      const denied = await http().post(`/v1/products/${y.productKey}/manifests`).set(bearer(tx)).send(manifestBody('1.0.0'));
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('forbidden_product');
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);

      const ok = await http().post(`/v1/products/${x.productKey}/manifests`).set(bearer(tx)).send(manifestBody('1.0.0'));
      expect(ok.status).toBe(201);
      const rows = await db.select().from(schema.productManifest);
      expect(rows.map((r) => r.productId)).toEqual([x.productId]);
    });

    it('GET /v1/products/:productKey/changes: X\'s token never returns Y\'s changes', async () => {
      const x = await seedSubscription(db, { now: new Date() });
      const y = await seedSubscription(db, { now: new Date() });
      for (const s of [x, y]) {
        await db.insert(schema.subscriptionChange).values({ productId: s.productId, clientId: s.clientId, subscriptionId: s.subscriptionId, kind: 'created' });
      }
      const tx = await tokenFor(x.productId, 'hosted_service');

      const own = await http().get(`/v1/products/${x.productKey}/changes`).set(bearer(tx)).expect(200);
      expect(own.body.changes).toHaveLength(1);
      expect(JSON.stringify(own.body)).not.toContain(y.clientId);
      expect(JSON.stringify(own.body)).not.toContain(y.subscriptionId);

      const foreign = await http().get(`/v1/products/${y.productKey}/changes`).set(bearer(tx));
      expect(foreign.status).toBe(403);
      expect(JSON.stringify(foreign.body)).not.toContain(y.clientId);
    });

    it('POST /v1/licenses/check: a client subscribed to both products gets only the token product\'s rights', async () => {
      const x = await seedSubscription(db, { now: new Date() });
      const y = await secondProductFor(x);
      const tx = await tokenFor(x.productId, 'hosted_service');
      const ty = await tokenFor(y.productId, 'hosted_service');

      const rx = await http().post('/v1/licenses/check').set(bearer(tx)).send({ clientId: x.clientId }).expect(200);
      expect(rx.body.modules).toEqual(['kds', 'pos']);
      expect(rx.body.modules).not.toContain('other.extra');
      expect(JSON.stringify(rx.body.signed)).not.toContain('other.');

      const ry = await http().post('/v1/licenses/check').set(bearer(ty)).send({ clientId: x.clientId }).expect(200);
      expect(ry.body.modules).toEqual(['other.core', 'other.extra']);
      expect(ry.body.modules).not.toContain('kds');
    });

    it('POST /v1/licenses/check: a client that only subscribes to Y is "none" for X\'s token', async () => {
      const x = await seedSubscription(db, { now: new Date() });
      const y = await seedSubscription(db, { now: new Date() });
      const tx = await tokenFor(x.productId, 'hosted_service');
      const res = await http().post('/v1/licenses/check').set(bearer(tx)).send({ clientId: y.clientId }).expect(200);
      const { signed, ...answer } = res.body;
      expect(answer).toEqual({ status: 'none', modules: [], limits: {} });
      // The signed statement leaks no more than the unsigned one: it names the token's product only.
      expect(signed.payload).toMatchObject({ result: 'none', product: x.productKey, modules: [], limits: {} });
    });
  });
});
