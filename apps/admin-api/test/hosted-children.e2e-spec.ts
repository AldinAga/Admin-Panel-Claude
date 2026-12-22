import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { generateSigningKeyPair } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashCode } from '../src/installations/activation-code';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription, type Seed } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

// What a hosted child product (POS cloud-api) may do with its hosted_service
// token beyond the change feed: read its own clients and ask for an on-prem
// installation for one of them.
describe('hosted-service API for children (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hosted-children-keys-e2e-'));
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
  });

  async function tokenFor(productId: string, role: ServiceTokenRole = 'hosted_service', name = 'pos-cloud-api') {
    const token = newServiceToken();
    const [row] = await db
      .insert(schema.serviceToken)
      .values({ productId, role, name, tokenHash: hashServiceToken(token) })
      .returning();
    return { token, id: row.id };
  }
  const getClient = (productKey: string, clientId: string, token?: string) =>
    http().get(`/v1/products/${productKey}/clients/${clientId}`).set(token ? bearer(token) : {});
  const requestInstallation = (productKey: string, body: unknown, token?: string) =>
    http().post(`/v1/products/${productKey}/installations`).set(token ? bearer(token) : {}).send(body as object);
  const setOverrides = (subscriptionId: string, limitOverrides: Record<string, number | null>) =>
    db.update(schema.subscription).set({ limitOverrides }).where(eq(schema.subscription.id, subscriptionId));

  // A second product on the SAME client, so a lookup that ignores the product
  // returns visibly wrong data.
  async function otherProductSubscription(clientId: string, status = 'active') {
    const key = `other_${Math.random().toString(36).slice(2, 8)}`;
    const [product] = await db.insert(schema.product).values({ key, name: 'Drugi' }).returning();
    const [plan] = await db
      .insert(schema.plan)
      .values({ productId: product.id, name: 'P', modules: [], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' })
      .returning();
    await db.insert(schema.subscription).values({
      clientId,
      productId: product.id,
      planId: plan.id,
      status,
      currentPeriodStart: new Date(Date.now() - 86_400_000),
      currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30),
    });
    return { productId: product.id, productKey: key };
  }

  describe('GET /v1/products/:productKey/clients/:clientId', () => {
    async function richClient(s: Seed) {
      await db
        .update(schema.client)
        .set({ name: 'Restoran Test', legalName: 'Test d.o.o.', pib: '123456789', contactEmail: 'vlasnik@example.com', address: 'Ulica 1, Beograd', notes: 'interno', sefId: 'sef-1' })
        .where(eq(schema.client.id, s.clientId));
    }

    it('returns the client of a subscription to the token\'s product, with only the fields a child needs', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      await richClient(s);
      const { token } = await tokenFor(s.productId);

      const res = await getClient(s.productKey, s.clientId, token).expect(200);
      expect(res.body).toEqual({
        id: s.clientId,
        name: 'Restoran Test',
        legalName: 'Test d.o.o.',
        pib: '123456789',
        email: 'vlasnik@example.com',
        address: 'Ulica 1, Beograd',
        status: 'active',
      });
    });

    it('a client that only holds another product\'s subscription -> 404 client_not_found, never its data', async () => {
      const pos = await seedSubscription(db, { now: new Date() });
      const hotel = await seedSubscription(db, { now: new Date() }); // its own client and product
      await richClient(hotel);
      const { token } = await tokenFor(pos.productId);

      const res = await getClient(pos.productKey, hotel.clientId, token).expect(404);
      expect(res.body.code).toBe('client_not_found');
      expect(JSON.stringify(res.body)).not.toContain('Restoran Test');
    });

    it('a client with a subscription to both products is visible to each token, through its own product only', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const other = await otherProductSubscription(a.clientId);
      const { token } = await tokenFor(other.productId);
      await getClient(other.productKey, a.clientId, token).expect(200);
    });

    it('a cancelled-only subscription still counts as a relationship (a child must be able to read a client it served)', async () => {
      const s = await seedSubscription(db, { now: new Date(), status: 'cancelled' });
      const { token } = await tokenFor(s.productId);
      await getClient(s.productKey, s.clientId, token).expect(200);
    });

    it('an unknown or malformed client id -> 404 client_not_found', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const { token } = await tokenFor(s.productId);
      const missing = await getClient(s.productKey, '00000000-0000-4000-8000-0000000000aa', token).expect(404);
      expect(missing.body.code).toBe('client_not_found');
      const bad = await getClient(s.productKey, 'nije-uuid', token).expect(404);
      expect(bad.body.code).toBe('client_not_found');
    });

    it('a token of another product -> 403 forbidden_product; a publisher token -> 403 forbidden_role; no token -> 401', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      const tb = await tokenFor(b.productId);
      expect((await getClient(a.productKey, a.clientId, tb.token).expect(403)).body.code).toBe('forbidden_product');
      const pub = await tokenFor(a.productId, 'product_publisher');
      expect((await getClient(a.productKey, a.clientId, pub.token).expect(403)).body.code).toBe('forbidden_role');
      await getClient(a.productKey, a.clientId).expect(401);
    });
  });

  describe('POST /v1/products/:productKey/installations', () => {
    const body = (s: Seed, name = 'Lokal 1') => ({ clientId: s.clientId, name });

    it('creates an on_prem installation on the client\'s live subscription and shows the code once', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const { token } = await tokenFor(s.productId);

      const res = await requestInstallation(s.productKey, body(s), token).expect(201);
      expect(Object.keys(res.body).sort()).toEqual(['activationCode', 'activationCodeExpiresAt', 'installationId']);

      const [inst] = await db.select().from(schema.installation).where(eq(schema.installation.id, res.body.installationId));
      expect(inst).toMatchObject({ subscriptionId: s.subscriptionId, kind: 'on_prem', name: 'Lokal 1', status: 'pending' });
      const [code] = await db.select().from(schema.activationCode).where(eq(schema.activationCode.installationId, inst.id));
      expect(Buffer.from(code.codeHash).equals(Buffer.from(hashCode(res.body.activationCode)))).toBe(true);
      expect(JSON.stringify(await db.select().from(schema.auditEvent))).not.toContain(res.body.activationCode);
    });

    it('the code works on POST /v1/installations/activate', async () => {
      await app.get(KeysService).rotate(SYSTEM_ACTOR);
      const s = await seedSubscription(db, { now: new Date() });
      const { token } = await tokenFor(s.productId);
      const created = await requestInstallation(s.productKey, body(s), token).expect(201);

      const res = await http()
        .post('/v1/installations/activate')
        .send({ code: created.body.activationCode, publicKey: generateSigningKeyPair().publicKey })
        .expect(200);
      expect(res.body.installationId).toBe(created.body.installationId);
      const [inst] = await db.select().from(schema.installation).where(eq(schema.installation.id, created.body.installationId));
      expect(inst.status).toBe('active');
    });

    it('respects the installations limit: with a limit of 1 the second request -> 409 installation_limit', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      await setOverrides(s.subscriptionId, { installations: 1 });
      const { token } = await tokenFor(s.productId);

      await requestInstallation(s.productKey, body(s, 'Prva'), token).expect(201);
      const second = await requestInstallation(s.productKey, body(s, 'Druga'), token).expect(409);
      expect(second.body.code).toBe('installation_limit');
      expect(await db.select().from(schema.installation)).toHaveLength(1);
    });

    it('a client with only another product\'s subscription -> 404 client_not_found and nothing is created', async () => {
      const pos = await seedSubscription(db, { now: new Date() });
      const hotel = await seedSubscription(db, { now: new Date() });
      const { token } = await tokenFor(pos.productId);

      const res = await requestInstallation(pos.productKey, body(hotel), token).expect(404);
      expect(res.body.code).toBe('client_not_found');
      expect(await db.select().from(schema.installation)).toHaveLength(0);
    });

    it('attaches to the token\'s product subscription, not the client\'s other one', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const other = await otherProductSubscription(a.clientId);
      const { token } = await tokenFor(other.productId);
      const res = await requestInstallation(other.productKey, body(a), token).expect(201);
      const [inst] = await db.select().from(schema.installation).where(eq(schema.installation.id, res.body.installationId));
      expect(inst.subscriptionId).not.toBe(a.subscriptionId);
    });

    it('a suspended or past_due subscription -> 409 subscription_not_live; a cancelled-only client has no live subscription -> 409 too', async () => {
      for (const status of ['suspended', 'past_due', 'cancelled']) {
        await resetDb(db);
        const s = await seedSubscription(db, { now: new Date(), status });
        const { token } = await tokenFor(s.productId);
        const res = await requestInstallation(s.productKey, body(s), token).expect(409);
        expect(res.body.code).toBe('subscription_not_live');
      }
    });

    it('a product that is not delivered on-prem -> delivery_kind_not_allowed', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      await db.update(schema.product).set({ deliveryKinds: ['hosted'] }).where(eq(schema.product.id, s.productId));
      const { token } = await tokenFor(s.productId);
      const res = await requestInstallation(s.productKey, body(s), token);
      expect([409, 422]).toContain(res.status);
      expect(res.body.code).toBe('delivery_kind_not_allowed');
    });

    it('writes an audit row whose actor is the service token, with its name', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const { token, id } = await tokenFor(s.productId, 'hosted_service', 'pos-cloud-api');
      const res = await requestInstallation(s.productKey, body(s), token).expect(201);

      const [event] = (await db.select().from(schema.auditEvent)).filter((e) => e.action === 'installation.create');
      expect(event).toMatchObject({ actorType: 'service', actorId: id, entityType: 'installation', entityId: res.body.installationId });
      expect(JSON.stringify(event.after)).toContain('servisni token pos-cloud-api');
    });

    it('rejects an unknown field (a kind or productId cannot be smuggled in), a bad clientId and a missing name', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const { token } = await tokenFor(s.productId);
      await requestInstallation(s.productKey, { ...body(s), kind: 'hosted' }, token).expect(422);
      await requestInstallation(s.productKey, { clientId: 'x', name: 'L' }, token).expect(422);
      await requestInstallation(s.productKey, { clientId: s.clientId }, token).expect(422);
      expect(await db.select().from(schema.installation)).toHaveLength(0);
    });

    it('a publisher token -> 403 forbidden_role; another product\'s token -> 403 forbidden_product; no token -> 401', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      const pub = await tokenFor(a.productId, 'product_publisher');
      expect((await requestInstallation(a.productKey, body(a), pub.token).expect(403)).body.code).toBe('forbidden_role');
      const tb = await tokenFor(b.productId);
      expect((await requestInstallation(a.productKey, body(a), tb.token).expect(403)).body.code).toBe('forbidden_product');
      await requestInstallation(a.productKey, body(a)).expect(401);
      expect(await db.select().from(schema.installation)).toHaveLength(0);
    });

    // A refused child used to leave no trace in the log. Each rejection is one WARN line:
    // method, path without query, status, code - and nothing a caller sent.
    it('logs each rejection as one WARN line (method, path, status, code) without the token, the body or the query', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      const pub = await tokenFor(a.productId, 'product_publisher');
      const other = await tokenFor(b.productId);
      const good = await tokenFor(a.productId);
      const unknown = newServiceToken();
      const secretEmail = 'tajna.osoba@example.com';
      const path = `/v1/products/${a.productKey}/installations`;
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const lines = () => warn.mock.calls.map((c) => c.map(String).join(' '));
      try {
        const cases: Array<{ token?: string; body: object; query?: string; status: number; code?: string }> = [
          { token: unknown, body: { ...body(a), email: secretEmail }, query: '?activation=SECRETQUERY', status: 401, code: 'token_invalid' },
          { token: pub.token, body: body(a), status: 403, code: 'forbidden_role' },
          { token: other.token, body: body(a), status: 403, code: 'forbidden_product' },
          { token: good.token, body: body(b, secretEmail), status: 404, code: 'client_not_found' },
          { token: good.token, body: { clientId: 'x', name: secretEmail }, status: 422 },
        ];
        for (const c of cases) {
          warn.mockClear();
          const res = await http().post(`${path}${c.query ?? ''}`).set(bearer(c.token!)).send(c.body).expect(c.status);
          const code = c.code ?? res.body.code;
          expect(code).toEqual(expect.any(String));
          expect(lines()).toEqual([`POST ${path} ${c.status} ${code}`]);
        }
        // No token at all: still logged, still without anything the caller sent.
        warn.mockClear();
        await http().post(path).send(body(a)).expect(401);
        expect(lines()).toEqual([`POST ${path} 401 token_invalid`]);
        // A path of any length is cut to its first 200 characters, so one anonymous request cannot flood the log.
        warn.mockClear();
        const long = `/v1/products/${'a'.repeat(300)}/installations`;
        await http().post(`${long}?q=1`).send(body(a)).expect(401);
        expect(lines()).toEqual([`POST ${long.slice(0, 200)} 401 token_invalid`]);
        expect(lines()[0]).toHaveLength('POST  401 token_invalid'.length + 200);
        // An unknown route is scanner noise and stays quiet.
        warn.mockClear();
        await http().get('/v1/does-not-exist').expect(404);
        expect(lines()).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    });
  });
});
