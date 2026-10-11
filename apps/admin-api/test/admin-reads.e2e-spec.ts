import { INestApplication } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desc, eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const ROLES = ['owner', 'sales', 'support', 'finance', 'readonly'];
const FORBIDDEN = ['passwordHash', 'password_hash', 'totpSecret', 'totp_secret', 'totpLastStep', 'tokenHash', 'token_hash', 'PRIVATE KEY'];
const noSecrets = (body: unknown) => {
  const json = JSON.stringify(body);
  for (const f of FORBIDDEN) expect(json).not.toContain(f);
};

describe('operator, service token and signing key reads (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const cache = new Map<string, { Authorization: string }>();

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'admin-reads-keys-e2e-'));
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
    cache.clear();
  });

  // Resolved before a request is built: supertest binds its server on creation.
  async function auth(role: string) {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role], name: `Ime ${role}` });
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }
  const get = (url: string, h: { Authorization: string }) => http().get(url).set(h);
  const newProduct = async (key: string) => (await db.insert(schema.product).values({ key, name: key }).returning())[0];
  const newToken = async (productId: string, name: string, createdAt: Date, role = 'product_publisher') =>
    (
      await db
        .insert(schema.serviceToken)
        .values({ productId, role, name, tokenHash: Buffer.from(`${name}-${productId}`), createdAt })
        .returning()
    )[0];

  describe('GET /admin/v1/operators', () => {
    it('requires a session', async () => {
      await http().get('/admin/v1/operators').expect(401);
    });

    it('lists operators with roles, createdAt and lastLoginAt (null until a session exists), never secrets', async () => {
      const owner = await auth('owner'); // logs in, so owner has a session
      const idle = await seedOperator(db, { email: 'idle@example.com', roles: ['sales', 'support'], name: 'Neaktivan' });
      const res = await get('/admin/v1/operators', owner).expect(200);
      noSecrets(res.body);
      expect(res.body.nextCursor).toBeNull();
      const byEmail = Object.fromEntries(res.body.items.map((i: { email: string }) => [i.email, i]));
      expect(Object.keys(byEmail['owner@example.com']).sort()).toEqual(
        ['createdAt', 'displayName', 'email', 'id', 'lastLoginAt', 'roles', 'status'],
      );
      const [session] = await db.select().from(schema.operatorSession);
      // Derived from absolute_expires_at (set from the app clock at login), so it
      // equals created_at only to within the clock difference between the two.
      const drift = Math.abs(new Date(byEmail['owner@example.com'].lastLoginAt).getTime() - session.createdAt.getTime());
      expect(drift).toBeLessThan(5_000);
      expect(byEmail['owner@example.com'].displayName).toBe('Ime owner');
      expect(byEmail['owner@example.com'].roles).toEqual(['owner']);
      expect(byEmail['idle@example.com']).toMatchObject({ id: idle.id, lastLoginAt: null, roles: ['sales', 'support'], status: 'active' });
    });

    it('lastLoginAt is the newest of several sessions', async () => {
      const owner = await auth('owner');
      const [op] = await db.select().from(schema.operator).where(eq(schema.operator.email, 'owner@example.com'));
      const newest = new Date(Date.now() + 3_600_000);
      await db.insert(schema.operatorSession).values({
        operatorId: op.id,
        tokenHash: Buffer.from('later-session'),
        expiresAt: new Date(newest.getTime() + 3_600_000),
        absoluteExpiresAt: new Date(newest.getTime() + 24 * 3_600_000),
        createdAt: newest,
      });
      const res = await get(`/admin/v1/operators/${op.id}`, owner).expect(200);
      expect(res.body.lastLoginAt).toBe(newest.toISOString());
    });

    // A refresh swaps the session row for a new one that keeps the absolute
    // deadline, so only the deadline (minus the 24 h lifetime) still names the
    // moment of the actual login.
    it('lastLoginAt counts logins only: a refresh does not move it', async () => {
      const op = await seedOperator(db, { email: 'refresher@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      const h = { Authorization: `Bearer ${token}` };
      // Pretend the login happened an hour ago, so the renewal below is clearly later.
      await db.execute(sql`UPDATE operator_session SET created_at = created_at - interval '1 hour', absolute_expires_at = absolute_expires_at - interval '1 hour' WHERE operator_id = ${op.id}`);
      const before = (await get(`/admin/v1/operators/${op.id}`, h).expect(200)).body.lastLoginAt;
      const renewal = await http().post('/admin/v1/auth/refresh').set(h).expect(200);
      const [renewed] = await db.select().from(schema.operatorSession).where(eq(schema.operatorSession.operatorId, op.id)).orderBy(desc(schema.operatorSession.createdAt)).limit(1);
      expect(renewed.createdAt.getTime()).toBeGreaterThan(new Date(before).getTime() + 30 * 60_000);
      const after = (await get(`/admin/v1/operators/${op.id}`, { Authorization: `Bearer ${renewal.body.token}` }).expect(200)).body.lastLoginAt;
      expect(after).toBe(before);
    });

    it('paginates with a keyset cursor, newest first, without repeats', async () => {
      const owner = await auth('owner');
      for (let i = 0; i < 4; i++) await seedOperator(db, { email: `extra${i}@example.com`, roles: ['readonly'] });
      const first = await get('/admin/v1/operators?limit=2', owner).expect(200);
      expect(first.body.items).toHaveLength(2);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await get(`/admin/v1/operators?limit=2&cursor=${first.body.nextCursor}`, owner).expect(200);
      const third = await get(`/admin/v1/operators?limit=2&cursor=${second.body.nextCursor}`, owner).expect(200);
      const ids = [...first.body.items, ...second.body.items, ...third.body.items].map((i: { id: string }) => i.id);
      expect(ids).toHaveLength(5);
      expect(new Set(ids).size).toBe(5);
      expect(third.body.nextCursor).toBeNull();
      await get('/admin/v1/operators?cursor=garbage', owner).expect(400);
    });

    it('get by id returns the operator; unknown or malformed id is 404 operator_not_found', async () => {
      const owner = await auth('owner');
      const other = await seedOperator(db, { email: 'other@example.com', roles: ['finance'], status: 'disabled' });
      const res = await get(`/admin/v1/operators/${other.id}`, owner).expect(200);
      noSecrets(res.body);
      expect(res.body).toMatchObject({ id: other.id, email: 'other@example.com', status: 'disabled', roles: ['finance'], lastLoginAt: null });
      const missing = await get('/admin/v1/operators/00000000-0000-4000-8000-000000000000', owner).expect(404);
      expect(missing.body.code).toBe('operator_not_found');
      await get('/admin/v1/operators/not-a-uuid', owner).expect(404);
    });

    it.each(ROLES)('role %s: only owner (operator.manage) may read', async (role) => {
      const h = await auth(role);
      await auth('owner');
      const [op] = await db.select().from(schema.operator).where(eq(schema.operator.email, 'owner@example.com'));
      const want = role === 'owner' ? 200 : 403;
      await get('/admin/v1/operators', h).expect(want);
      await get(`/admin/v1/operators/${op.id}`, h).expect(want);
    });
  });

  describe('GET /admin/v1/products/:productId/service-tokens', () => {
    it('requires a session', async () => {
      await http().get('/admin/v1/products/00000000-0000-4000-8000-000000000000/service-tokens').expect(401);
    });

    it('lists only this product\'s tokens, newest first, with revokedAt, and never the hash', async () => {
      const owner = await auth('owner');
      const mine = await newProduct('mine');
      const theirs = await newProduct('theirs');
      const base = Date.now() - 100_000;
      const old = await newToken(mine.id, 'old', new Date(base));
      const fresh = await newToken(mine.id, 'fresh', new Date(base + 50_000), 'hosted_service');
      await newToken(theirs.id, 'foreign', new Date(base + 10_000));
      await db.update(schema.serviceToken).set({ revokedAt: new Date(base + 60_000) }).where(eq(schema.serviceToken.id, old.id));

      const res = await get(`/admin/v1/products/${mine.id}/service-tokens`, owner).expect(200);
      noSecrets(res.body);
      expect(res.body).toEqual({
        items: [
          { id: fresh.id, role: 'hosted_service', name: 'fresh', createdAt: new Date(base + 50_000).toISOString(), revokedAt: null },
          { id: old.id, role: 'product_publisher', name: 'old', createdAt: new Date(base).toISOString(), revokedAt: new Date(base + 60_000).toISOString() },
        ],
      });
    });

    it('a product without tokens returns an empty list; unknown product is 404 product_not_found', async () => {
      const owner = await auth('owner');
      const p = await newProduct('bare');
      expect((await get(`/admin/v1/products/${p.id}/service-tokens`, owner).expect(200)).body).toEqual({ items: [] });
      const res = await get('/admin/v1/products/00000000-0000-4000-8000-000000000000/service-tokens', owner).expect(404);
      expect(res.body.code).toBe('product_not_found');
    });

    it.each(ROLES)('role %s: only owner (service_token.manage) may read', async (role) => {
      const p = await newProduct('perm');
      await get(`/admin/v1/products/${p.id}/service-tokens`, await auth(role)).expect(role === 'owner' ? 200 : 403);
    });
  });

  describe('GET /admin/v1/keys', () => {
    it('requires a session', async () => {
      await http().get('/admin/v1/keys').expect(401);
    });

    it('with no keys returns an empty list and a null issued-at', async () => {
      const res = await get('/admin/v1/keys', await auth('owner')).expect(200);
      expect(res.body).toEqual({ keys: [], latestKeySetIssuedAt: null });
    });

    it('lists keys newest-activated first with public data only, plus the latest key-set time', async () => {
      const owner = await auth('owner');
      await keys.rotate(SYSTEM_ACTOR);
      await keys.rotate(SYSTEM_ACTOR);
      const res = await get('/admin/v1/keys', owner).expect(200);
      noSecrets(res.body);
      expect(res.body.keys).toHaveLength(2);
      const [newest, older] = res.body.keys;
      expect(newest.status).toBe('active');
      expect(newest.activeUntil).toBeNull();
      expect(older.status).toBe('retiring');
      expect(older.activeUntil).not.toBeNull();
      expect(older.retireAfter).not.toBeNull();
      expect(Date.parse(newest.activeFrom)).toBeGreaterThan(Date.parse(older.activeFrom));
      expect(Object.keys(newest).sort()).toEqual(['activeFrom', 'activeUntil', 'keyId', 'publicKey', 'retireAfter', 'status']);
      expect(newest.publicKey).toEqual(expect.any(String));
      const sets = await db.select().from(schema.keySet);
      const latest = sets.map((s) => s.issuedAt.getTime()).sort((a, b) => b - a)[0];
      expect(res.body.latestKeySetIssuedAt).toBe(new Date(latest).toISOString());
    });

    it.each(ROLES)('role %s: only owner (key.rotate) may read', async (role) => {
      await get('/admin/v1/keys', await auth(role)).expect(role === 'owner' ? 200 : 403);
    });
  });
});
