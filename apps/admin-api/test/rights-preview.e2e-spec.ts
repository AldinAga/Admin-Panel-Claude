import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Db, withTransaction } from '../src/db/database.module';
import { storedSubscriptionRights } from '../src/plans/subscription-rights';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, nonLoginAudit, seedOperator } from './app-harness';
import { resetDb } from './db-harness';
import { seedInstallation } from './license-fixtures';

const ROLES = ['owner', 'sales', 'support', 'finance', 'readonly'];

describe('subscriptions list and rights preview (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const cache = new Map<string, { Authorization: string }>();
  let H: { Authorization: string };

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    cache.clear();
    H = await auth('owner');
  });

  // Resolved before a request is built: supertest binds its server on creation.
  async function auth(role: string) {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }

  // A preview must leave no trace at all, refused or not.
  const snapshot = async () => ({
    audit: (await nonLoginAudit(db)).length,
    outbox: (await db.select().from(schema.outboxEvent)).length,
    changes: (await db.select().from(schema.subscriptionChange)).length,
    subs: JSON.stringify(await db.select().from(schema.subscription).orderBy(schema.subscription.id)),
    plans: JSON.stringify(await db.select().from(schema.plan).orderBy(schema.plan.id)),
  });

  async function seedProduct(key = 'hotel') {
    const [p] = await db.insert(schema.product).values({ key, name: key }).returning();
    await db.insert(schema.productModule).values([
      { productId: p.id, key: `${key}.core`, name: 'Core', core: true },
      { productId: p.id, key: `${key}.booking_engine`, name: 'Booking', remoteToggle: true },
      { productId: p.id, key: `${key}.website`, name: 'Website', dependsOn: [`${key}.booking_engine`], remoteToggle: true },
      { productId: p.id, key: `${key}.reports`, name: 'Reports', remoteToggle: true },
      { productId: p.id, key: `${key}.legacy`, name: 'Legacy', deprecated: true },
    ]);
    await db.insert(schema.productLimitType).values([
      { productId: p.id, key: 'rooms', name: 'Rooms', unit: 'rooms' },
      { productId: p.id, key: 'sms_tokens', name: 'SMS', unit: 'sms' },
    ]);
    return p;
  }
  async function seedPlan(productId: string, o: Partial<typeof schema.plan.$inferInsert> = {}) {
    const [p] = await db
      .insert(schema.plan)
      .values({
        productId,
        name: 'Standard',
        modules: ['hotel.booking_engine', 'hotel.website'],
        limits: { rooms: 20 },
        priceMinor: 500000,
        currency: 'RSD',
        period: 'month',
        ...o,
      })
      .returning();
    return p;
  }
  async function seedClient(name = 'Hotel Dunav') {
    const [c] = await db.insert(schema.client).values({ name }).returning();
    return c;
  }
  const start = new Date(Date.UTC(2026, 0, 1));
  async function seedSub(clientId: string, productId: string, planId: string, o: Partial<typeof schema.subscription.$inferInsert> = {}) {
    const [s] = await db
      .insert(schema.subscription)
      .values({
        clientId,
        productId,
        planId,
        status: 'active',
        currentPeriodStart: start,
        currentPeriodEnd: new Date(start.getTime() + 30 * 864e5),
        ...o,
      })
      .returning();
    return s;
  }
  const preview = (body: unknown, h = H) => http().post('/admin/v1/subscriptions/preview').set(h).send(body as object);

  describe('POST /admin/v1/subscriptions/preview', () => {
    it('removing a module another included module depends on -> ok:false module_dependency (200), same code as PATCH, and nothing is written', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id);
      const before = await snapshot();

      const res = await preview({ subscriptionId: sub.id, planId: plan.id, removedModules: ['hotel.booking_engine'] }).expect(200);
      expect(res.body).toMatchObject({ ok: false, code: 'module_dependency' });
      expect(typeof res.body.detail).toBe('string');
      expect(await snapshot()).toEqual(before);

      const patch = await http()
        .patch(`/admin/v1/clients/${c.id}/subscriptions/${sub.id}`)
        .set(H)
        .send({ removedModules: ['hotel.booking_engine'] })
        .expect(422);
      expect(patch.body.code).toBe(res.body.code);
    });

    it('adding a module reports added:[key]; affectedInstallations counts only ACTIVE installations of that subscription', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id);
      await seedInstallation(db, sub.id, 'active');
      await seedInstallation(db, sub.id, 'active');
      await seedInstallation(db, sub.id, 'pending');
      await seedInstallation(db, sub.id, 'revoked');
      const other = await seedSub((await seedClient('Drugi')).id, p.id, plan.id);
      await seedInstallation(db, other.id, 'active');
      const before = await snapshot();

      const res = await preview({ subscriptionId: sub.id, planId: plan.id, extraModules: ['hotel.reports'] }).expect(200);
      expect(res.body).toMatchObject({ ok: true, added: ['hotel.reports'], removed: [], limitsChanged: [], affectedInstallations: 2, grantDrifted: false });
      expect(res.body.modules).toEqual(['hotel.booking_engine', 'hotel.core', 'hotel.reports', 'hotel.website']);
      expect(res.body.limits).toEqual({ installations: 1, rooms: 20 });
      expect(await snapshot()).toEqual(before);
    });

    it('removal and a limit override are reported as removed / limitsChanged', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id);
      const res = await preview({
        subscriptionId: sub.id,
        planId: plan.id,
        removedModules: ['hotel.website'],
        limitOverrides: { rooms: 50, sms_tokens: null },
      }).expect(200);
      expect(res.body).toMatchObject({ ok: true, added: [], removed: ['hotel.website'], limitsChanged: ['rooms', 'sms_tokens'] });
    });

    it('a new subscription: added is every right, affectedInstallations is 0', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const res = await preview({ clientId: c.id, planId: plan.id }).expect(200);
      expect(res.body).toMatchObject({ ok: true, affectedInstallations: 0, removed: [], grantDrifted: false });
      expect(res.body.added).toEqual(res.body.modules);
      expect(res.body.modules).toEqual(['hotel.booking_engine', 'hotel.core', 'hotel.website']);
      expect(res.body.limitsChanged).toEqual(['installations', 'rooms']);
    });

    it('a new subscription on a plan that carries a retired module gets the same code as creating it', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id, { modules: ['hotel.booking_engine', 'hotel.legacy'] });
      const c = await seedClient();
      const before = await snapshot();
      const res = await preview({ clientId: c.id, planId: plan.id }).expect(200);
      expect(res.body).toMatchObject({ ok: false, code: 'unknown_module' });
      expect(res.body.detail).toContain('hotel.legacy');
      expect(await snapshot()).toEqual(before);
      const create = await http()
        .post(`/admin/v1/clients/${c.id}/subscriptions`)
        .set(H)
        .send({
          planId: plan.id,
          status: 'active',
          currentPeriodStart: start.toISOString(),
          currentPeriodEnd: new Date(start.getTime() + 864e5).toISOString(),
        })
        .expect(422);
      expect(create.body.code).toBe(res.body.code);
    });

    it('a client that already has a live subscription for the product is refused with subscription_exists', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      await seedSub(c.id, p.id, plan.id);
      const res = await preview({ clientId: c.id, planId: plan.id }).expect(200);
      expect(res.body).toMatchObject({ ok: false, code: 'subscription_exists' });
    });

    it('a status-only change on an existing subscription returns ok with no module change, even when the catalogue has drifted', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id);
      // A later manifest makes the stored grant uncomputable: website now needs
      // a module the subscription does not have.
      await db
        .update(schema.productModule)
        .set({ dependsOn: ['hotel.reports'] })
        .where(eq(schema.productModule.key, 'hotel.website'));
      const res = await preview({ subscriptionId: sub.id, planId: plan.id, status: 'suspended' }).expect(200);
      expect(res.body).toMatchObject({ ok: true, added: [], removed: [], limitsChanged: [], grantDrifted: true });
      expect(res.body.modules).toEqual(['hotel.booking_engine', 'hotel.core', 'hotel.website']);
    });

    it('a cancelled subscription cannot be previewed for change (subscription_cancelled)', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const sub = await seedSub((await seedClient()).id, p.id, plan.id, { status: 'cancelled' });
      const res = await preview({ subscriptionId: sub.id, planId: plan.id, extraModules: ['hotel.reports'] }).expect(200);
      expect(res.body).toMatchObject({ ok: false, code: 'subscription_cancelled' });
    });

    it.each([
      ['both ids', (s: string, c: string, p: string) => ({ subscriptionId: s, clientId: c, planId: p })],
      ['neither id', (_s: string, _c: string, p: string) => ({ planId: p })],
    ])('%s -> 400 validation_error', async (_name, mk) => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id);
      const res = await preview(mk(sub.id, c.id, plan.id)).expect(400);
      expect(res.body.code).toBe('validation_error');
    });

    it('unknown fields are rejected, not ignored', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const res = await preview({ clientId: c.id, planId: plan.id, currentPeriodEnd: 'x' }).expect(422);
      expect(res.body.code).toBe('unknown_field');
    });

    it('a missing subscription is reported as a refusal with subscription_not_found', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const res = await preview({ subscriptionId: '00000000-0000-4000-8000-000000000000', planId: plan.id }).expect(200);
      expect(res.body).toMatchObject({ ok: false, code: 'subscription_not_found' });
    });

    it('requires a session; every role may preview (subscription.read)', async () => {
      await http().post('/admin/v1/subscriptions/preview').send({}).expect(401);
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      for (const role of ROLES) {
        await preview({ clientId: c.id, planId: plan.id }, await auth(role)).expect(200);
      }
    });
  });

  // The core guarantee: the preview and the real write run the SAME function, so
  // for the same body they accept or refuse alike, with the same code.
  describe('preview and the real write agree', () => {
    type Ctx = { sub: string; client: string; plan: string; otherProductPlan: string; inactivePlan: string };
    const cases: Array<{
      name: string;
      mode: 'patch' | 'create';
      body: (c: Ctx) => Record<string, unknown>;
      drift?: boolean;
      // The client already holds a live subscription for the product (create mode).
      liveSub?: boolean;
      expectCode: string | null;
    }> = [
      { name: 'dependency break', mode: 'patch', body: (c) => ({ planId: c.plan, removedModules: ['hotel.booking_engine'] }), expectCode: 'module_dependency' },
      { name: 'retired module added', mode: 'patch', body: (c) => ({ planId: c.plan, extraModules: ['hotel.legacy'] }), expectCode: 'unknown_module' },
      { name: 'unknown limit', mode: 'patch', body: (c) => ({ planId: c.plan, limitOverrides: { nope: 1 } }), expectCode: 'unknown_limit' },
      { name: 'plan of another product', mode: 'patch', body: (c) => ({ planId: c.otherProductPlan }), expectCode: 'plan_product_mismatch' },
      { name: 'plan inactive', mode: 'patch', body: (c) => ({ planId: c.inactivePlan }), expectCode: 'plan_inactive' },
      { name: 'status-only on drifted catalogue', mode: 'patch', drift: true, body: (c) => ({ planId: c.plan, status: 'suspended' }), expectCode: null },
      { name: 'valid add', mode: 'patch', body: (c) => ({ planId: c.plan, extraModules: ['hotel.reports'] }), expectCode: null },
      { name: 'valid remove', mode: 'patch', body: (c) => ({ planId: c.plan, removedModules: ['hotel.website'] }), expectCode: null },
      { name: 'create on an inactive plan', mode: 'create', body: (c) => ({ planId: c.inactivePlan, status: 'active' }), expectCode: 'plan_inactive' },
      { name: 'create as cancelled', mode: 'create', body: (c) => ({ planId: c.plan, status: 'cancelled' }), expectCode: 'invalid_status' },
      { name: 'create where the client already has a live subscription', mode: 'create', liveSub: true, body: (c) => ({ planId: c.plan, status: 'active' }), expectCode: 'subscription_exists' },
      { name: 'valid create', mode: 'create', body: (c) => ({ planId: c.plan, status: 'trial' }), expectCode: null },
    ];

    it.each(cases)('$name', async ({ mode, body, drift, liveSub, expectCode }) => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const inactivePlan = await seedPlan(p.id, { name: 'Old', active: false });
      const other = await seedProduct('pos');
      const otherPlan = await seedPlan(other.id, { modules: [], limits: {} });
      const c = await seedClient();
      // For create the client starts with no subscription; for patch it has one.
      const sub = mode === 'patch' || liveSub ? await seedSub(c.id, p.id, plan.id) : null;
      if (drift) {
        await db.update(schema.productModule).set({ dependsOn: ['hotel.reports'] }).where(eq(schema.productModule.key, 'hotel.website'));
      }
      const ctx: Ctx = { sub: sub?.id ?? '', client: c.id, plan: plan.id, otherProductPlan: otherPlan.id, inactivePlan: inactivePlan.id };
      const b = body(ctx);

      const before = await snapshot();
      const prev = await preview(mode === 'patch' ? { subscriptionId: sub!.id, ...b } : { clientId: c.id, ...b }).expect(200);
      expect(await snapshot()).toEqual(before);

      const real =
        mode === 'patch'
          ? await http().patch(`/admin/v1/clients/${c.id}/subscriptions/${sub!.id}`).set(H).send({ ...b, reason: 'test', ...(b.status ? { expectedStatus: 'active' } : {}) }) // the seeded subscription is active; the preview takes no expectation
          : await http()
              .post(`/admin/v1/clients/${c.id}/subscriptions`)
              .set(H)
              .send({
                ...b,
                currentPeriodStart: start.toISOString(),
                currentPeriodEnd: new Date(start.getTime() + 864e5).toISOString(),
              });

      if (expectCode === null) {
        expect(prev.body.ok).toBe(true);
        expect(real.status).toBeLessThan(300);
        // The preview's grant must be what the real write saved, as licence
        // issuing would compute it - not merely that both said yes.
        const [saved] = await db.select().from(schema.subscription).where(eq(schema.subscription.clientId, c.id));
        const issuing = withTransaction(db, (tx) => storedSubscriptionRights(tx, saved));
        if (drift) {
          // Issuing refuses a drifted grant, so the preview must say it fell back.
          await expect(issuing).rejects.toMatchObject({ code: 'module_dependency' });
          expect(prev.body.grantDrifted).toBe(true);
        } else {
          const granted = await issuing;
          expect(prev.body.grantDrifted).toBe(false);
          expect(prev.body.modules).toEqual(granted.modules);
          expect(prev.body.limits).toEqual(granted.limits);
        }
      } else {
        expect(prev.body.ok).toBe(false);
        expect(prev.body.code).toBe(expectCode);
        expect(real.status).toBeGreaterThanOrEqual(400);
        expect(real.body.code).toBe(prev.body.code);
      }
    });
  });

  describe('GET /admin/v1/subscriptions', () => {
    it('lists across clients with names and counts, filtered by productId, clientId and status; another product is not returned', async () => {
      const hotel = await seedProduct('hotel');
      const pos = await seedProduct('pos');
      const hotelPlan = await seedPlan(hotel.id, { name: 'Hotel plan' });
      const posPlan = await seedPlan(pos.id, { name: 'POS plan', modules: [], limits: {} });
      const c1 = await seedClient('Dunav');
      const c2 = await seedClient('Sava');
      const s1 = await seedSub(c1.id, hotel.id, hotelPlan.id);
      const s2 = await seedSub(c2.id, hotel.id, hotelPlan.id, { status: 'suspended' });
      const s3 = await seedSub(c1.id, pos.id, posPlan.id);
      await seedInstallation(db, s1.id, 'active');
      await seedInstallation(db, s1.id, 'revoked');

      const all = await http().get('/admin/v1/subscriptions').set(H).expect(200);
      expect(all.body.items.map((i: { id: string }) => i.id).sort()).toEqual([s1.id, s2.id, s3.id].sort());
      expect(all.body.nextCursor).toBeNull();

      const byProduct = await http().get(`/admin/v1/subscriptions?productId=${hotel.id}`).set(H).expect(200);
      expect(byProduct.body.items.map((i: { id: string }) => i.id).sort()).toEqual([s1.id, s2.id].sort());
      const item = byProduct.body.items.find((i: { id: string }) => i.id === s1.id);
      expect(item).toEqual({
        id: s1.id,
        clientId: c1.id,
        clientName: 'Dunav',
        productId: hotel.id,
        productKey: 'hotel',
        planId: hotelPlan.id,
        planName: 'Hotel plan',
        status: 'active',
        currentPeriodStart: start.toISOString(),
        currentPeriodEnd: new Date(start.getTime() + 30 * 864e5).toISOString(),
        discountPercent: 0,
        discountUntil: null,
        installationCount: 1,
      });

      const byClient = await http().get(`/admin/v1/subscriptions?clientId=${c1.id}`).set(H).expect(200);
      expect(byClient.body.items.map((i: { id: string }) => i.id).sort()).toEqual([s1.id, s3.id].sort());
      const byStatus = await http().get('/admin/v1/subscriptions?status=suspended').set(H).expect(200);
      expect(byStatus.body.items.map((i: { id: string }) => i.id)).toEqual([s2.id]);
    });

    it('is paged with the keyset cursor', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      for (let i = 0; i < 3; i++) await seedSub((await seedClient(`K${i}`)).id, p.id, plan.id);
      const first = await http().get('/admin/v1/subscriptions?limit=2').set(H).expect(200);
      expect(first.body.items).toHaveLength(2);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await http().get(`/admin/v1/subscriptions?limit=2&cursor=${first.body.nextCursor}`).set(H).expect(200);
      expect(second.body.items).toHaveLength(1);
      expect(second.body.nextCursor).toBeNull();
    });

    it.each(['productId=nope', 'clientId=nope'])('bad filter %s -> 400', async (q) => {
      await http().get(`/admin/v1/subscriptions?${q}`).set(H).expect(400);
    });

    // Same parser and answer as the per-client list, so a client built against
    // one route handles the other.
    it('a bad status filter -> 422 invalid_status, like the per-client routes', async () => {
      const res = await http().get('/admin/v1/subscriptions?status=weird').set(H).expect(422);
      expect(res.body.code).toBe('invalid_status');
    });

    it('requires a session; every role may read; no secret material in the response', async () => {
      await http().get('/admin/v1/subscriptions').expect(401);
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      await seedSub((await seedClient()).id, p.id, plan.id);
      for (const role of ROLES) {
        const h = await auth(role);
        const res = await http().get('/admin/v1/subscriptions').set(h).expect(200);
        expect(JSON.stringify(res.body)).not.toMatch(/hash|secret|private|password/i);
      }
    });
  });

  describe('GET /admin/v1/subscriptions/:id', () => {
    it('returns the per-client view plus the effective rights', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const c = await seedClient();
      const sub = await seedSub(c.id, p.id, plan.id, { extraModules: ['hotel.reports'], limitOverrides: { rooms: 30 } });
      const global = await http().get(`/admin/v1/subscriptions/${sub.id}`).set(H).expect(200);
      const perClient = await http().get(`/admin/v1/clients/${c.id}/subscriptions/${sub.id}`).set(H).expect(200);
      const { effective, ...rest } = global.body;
      expect(rest).toEqual(perClient.body);
      const granted = await withTransaction(db, (tx) => storedSubscriptionRights(tx, sub));
      expect(effective).toEqual({ modules: granted.modules, limits: granted.limits, grantDrifted: false });
      expect(effective.modules).toEqual(expect.arrayContaining(['hotel.reports', 'hotel.website']));
      expect(effective.limits).toMatchObject({ rooms: 30 });
    });

    it('when the catalogue has drifted it falls back to the stored set and says so', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const sub = await seedSub((await seedClient()).id, p.id, plan.id);
      await db.update(schema.productModule).set({ dependsOn: ['hotel.reports'] }).where(eq(schema.productModule.key, 'hotel.website'));
      await expect(withTransaction(db, (tx) => storedSubscriptionRights(tx, sub))).rejects.toMatchObject({ code: 'module_dependency' });
      const res = await http().get(`/admin/v1/subscriptions/${sub.id}`).set(H).expect(200);
      expect(res.body.effective.grantDrifted).toBe(true);
      expect(res.body.effective.modules).toEqual(expect.arrayContaining(['hotel.booking_engine', 'hotel.website']));
      expect(res.body.effective.limits).toMatchObject({ rooms: 20 });
    });

    it.each([randomUUID(), 'nope', '1'])('unknown or invalid id %s -> 404 subscription_not_found', async (id) => {
      const res = await http().get(`/admin/v1/subscriptions/${id}`).set(H).expect(404);
      expect(res.body.code).toBe('subscription_not_found');
    });

    it('requires a session; every role may read; no secret material in the response', async () => {
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const sub = await seedSub((await seedClient()).id, p.id, plan.id);
      await http().get(`/admin/v1/subscriptions/${sub.id}`).expect(401);
      for (const role of ROLES) {
        const h = await auth(role);
        const res = await http().get(`/admin/v1/subscriptions/${sub.id}`).set(h).expect(200);
        expect(JSON.stringify(res.body)).not.toMatch(/hash|secret|private|password/i);
      }
    });
  });
});
