import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';
import { seedInstallation } from './license-fixtures';

// Every role that can read the dashboard can read its trends (same permission), so the 403 case needs an
// operator whose role lacks client.read. `permissions.e2e-spec.ts` owns the role matrix; here a role name that
// grants nothing is enough to prove the route is gated at all.
describe('GET /admin/v1/dashboard/trends (e2e)', () => {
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
  const get = async (query: string, role = 'owner') => {
    const h = await auth(role);
    return http().get(`/admin/v1/dashboard/trends${query}`).set(h);
  };

  // Noon UTC, `n` days ago: far from either midnight, so a test that straddles a clock tick still lands in the day it means.
  const noonDaysAgo = (n: number) => {
    const t = new Date();
    return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() - n, 12));
  };
  const start = new Date(Date.UTC(2026, 0, 1));

  async function product(key: string) {
    const [p] = await db
      .insert(schema.product)
      .values({ key, name: `Name ${key}` })
      .returning();
    const [plan] = await db
      .insert(schema.plan)
      .values({ productId: p.id, name: 'Std', modules: [], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' })
      .returning();
    return { ...p, planId: plan.id };
  }
  async function client(name: string, createdAt: Date, status = 'active') {
    const [c] = await db.insert(schema.client).values({ name, status, createdAt }).returning();
    return c;
  }
  async function sub(clientId: string, p: { id: string; planId: string }, status: string, createdAt: Date) {
    const [s] = await db
      .insert(schema.subscription)
      .values({
        clientId,
        productId: p.id,
        planId: p.planId,
        status,
        createdAt,
        currentPeriodStart: start,
        currentPeriodEnd: new Date(start.getTime() + 30 * 864e5),
      })
      .returning();
    return s;
  }

  it('returns one point per day, cumulative, matching the rows in the database', async () => {
    const hotel = await product('hotel');
    const pos = await product('pos');
    // Before the 7 day window (day -9), then days -5 and -1; one archived client never counts as active.
    const a = await client('A', noonDaysAgo(9));
    const b = await client('B', noonDaysAgo(5));
    const c = await client('C', noonDaysAgo(1));
    await client('Gone', noonDaysAgo(2), 'archived');

    await sub(a.id, hotel, 'active', noonDaysAgo(9));
    await sub(b.id, hotel, 'trial', noonDaysAgo(3));
    await sub(c.id, pos, 'past_due', noonDaysAgo(0));
    await sub(a.id, pos, 'suspended', noonDaysAgo(4)); // not live
    await sub(b.id, pos, 'cancelled', noonDaysAgo(4)); // not live

    const s1 = await seedInstallation(db, (await sub(c.id, hotel, 'active', noonDaysAgo(2))).id, 'active');
    const s2 = await seedInstallation(db, (await sub(b.id, pos, 'trial', noonDaysAgo(2))).id, 'active');
    await seedInstallation(db, (await sub(a.id, hotel, 'cancelled', noonDaysAgo(8))).id, 'pending');
    // seedInstallation stamps "now"; move the two active ones to the days the test means.
    await db
      .update(schema.installation)
      .set({ createdAt: noonDaysAgo(6) })
      .where(eq(schema.installation.id, s1));
    await db
      .update(schema.installation)
      .set({ createdAt: noonDaysAgo(0) })
      .where(eq(schema.installation.id, s2));

    const res = await get('?days=7');
    expect(res.status).toBe(200);
    expect(res.body.days).toBe(7);
    // Index 0 is day -6, index 6 is today.
    expect(res.body.series.clientsActive).toHaveLength(7);
    expect(res.body.series.clientsActive).toEqual([1, 2, 2, 2, 2, 3, 3]);
    // Live = trial/active/past_due: A-hotel(-9), B-hotel trial(-3), C-hotel(-2), B-pos trial(-2), C-pos(0);
    // the cancelled hotel row (-8) and the suspended/cancelled pos rows never count.
    expect(res.body.series.subscriptionsLive).toEqual([1, 1, 1, 2, 4, 4, 5]);
    expect(res.body.series.installationsActive).toEqual([1, 1, 1, 1, 1, 1, 2]);
    expect(res.body.previous).toEqual({ clientsActive: 1, subscriptionsLive: 1, installationsActive: 0 });

    expect(res.body.byProduct).toEqual([
      { productKey: 'hotel', name: 'Name hotel', live: [1, 1, 1, 2, 3, 3, 3] },
      { productKey: 'pos', name: 'Name pos', live: [0, 0, 0, 0, 1, 1, 2] },
    ]);
  });

  it('the series ends at the live totals that GET /dashboard reports, so the two never disagree', async () => {
    const hotel = await product('hotel');
    const a = await client('A', noonDaysAgo(3));
    await sub(a.id, hotel, 'active', noonDaysAgo(2));
    const h = await auth('owner');
    const summary = await http().get('/admin/v1/dashboard').set(h);
    const trends = await get('?days=30');
    const last = <T>(xs: T[]) => xs[xs.length - 1];
    expect(trends.status).toBe(200);
    expect(trends.body.series.subscriptionsLive).toHaveLength(30);
    expect(last(trends.body.series.clientsActive)).toBe(summary.body.clients.active);
    const s = summary.body.subscriptions[0];
    expect(last(trends.body.byProduct[0].live)).toBe(s.trial + s.active + s.pastDue);
  });

  it('with no data every series is zeros and byProduct is empty', async () => {
    const res = await get('?days=30');
    expect(res.status).toBe(200);
    const zeros = Array(30).fill(0);
    expect(res.body).toEqual({
      days: 30,
      series: { clientsActive: zeros, subscriptionsLive: zeros, installationsActive: zeros },
      previous: { clientsActive: 0, subscriptionsLive: 0, installationsActive: 0 },
      byProduct: [],
    });
  });

  it.each(['', '?days=', '?days=1', '?days=8', '?days=0', '?days=-7', '?days=7.0', '?days=abc', '?days=7&days=30'])(
    'rejects %p with 400 validation_error (days must be 7 or 30)',
    async (query) => {
      const res = await get(query);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('validation_error');
    },
  );

  it('needs a session (401) and the same permission as GET /dashboard (403 without it)', async () => {
    await http().get('/admin/v1/dashboard/trends?days=7').expect(401);
    const op = await seedOperator(db, { email: 'nobody@example.com', roles: [] });
    const token = await loginToken(app, op);
    const res = await http()
      .get('/admin/v1/dashboard/trends?days=7')
      .set({ Authorization: `Bearer ${token}` });
    expect(res.status).toBe(403);
    const summary = await http()
      .get('/admin/v1/dashboard')
      .set({ Authorization: `Bearer ${token}` });
    expect(summary.status).toBe(403);
    for (const role of ['owner', 'sales', 'support', 'finance', 'readonly']) {
      expect((await get('?days=7', role)).status).toBe(200);
    }
  });
});
