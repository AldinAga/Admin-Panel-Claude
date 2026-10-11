import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';
import { seedInstallation } from './license-fixtures';

const ROLES = ['owner', 'sales', 'support', 'finance', 'readonly'];

describe('GET /admin/v1/dashboard (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const cache = new Map<string, { Authorization: string }>();

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    cache.clear();
  });

  async function auth(role: string) {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }
  // Auth is resolved before the request is built: supertest binds its server on creation.
  const get = async (role = 'owner') => {
    const h = await auth(role);
    return http().get('/admin/v1/dashboard').set(h);
  };

  const start = new Date(Date.UTC(2026, 0, 1));
  async function product(key: string) {
    const [p] = await db.insert(schema.product).values({ key, name: key }).returning();
    const [plan] = await db
      .insert(schema.plan)
      .values({ productId: p.id, name: 'Std', modules: [], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' })
      .returning();
    return { ...p, planId: plan.id };
  }
  async function client(name: string, status = 'active') {
    const [c] = await db.insert(schema.client).values({ name, status }).returning();
    return c;
  }
  async function sub(clientId: string, p: { id: string; planId: string }, status: string) {
    const [s] = await db
      .insert(schema.subscription)
      .values({
        clientId,
        productId: p.id,
        planId: p.planId,
        status,
        currentPeriodStart: start,
        currentPeriodEnd: new Date(start.getTime() + 30 * 864e5),
      })
      .returning();
    return s;
  }
  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);

  it('reports every number exactly for known fixtures', async () => {
    const hotel = await product('hotel');
    const pos = await product('pos');
    await product('unused');
    const a = await client('A');
    const b = await client('B');
    const c = await client('C', 'archived');
    const hotelA = await sub(a.id, hotel, 'active');
    await sub(b.id, hotel, 'trial');
    await sub(c.id, hotel, 'suspended');
    await sub(a.id, pos, 'past_due');
    await sub(b.id, pos, 'cancelled'); // counted nowhere

    // active+fresh, active+stale, active+never, pending, revoked (stale)
    const fresh = await seedInstallation(db, hotelA.id, 'active');
    const stale = await seedInstallation(db, hotelA.id, 'active');
    await seedInstallation(db, hotelA.id, 'active');
    await seedInstallation(db, hotelA.id, 'pending');
    const revoked = await seedInstallation(db, hotelA.id, 'revoked');
    await db.update(schema.installation).set({ lastHeartbeatAt: hoursAgo(1) }).where(eq(schema.installation.id, fresh));
    await db.update(schema.installation).set({ lastHeartbeatAt: hoursAgo(30) }).where(eq(schema.installation.id, stale));
    await db.update(schema.installation).set({ lastHeartbeatAt: hoursAgo(90) }).where(eq(schema.installation.id, revoked));

    const ev = (attempts: number, processedAt: Date | null = null) =>
      db.insert(schema.outboxEvent).values({ kind: 'subscription.changed', payload: {}, attempts, processedAt });
    await ev(0);
    await ev(9);
    await ev(10);
    await ev(25, new Date()); // processed: neither pending nor stuck

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.clients).toEqual({ active: 2, archived: 1 });
    expect(res.body.subscriptions).toEqual([
      { productKey: 'hotel', trial: 1, active: 1, pastDue: 0, suspended: 1 },
      { productKey: 'pos', trial: 0, active: 0, pastDue: 1, suspended: 0 },
      { productKey: 'unused', trial: 0, active: 0, pastDue: 0, suspended: 0 },
    ]);
    expect(res.body.installations).toEqual({ pending: 1, active: 3, revoked: 1, silentOver24h: 2 });
    expect(res.body.outbox).toEqual({ pending: 3, stuck: 1 });
    expect(res.body.keys).toEqual({ activeKeyId: null, lastRotationAt: null });
  });

  it('with no data at all everything is zero and the products list is empty', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      clients: { active: 0, archived: 0 },
      subscriptions: [],
      installations: { pending: 0, active: 0, revoked: 0, silentOver24h: 0 },
      outbox: { pending: 0, stuck: 0 },
      keys: { activeKeyId: null, lastRotationAt: null },
    });
  });

  it('keys: the active key id (not a retiring one) and the latest key set issue time', async () => {
    const t = (n: number) => new Date(Date.UTC(2026, 5, n));
    await db.insert(schema.signingKey).values([
      { keyId: 'k-old', publicKey: 'x', activeFrom: t(1), status: 'retiring' },
      { keyId: 'k-new', publicKey: 'y', activeFrom: t(10), status: 'active' },
    ]);
    await db.insert(schema.keySet).values([
      { issuedAt: t(1), envelope: {} },
      { issuedAt: t(10), envelope: {} },
    ]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.keys).toEqual({ activeKeyId: 'k-new', lastRotationAt: t(10).toISOString() });
  });

  it('silentOver24h is judged at the 24 hour mark: 23h is fine, 25h is silent', async () => {
    const p = await product('hotel');
    const s = await sub((await client('A')).id, p, 'active');
    const ok = await seedInstallation(db, s.id, 'active');
    const late = await seedInstallation(db, s.id, 'active');
    await db.update(schema.installation).set({ lastHeartbeatAt: hoursAgo(23) }).where(eq(schema.installation.id, ok));
    await db.update(schema.installation).set({ lastHeartbeatAt: hoursAgo(25) }).where(eq(schema.installation.id, late));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.installations).toMatchObject({ active: 2, silentOver24h: 1 });
  });

  it('every role with client.read gets 200; no session is 401; no secret material in the response', async () => {
    await http().get('/admin/v1/dashboard').expect(401);
    for (const role of ROLES) {
      const res = await get(role);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toMatch(/hash|secret|private|password|token/i);
    }
  });
});
