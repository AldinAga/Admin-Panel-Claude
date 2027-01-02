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
  const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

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
    const never = await seedInstallation(db, hotelA.id, 'active');
    await seedInstallation(db, hotelA.id, 'pending');
    const revoked = await seedInstallation(db, hotelA.id, 'revoked');
    await db.update(schema.installation).set({ lastHeartbeatAt: minutesAgo(10) }).where(eq(schema.installation.id, fresh));
    // Never heartbeated and created long ago: silent by the created_at fallback.
    await db.update(schema.installation).set({ createdAt: hoursAgo(2) }).where(eq(schema.installation.id, never));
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
    expect(res.body.installations).toEqual({ pending: 1, active: 3, revoked: 1, silent: 2, silentAfterMinutes: 30 });
    expect(res.body.outbox).toEqual({ pending: 3, stuck: 1 });
    expect(res.body.keys).toEqual({ activeKeyId: null, lastRotationAt: null });
  });

  it('with no data at all everything is zero and the products list is empty', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      clients: { active: 0, archived: 0 },
      subscriptions: [],
      installations: { pending: 0, active: 0, revoked: 0, silent: 0, silentAfterMinutes: 30 },
      outbox: { pending: 0, stuck: 0 },
      keys: { activeKeyId: null, lastRotationAt: null },
      alerts: { channel: 'off', undelivered: 0, gaveUp: 0, abandoned: 0 },
    });
  });

  it('alerts: counts the alerts whose last send failed and those that gave up the quick retries, not delivered ones', async () => {
    await db.insert(schema.alertState).values([
      { key: 'stale:ok', sentAtMs: 1000, attempts: 0 }, // delivered
      { key: 'stale:retrying', attempts: 2, nextTryAtMs: 5000 },
      { key: 'job:gave-up', attempts: 5, gaveUp: true, nextTryAtMs: 9000 },
      { key: 'stale:recovery-failed', sentAtMs: 1000, attempts: 1, nextTryAtMs: 7000 },
    ]);
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.alerts).toEqual({ channel: 'off', undelivered: 3, gaveUp: 1, abandoned: 0 });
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

  it('silent is judged at the 30 minute mark: 29 min is fine, 31 min is silent', async () => {
    const p = await product('hotel');
    const s = await sub((await client('A')).id, p, 'active');
    const ok = await seedInstallation(db, s.id, 'active');
    const late = await seedInstallation(db, s.id, 'active');
    await db.update(schema.installation).set({ lastHeartbeatAt: minutesAgo(29) }).where(eq(schema.installation.id, ok));
    await db.update(schema.installation).set({ lastHeartbeatAt: minutesAgo(31) }).where(eq(schema.installation.id, late));
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.body.installations).toMatchObject({ active: 2, silent: 1, silentAfterMinutes: 30 });
  });

  describe('a never-heartbeated installation is judged from its first licence, not its creation', () => {
    async function withLicence(issuedMinutesAgo: number) {
      const p = await product('hotel');
      const s = await sub((await client('A')).id, p, 'active');
      const inst = await seedInstallation(db, s.id, 'active');
      // Created long ago, so only the licence time can keep it from being silent.
      await db.update(schema.installation).set({ createdAt: hoursAgo(5) }).where(eq(schema.installation.id, inst));
      await db.insert(schema.signingKey).values({ keyId: 'k1', publicKey: 'x', activeFrom: new Date(0) });
      await db.insert(schema.license).values({
        installationId: inst, revision: 1, payload: {}, envelope: {}, keyId: 'k1',
        issuedAt: minutesAgo(issuedMinutesAgo), validUntil: new Date(Date.now() + 86_400_000),
      });
    }

    it('licence issued 5 min ago: not silent', async () => {
      await withLicence(5);
      expect((await get()).body.installations).toMatchObject({ active: 1, silent: 0 });
    });

    it('licence issued 31 min ago: silent', async () => {
      await withLicence(31);
      expect((await get()).body.installations).toMatchObject({ active: 1, silent: 1 });
    });
  });

  it('a hosted installation without heartbeats is never silent', async () => {
    const p = await product('hotel');
    const s = await sub((await client('A')).id, p, 'active');
    const [h] = await db
      .insert(schema.installation)
      .values({ subscriptionId: s.id, kind: 'hosted', name: 'Hosted', status: 'active', createdAt: hoursAgo(5) })
      .returning();
    const res = await get();
    expect(res.body.installations).toMatchObject({ active: 1, silent: 0 });
    expect(h.kind).toBe('hosted');
  });

  it('SILENT_AFTER_MINUTES moves the mark', async () => {
    const saved = process.env.SILENT_AFTER_MINUTES;
    process.env.SILENT_AFTER_MINUTES = '60';
    try {
      const p = await product('hotel');
      const s = await sub((await client('A')).id, p, 'active');
      const ok = await seedInstallation(db, s.id, 'active');
      const late = await seedInstallation(db, s.id, 'active');
      await db.update(schema.installation).set({ lastHeartbeatAt: minutesAgo(45) }).where(eq(schema.installation.id, ok));
      await db.update(schema.installation).set({ lastHeartbeatAt: minutesAgo(61) }).where(eq(schema.installation.id, late));
      const res = await get();
      expect(res.body.installations).toMatchObject({ active: 2, silent: 1, silentAfterMinutes: 60 });
    } finally {
      if (saved === undefined) delete process.env.SILENT_AFTER_MINUTES;
      else process.env.SILENT_AFTER_MINUTES = saved;
    }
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
