import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

const ROLES = ['owner', 'sales', 'support', 'finance', 'readonly'];
const FORBIDDEN = ['passwordHash', 'password_hash', 'totpSecret', 'totp_secret', 'totpLastStep', 'tokenHash', 'token_hash', 'PRIVATE KEY'];

const mod = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: `Modul ${key}`,
  depends_on: [],
  core: false,
  remote_toggle: false,
  required_by_profile: [],
  ...extra,
});
const manifest = (version: string, modules: unknown[], limits: unknown[]) => ({
  version,
  modules,
  limit_types: limits,
  metric_types: [],
  expiry_modes: ['hard_lock', 'safe_mode'],
});

describe('GET /admin/v1/products/:id/catalogue (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const get = (url: string, h: { Authorization: string }) => http().get(url).set(h);
  const cache = new Map<string, { Authorization: string }>();
  let ownerTotp: { secret: string } | undefined;

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    cache.clear();
    ownerTotp = undefined;
  });

  async function auth(role: string) {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    if (role === 'owner') ownerTotp = { secret: op.totpSecret };
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }

  // Publishes through the real endpoints so the catalogue rows are what production writes.
  async function publishAll(productKey: string, bodies: object[]) {
    const [p] = await db.insert(schema.product).values({ key: productKey, name: productKey }).returning();
    const owner = await auth('owner');
    const totp = await totpFor(ownerTotp!.secret);
    const minted = await http()
      .post(`/admin/v1/products/${p.id}/service-tokens`)
      .set(owner)
      .set('X-TOTP', totp)
      .send({ role: 'product_publisher', name: 'ci' })
      .expect(201);
    for (const body of bodies) {
      await http()
        .post(`/v1/products/${productKey}/manifests`)
        .set({ Authorization: `Bearer ${minted.body.token}` })
        .send(body)
        .expect(201);
    }
    return p;
  }

  it('requires a session', async () => {
    await http().get('/admin/v1/products/00000000-0000-4000-8000-000000000000/catalogue').expect(401);
  });

  it('after v1.0.0 and v1.1.0 (which drops a module) lists the dropped module as deprecated and both manifests, newest first', async () => {
    const p = await publishAll('hotel', [
      manifest(
        '1.0.0',
        [mod('hotel.core', { core: true, description: 'Jezgro' }), mod('hotel.website', { depends_on: ['hotel.core'], description: 'Sajt', remote_toggle: true })],
        [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }],
      ),
      manifest('1.1.0', [mod('hotel.core', { core: true, description: 'Novo jezgro' })], [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }]),
    ]);
    const res = await get(`/admin/v1/products/${p.id}/catalogue`, await auth('readonly')).expect(200);

    expect(res.body.modules).toEqual([
      { key: 'hotel.core', name: 'Modul hotel.core', description: 'Novo jezgro', dependsOn: [], core: true, remoteToggle: false, requiredByProfile: [], deprecated: false },
      // Dropped by 1.1.0: still listed, flagged, and its description is null
      // because the newest manifest no longer carries the module.
      { key: 'hotel.website', name: 'Modul hotel.website', description: null, dependsOn: ['hotel.core'], core: false, remoteToggle: true, requiredByProfile: [], deprecated: true },
    ]);
    expect(res.body.limitTypes).toEqual([{ key: 'rooms', name: 'Sobe', unit: 'rooms', deprecated: false }]);
    expect(res.body.manifests.map((m: { version: string }) => m.version)).toEqual(['1.1.0', '1.0.0']);
    expect(res.body.manifests[0].publishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    const json = JSON.stringify(res.body);
    for (const f of FORBIDDEN) expect(json).not.toContain(f);
  });

  it('sorts modules and limit types by key and caps manifests at 20', async () => {
    const [p] = await db.insert(schema.product).values({ key: 'big', name: 'big' }).returning();
    await db.insert(schema.productModule).values([
      { productId: p.id, key: 'b', name: 'B' },
      { productId: p.id, key: 'a', name: 'A' },
    ]);
    await db.insert(schema.productLimitType).values([
      { productId: p.id, key: 'z', name: 'Z', unit: 'u' },
      { productId: p.id, key: 'y', name: 'Y', unit: 'u' },
    ]);
    const base = Date.parse('2030-01-01T00:00:00Z');
    await db.insert(schema.productManifest).values(
      Array.from({ length: 25 }, (_, i) => ({
        productId: p.id,
        version: `1.0.${i}`,
        content: { modules: [] },
        createdAt: new Date(base + i * 1000),
      })),
    );
    const res = await get(`/admin/v1/products/${p.id}/catalogue`, await auth('readonly')).expect(200);
    expect(res.body.modules.map((m: { key: string }) => m.key)).toEqual(['a', 'b']);
    expect(res.body.limitTypes.map((l: { key: string }) => l.key)).toEqual(['y', 'z']);
    expect(res.body.manifests).toHaveLength(20);
    expect(res.body.manifests[0].version).toBe('1.0.24');
  });

  it('a product with no manifest returns empty arrays', async () => {
    const [p] = await db.insert(schema.product).values({ key: 'empty', name: 'empty' }).returning();
    const res = await get(`/admin/v1/products/${p.id}/catalogue`, await auth('readonly')).expect(200);
    expect(res.body).toEqual({ modules: [], limitTypes: [], manifests: [] });
  });

  it('does not show another product\'s modules', async () => {
    const other = await publishAll('other', [manifest('1.0.0', [mod('other.core', { core: true })], [])]);
    const [p] = await db.insert(schema.product).values({ key: 'mine', name: 'mine' }).returning();
    const res = await get(`/admin/v1/products/${p.id}/catalogue`, await auth('readonly')).expect(200);
    expect(res.body).toEqual({ modules: [], limitTypes: [], manifests: [] });
    expect(other.id).not.toBe(p.id);
  });

  it('unknown product and malformed id are 404 product_not_found', async () => {
    const h = await auth('readonly');
    const a = await http().get('/admin/v1/products/00000000-0000-4000-8000-000000000000/catalogue').set(h).expect(404);
    expect(a.body.code).toBe('product_not_found');
    await http().get('/admin/v1/products/not-a-uuid/catalogue').set(h).expect(404);
  });

  it.each(ROLES)('role %s (product.read is seeded for all five) gets 200', async (role) => {
    const [p] = await db.insert(schema.product).values({ key: `p_${role}`, name: 'p' }).returning();
    await get(`/admin/v1/products/${p.id}/catalogue`, await auth(role)).expect(200);
  });
});
