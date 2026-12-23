import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

describe('plans and subscriptions (e2e)', () => {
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

  async function login(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return loginToken(app, op);
  }
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const audits = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
  const outbox = () => db.select().from(schema.outboxEvent).orderBy(schema.outboxEvent.seq);
  const changes = () => db.select().from(schema.subscriptionChange).orderBy(schema.subscriptionChange.seq);
  const counts = async () => ({
    audit: (await audits()).length,
    outbox: (await outbox()).length,
    changes: (await changes()).length,
    subs: JSON.stringify(await db.select().from(schema.subscription).orderBy(schema.subscription.id)),
    plans: JSON.stringify(await db.select().from(schema.plan).orderBy(schema.plan.id)),
  });

  // hotel: core module, booking_engine, website (needs booking_engine), reports,
  // and a retired module; limits: rooms, plus a retired one.
  async function seedProduct(key = 'hotel') {
    const [p] = await db.insert(schema.product).values({ key, name: key }).returning();
    await db.insert(schema.productModule).values([
      { productId: p.id, key: `${key}.core`, name: 'Core', core: true },
      { productId: p.id, key: `${key}.booking_engine`, name: 'Booking', remoteToggle: true },
      { productId: p.id, key: `${key}.website`, name: 'Website', dependsOn: [`${key}.booking_engine`], remoteToggle: true },
      { productId: p.id, key: `${key}.reports`, name: 'Reports', remoteToggle: true },
      { productId: p.id, key: `${key}.legacy`, name: 'Legacy', deprecated: true },
      { productId: p.id, key: `${key}.legacy2`, name: 'Legacy 2', deprecated: true },
    ]);
    await db.insert(schema.productLimitType).values([
      { productId: p.id, key: 'rooms', name: 'Rooms', unit: 'rooms' },
      { productId: p.id, key: 'sms_tokens', name: 'SMS', unit: 'sms' },
      { productId: p.id, key: 'old_seats', name: 'Old', unit: 'seats', deprecated: true },
    ]);
    return p;
  }
  async function seedClient(name = 'Hotel Dunav') {
    const [c] = await db.insert(schema.client).values({ name }).returning();
    return c;
  }
  const planBody = (key = 'hotel', o: Record<string, unknown> = {}) => ({
    name: 'Standard',
    modules: [`${key}.booking_engine`, `${key}.website`],
    limits: { rooms: 20 },
    priceMinor: 500000,
    currency: 'RSD',
    period: 'month',
    ...o,
  });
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
  const now = Date.UTC(2026, 0, 1);
  const subBody = (planId: string, o: Record<string, unknown> = {}) => ({
    planId,
    status: 'active',
    currentPeriodStart: new Date(now).toISOString(),
    currentPeriodEnd: new Date(now + 30 * 864e5).toISOString(),
    ...o,
  });
  const subsUrl = (clientId: string) => `/admin/v1/clients/${clientId}/subscriptions`;
  const plansUrl = (productId: string) => `/admin/v1/products/${productId}/plans`;

  describe('plans', () => {
    it('owner creates a plan: stored, one audit row, response carries the stored values', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const res = await http().post(plansUrl(p.id)).set(auth(token)).send(planBody()).expect(201);
      expect(res.body).toMatchObject({ productId: p.id, priceMinor: 500000, currency: 'RSD', active: true, trialDays: 0 });
      expect(res.body.modules).toEqual(['hotel.booking_engine', 'hotel.website']);
      const [a] = await audits();
      expect(a).toMatchObject({ action: 'plan.create', entityType: 'plan', entityId: res.body.id });
      expect(await db.select().from(schema.plan)).toHaveLength(1);
    });

    it('audit keeps a limit type whose name contains "token" (the scrubber would drop it as an object key)', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { limits: { sms_tokens: 100 } })).expect(201);
      const [a] = await audits();
      expect((a.after as { limits: unknown }).limits).toEqual([{ key: 'sms_tokens', value: 100 }]);
    });

    it.each([
      ['owner', 201],
      ['sales', 403],
      ['support', 403],
      ['finance', 403],
      ['readonly', 403],
    ])('%s POST plan -> %i; a refusal leaves no plan and no audit', async (role, status) => {
      const token = await login(role);
      const p = await seedProduct();
      await http().post(plansUrl(p.id)).set(auth(token)).send(planBody()).expect(status);
      expect(await db.select().from(schema.plan)).toHaveLength(status === 201 ? 1 : 0);
      expect(await audits()).toHaveLength(status === 201 ? 1 : 0);
    });

    it('sales cannot PATCH a plan, but can read it', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      await http().patch(`${plansUrl(p.id)}/${plan.id}`).set(auth(token)).send({ name: 'X' }).expect(403);
      expect((await http().get(`${plansUrl(p.id)}/${plan.id}`).set(auth(token)).expect(200)).body.name).toBe('Standard');
      expect((await http().get(plansUrl(p.id)).set(auth(token)).expect(200)).body.items).toHaveLength(1);
      expect(await audits()).toHaveLength(0);
    });

    it.each([
      ['a float', 10.5],
      ['a string', '500'],
      ['a negative', -1],
      ['beyond the safe range', Number.MAX_SAFE_INTEGER + 2],
      ['null', null],
    ])('price_minor as %s -> 422 invalid_price, nothing stored', async (_n, priceMinor) => {
      const token = await login('owner');
      const p = await seedProduct();
      const res = await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { priceMinor })).expect(422);
      expect(res.body.code).toBe('invalid_price');
      expect(await db.select().from(schema.plan)).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });

    it('price 0 is allowed; bad currency / period / unknown field -> 422', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { priceMinor: 0 })).expect(201);
      await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { currency: 'USD' })).expect(422);
      await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { period: 'week' })).expect(422);
      const res = await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { productId: p.id })).expect(422);
      expect(res.body.code).toBe('unknown_field');
      expect(await db.select().from(schema.plan)).toHaveLength(1);
    });

    it('a plan whose modules miss a dependency -> 422 module_dependency naming both, nothing stored', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const res = await http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', { modules: ['hotel.website'] })).expect(422);
      expect(res.body.code).toBe('module_dependency');
      expect(res.body.message).toContain('hotel.website');
      expect(res.body.message).toContain('hotel.booking_engine');
      expect(await db.select().from(schema.plan)).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });

    it('unknown module, deprecated module and unknown limit are refused on create', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const post = (o: Record<string, unknown>) => http().post(plansUrl(p.id)).set(auth(token)).send(planBody('hotel', o));
      expect((await post({ modules: ['hotel.nope'] }).expect(422)).body.code).toBe('unknown_module');
      expect((await post({ modules: ['hotel.legacy'] }).expect(422)).body.code).toBe('unknown_module');
      expect((await post({ limits: { seats: 1 } }).expect(422)).body.code).toBe('unknown_limit');
      expect((await post({ limits: { old_seats: 1 } }).expect(422)).body.code).toBe('unknown_limit');
      expect((await post({ limits: { rooms: -1 } }).expect(422)).body.code).toBe('invalid_limit');
      expect(await db.select().from(schema.plan)).toHaveLength(0);
    });

    it('a deprecated module already on the plan stays through a PATCH; adding another deprecated one is refused', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const plan = await seedPlan(p.id, { modules: ['hotel.legacy'] });
      const url = `${plansUrl(p.id)}/${plan.id}`;
      const kept = await http().patch(url).set(auth(token)).send({ name: 'Renamed', modules: ['hotel.legacy', 'hotel.reports'] }).expect(200);
      expect(kept.body.modules).toEqual(['hotel.legacy', 'hotel.reports']);
      const before = await counts();
      const res = await http().patch(url).set(auth(token)).send({ modules: ['hotel.legacy', 'hotel.legacy2'] }).expect(422);
      expect(res.body.code).toBe('unknown_module');
      expect(await counts()).toEqual(before);
    });

    it('PATCH of an unknown product / plan of another product -> 404', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const other = await seedProduct('other');
      const plan = await seedPlan(p.id);
      await http().patch(`${plansUrl(other.id)}/${plan.id}`).set(auth(token)).send({ name: 'X' }).expect(404);
      await http().post(plansUrl('00000000-0000-4000-8000-000000000000')).set(auth(token)).send(planBody()).expect(404);
      await http().post(plansUrl('not-a-uuid')).set(auth(token)).send(planBody()).expect(404);
    });

    it('a plan edit that would break a live subscription is refused with nothing written', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id, { modules: ['hotel.booking_engine'] });
      // The subscription's own extra website needs the plan's booking_engine.
      await db.insert(schema.subscription).values({
        clientId: c.id,
        productId: p.id,
        planId: plan.id,
        extraModules: ['hotel.website'],
        status: 'active',
        currentPeriodStart: new Date(now),
        currentPeriodEnd: new Date(now + 864e5),
      });
      const before = await counts();
      const res = await http().patch(`${plansUrl(p.id)}/${plan.id}`).set(auth(token)).send({ modules: [] }).expect(422);
      expect(res.body.code).toBe('module_dependency');
      expect(await counts()).toEqual(before);
    });

    it('a plan edit that changes modules announces every LIVE subscription, not cancelled ones', async () => {
      const token = await login('owner');
      const p = await seedProduct();
      const plan = await seedPlan(p.id);
      const live = await seedClient('A');
      const dead = await seedClient('B');
      const mk = (clientId: string, status: string) =>
        db
          .insert(schema.subscription)
          .values({ clientId, productId: p.id, planId: plan.id, status, currentPeriodStart: new Date(now), currentPeriodEnd: new Date(now + 864e5) })
          .returning();
      const [liveSub] = await mk(live.id, 'active');
      await mk(dead.id, 'cancelled');
      await http().patch(`${plansUrl(p.id)}/${plan.id}`).set(auth(token)).send({ modules: ['hotel.booking_engine', 'hotel.website', 'hotel.reports'] }).expect(200);
      expect(await audits()).toHaveLength(1);
      expect((await outbox()).map((o) => [o.kind, o.payload])).toEqual([['subscription.changed', { subscriptionId: liveSub.id }]]);
      expect((await changes()).map((c) => [c.subscriptionId, c.kind])).toEqual([[liveSub.id, 'updated']]);
      // A price-only edit changes no rights, so announces nothing.
      await http().patch(`${plansUrl(p.id)}/${plan.id}`).set(auth(token)).send({ priceMinor: 1 }).expect(200);
      expect(await outbox()).toHaveLength(1);
    });
  });

  describe('subscriptions', () => {
    describe('remote_toggle enforcement', () => {
      const seedSubscriptionRow = async (clientId: string, productId: string, planId: string, o: Partial<typeof schema.subscription.$inferInsert> = {}) =>
        (
          await db
            .insert(schema.subscription)
            .values({ clientId, productId, planId, status: 'active', currentPeriodStart: new Date(now), currentPeriodEnd: new Date(now + 30 * 864e5), ...o })
            .returning()
        )[0];
      // hotel.reports is switchable by the operator in the other tests; here it is turned into a plan-only module.
      const lockReports = () =>
        db.update(schema.productModule).set({ remoteToggle: false }).where(eq(schema.productModule.key, 'hotel.reports'));

      it('creating a subscription with an extra module that is plan-only -> 422 module_not_remote_toggle, nothing written', async () => {
        const token = await login('owner');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        await lockReports();
        const before = await counts();
        const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { extraModules: ['hotel.reports'] })).expect(422);
        expect(res.body.code).toBe('module_not_remote_toggle');
        expect(res.body.message ?? res.body.detail).toContain('hotel.reports');
        expect(await counts()).toEqual(before);
      });

      it('removing a plan-only module the plan grants -> 422; the same removal of a switchable module is fine', async () => {
        const token = await login('owner');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id, { modules: ['hotel.booking_engine', 'hotel.reports'] });
        const sub = await seedSubscriptionRow(c.id, p.id, plan.id);
        await lockReports();
        const url = `${subsUrl(c.id)}/${sub.id}`;
        const refused = await http().patch(url).set(auth(token)).send({ removedModules: ['hotel.reports'] }).expect(422);
        expect(refused.body.code).toBe('module_not_remote_toggle');
        await http().patch(url).set(auth(token)).send({ removedModules: ['hotel.booking_engine'] }).expect(200);
      });

      it('an unchanged plan-only extra does not block an unrelated edit, and a plan change is not an override', async () => {
        const token = await login('owner');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        const plan2 = await seedPlan(p.id, { name: 'Pro', modules: ['hotel.booking_engine', 'hotel.reports'] });
        const sub = await seedSubscriptionRow(c.id, p.id, plan.id, { extraModules: ['hotel.reports'] });
        await lockReports();
        const url = `${subsUrl(c.id)}/${sub.id}`;
        await http().patch(url).set(auth(token)).send({ limitOverrides: { rooms: 5 } }).expect(200);
        // Moving to a plan that grants reports itself: the stored extra is now redundant, not a new override.
        await http().patch(url).set(auth(token)).send({ planId: plan2.id, expectedPlanId: plan.id, extraModules: [] }).expect(200);
      });

      it('the rights preview refuses with the same code as saving would', async () => {
        const token = await login('owner');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        await lockReports();
        const res = await http()
          .post('/admin/v1/subscriptions/preview')
          .set(auth(token))
          .send({ clientId: c.id, planId: plan.id, extraModules: ['hotel.reports'] })
          .expect(200);
        expect(res.body).toMatchObject({ ok: false, code: 'module_not_remote_toggle' });
      });
    });

    it('sales creates one: exactly one audit, one outbox row and one change row, all naming it', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { extraModules: ['hotel.reports'] })).expect(201);
      expect(res.body).toMatchObject({ clientId: c.id, productId: p.id, planId: plan.id, status: 'active', extraModules: ['hotel.reports'] });
      expect((await audits()).map((a) => [a.action, a.entityId])).toEqual([['subscription.create', res.body.id]]);
      expect((await outbox()).map((o) => [o.kind, o.payload, o.processedAt])).toEqual([
        ['subscription.changed', { subscriptionId: res.body.id }, null],
      ]);
      expect((await changes()).map((r) => [r.kind, r.subscriptionId, r.clientId, r.productId])).toEqual([
        ['created', res.body.id, c.id, p.id],
      ]);
    });

    it.each([
      ['owner', 201],
      ['sales', 201],
      ['support', 403],
      ['finance', 403],
      ['readonly', 403],
    ])('%s POST subscription -> %i; a refusal writes nothing', async (role, status) => {
      const token = await login(role);
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(status);
      const n = status === 201 ? 1 : 0;
      expect(await db.select().from(schema.subscription)).toHaveLength(n);
      expect(await audits()).toHaveLength(n);
      expect(await outbox()).toHaveLength(n);
      expect(await changes()).toHaveLength(n);
    });

    it('a second non-cancelled subscription for the same client and product -> 409 subscription_exists, nothing extra written', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const before = await counts();
      const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { status: 'trial' })).expect(409);
      expect(res.body.code).toBe('subscription_exists');
      expect(await counts()).toEqual(before);
    });

    it('two simultaneous creates: exactly one wins, the other gets 409 (never a 500)', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const results = await Promise.all(
        [1, 2, 3].map(() => http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id))),
      );
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
      expect(await db.select().from(schema.subscription)).toHaveLength(1);
      expect(await audits()).toHaveLength(1);
      expect(await outbox()).toHaveLength(1);
      expect(await changes()).toHaveLength(1);
    });

    it('a cancelled subscription frees the slot; a different product is independent', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const other = await seedProduct('other');
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const otherPlan = await seedPlan(other.id, { modules: [] });
      const first = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(otherPlan.id)).expect(201);
      await http().patch(`${subsUrl(c.id)}/${first.body.id}`).set(auth(token)).send({ status: 'cancelled', reason: 'test', expectedStatus: 'active' }).expect(200);
      await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
    });

    it('PATCH removing a module another included module needs -> 422 module_dependency and NOTHING changed (no row change, audit, outbox or feed row)', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const before = await counts();
      const res = await http()
        .patch(`${subsUrl(c.id)}/${created.body.id}`)
        .set(auth(token))
        .send({ removedModules: ['hotel.booking_engine'] })
        .expect(422);
      expect(res.body.code).toBe('module_dependency');
      expect(res.body.message).toContain('hotel.booking_engine');
      expect(await counts()).toEqual(before);
    });

    it('a successful PATCH writes exactly one audit, one outbox row and one change row', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const before = await counts();
      const res = await http()
        .patch(`${subsUrl(c.id)}/${created.body.id}`)
        .set(auth(token))
        .send({ extraModules: ['hotel.reports'], limitOverrides: { rooms: 50, sms_tokens: null }, status: 'past_due', expectedStatus: 'active' })
        .expect(200);
      expect(res.body).toMatchObject({ status: 'past_due', extraModules: ['hotel.reports'], limitOverrides: { rooms: 50, sms_tokens: null } });
      const after = await counts();
      expect([after.audit, after.outbox, after.changes]).toEqual([before.audit + 1, before.outbox + 1, before.changes + 1]);
      const [last] = (await audits()).slice(-1);
      expect(last).toMatchObject({ action: 'subscription.update', entityId: created.body.id });
      expect((last.before as { status: string }).status).toBe('active');
      expect((last.after as { status: string }).status).toBe('past_due');
      expect((await changes()).slice(-1)[0].kind).toBe('updated');
    });

    it('a PATCH that changes nothing is not a state change: no audit, outbox or feed row', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const before = await counts();
      await http().patch(`${subsUrl(c.id)}/${created.body.id}`).set(auth(token)).send({ status: 'active' }).expect(200);
      expect(await counts()).toEqual(before);
    });

    it('every non-cancelled status can be set from any other; cancelling records kind "cancelled" and is terminal', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { status: 'trial' })).expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;
      let seen = 'trial';
      for (const status of ['suspended', 'active', 'past_due', 'trial', 'active']) {
        await http().patch(url).set(auth(token)).send({ status, reason: 'test', expectedStatus: seen }).expect(200);
        seen = status;
      }
      await http().patch(url).set(auth(token)).send({ status: 'cancelled', reason: 'test', expectedStatus: 'active' }).expect(200);
      expect((await changes()).slice(-1)[0].kind).toBe('cancelled');
      expect((await audits()).slice(-1)[0].action).toBe('subscription.cancel');

      const before = await counts();
      for (const body of [{ status: 'active' }, { status: 'cancelled' }, { extraModules: ['hotel.reports'] }]) {
        const res = await http().patch(url).set(auth(token)).send(body).expect(409);
        expect(res.body.code).toBe('subscription_cancelled');
      }
      expect(await counts()).toEqual(before);
    });

    it('the plan must be active to be assigned, and must belong to the same product', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const other = await seedProduct('other');
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const inactive = await seedPlan(p.id, { active: false });
      const foreign = await seedPlan(other.id, { modules: [] });
      expect((await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(inactive.id)).expect(422)).body.code).toBe('plan_inactive');
      expect(await db.select().from(schema.subscription)).toHaveLength(0);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;
      expect((await http().patch(url).set(auth(token)).send({ planId: foreign.id }).expect(422)).body.code).toBe('plan_product_mismatch');
      expect((await http().patch(url).set(auth(token)).send({ planId: inactive.id }).expect(422)).body.code).toBe('plan_inactive');
      expect((await http().patch(url).set(auth(token)).send({ planId: '00000000-0000-4000-8000-000000000000' }).expect(422)).body.code).toBe('plan_not_found');
      // Deactivating the plan later does not lock out edits to the subscription on it.
      await db.update(schema.plan).set({ active: false }).where(eq(schema.plan.id, plan.id));
      await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: 'test', expectedStatus: 'active' }).expect(200);
    });

    it('extra modules are validated like plan modules (unknown, deprecated, dependency); a deprecated one already there stays', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id, { modules: ['hotel.booking_engine'] });
      const post = (extra: unknown) => http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { extraModules: extra }));
      expect((await post(['hotel.nope']).expect(422)).body.code).toBe('unknown_module');
      expect((await post(['hotel.legacy']).expect(422)).body.code).toBe('unknown_module');
      const created = await post(['hotel.website']).expect(201);
      expect(created.body.extraModules).toEqual(['hotel.website']);
      // Seed a deprecated extra directly, as if the manifest retired it later.
      await db.update(schema.subscription).set({ extraModules: ['hotel.legacy'] }).where(eq(schema.subscription.id, created.body.id));
      const url = `${subsUrl(c.id)}/${created.body.id}`;
      await http().patch(url).set(auth(token)).send({ extraModules: ['hotel.legacy', 'hotel.reports'] }).expect(200);
      expect((await http().patch(url).set(auth(token)).send({ extraModules: ['hotel.legacy', 'hotel.legacy2'] }).expect(422)).body.code).toBe('unknown_module');
    });

    it('limit overrides: unknown key and bad values -> 422; "installations" is accepted without a limit-type row', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const post = (o: unknown) => http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { limitOverrides: o }));
      expect((await post({ seats: 1 }).expect(422)).body.code).toBe('unknown_limit');
      expect((await post({ rooms: 1.5 }).expect(422)).body.code).toBe('invalid_limit');
      expect((await post([1]).expect(422)).body.message).toContain('limitOverrides');
      await post({ installations: 3 }).expect(201);
    });

    it.each([
      ['end before start', { currentPeriodEnd: '2025-12-31T00:00:00.000Z' }, 'invalid_period'],
      ['equal period', { currentPeriodEnd: '2026-01-01T00:00:00.000Z' }, 'invalid_period'],
      ['a date without a zone', { currentPeriodStart: '2026-01-01T00:00:00' }, 'validation_error'],
      ['an impossible date', { currentPeriodStart: '2026-02-30T00:00:00Z' }, 'validation_error'],
      ['a non-string date', { currentPeriodStart: 1767225600000 }, 'validation_error'],
      ['cancelled on create', { status: 'cancelled' }, 'invalid_status'],
      ['an unknown status', { status: 'paused' }, 'invalid_status'],
      ['a client id in the body', { clientId: '00000000-0000-4000-8000-000000000000' }, 'unknown_field'],
    ])('create with %s -> 422 %s and nothing written', async (_n, patch, code) => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, patch)).expect(422);
      expect(res.body.code).toBe(code);
      expect(await db.select().from(schema.subscription)).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    });

    it('PATCH producing end <= start (one date moved) -> 422 invalid_period, nothing written', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const before = await counts();
      const res = await http().patch(`${subsUrl(c.id)}/${created.body.id}`).set(auth(token)).send({ currentPeriodStart: '2026-12-01T00:00:00Z' }).expect(422);
      expect(res.body.code).toBe('invalid_period');
      expect(await counts()).toEqual(before);
    });

    it.each(['suspended', 'past_due'])(
      'a %s subscription whose period still runs cannot have its end moved later (409 extend_requires_active); Vrati alone works, a lapsed one may be extended',
      async (status) => {
        const token = await login('sales');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        const day = 864e5;
        const end = new Date(Date.now() + 30 * day);
        const created = await http()
          .post(subsUrl(c.id))
          .set(auth(token))
          .send(subBody(plan.id, { currentPeriodStart: new Date(Date.now() - day).toISOString(), currentPeriodEnd: end.toISOString() }))
          .expect(201);
        const url = `${subsUrl(c.id)}/${created.body.id}`;
        await http().patch(url).set(auth(token)).send({ status, reason: 'test', expectedStatus: 'active' }).expect(200);

        const before = await counts();
        const later = new Date(end.getTime() + 30 * day).toISOString();
        for (const body of [{ status: 'active', currentPeriodEnd: later }, { currentPeriodEnd: later }]) {
          const res = await http().patch(url).set(auth(token)).send(body).expect(409);
          expect(res.body.code).toBe('extend_requires_active');
        }
        expect(await counts()).toEqual(before);

        // Shortening the end is not an extension.
        const shorter = new Date(end.getTime() - day).toISOString();
        await http().patch(url).set(auth(token)).send({ currentPeriodEnd: shorter, expectedPeriodEnd: end.toISOString() }).expect(200);

        // Vrati: status only, the end stays exactly where it was.
        const back = await http().patch(url).set(auth(token)).send({ status: 'active', expectedStatus: status }).expect(200);
        expect(back.body.currentPeriodEnd).toBe(shorter);
        // ... and now the extension is a separate, allowed step.
        await http().patch(url).set(auth(token)).send({ currentPeriodEnd: later, expectedPeriodEnd: shorter }).expect(200);

        // A lapsed subscription is extended in one step, as before.
        await http().patch(url).set(auth(token)).send({ status, reason: 'test', expectedStatus: 'active' }).expect(200);
        const lapsedEnd = new Date(Date.now() - day);
        await db.update(schema.subscription).set({ currentPeriodEnd: lapsedEnd }).where(eq(schema.subscription.id, created.body.id));
        const lapsed = await http()
          .patch(url)
          .set(auth(token))
          .send({ status: 'active', expectedStatus: status, currentPeriodEnd: later, expectedPeriodEnd: lapsedEnd.toISOString() })
          .expect(200);
        expect(lapsed.body).toMatchObject({ status: 'active', currentPeriodEnd: later });
      },
    );

    it('early extension: expectedPeriodEnd must match the stored end (409 period_changed otherwise), so a stale second click cannot extend twice; the audit row has both ends', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const day = 864e5;
      const end = new Date(Date.now() + 30 * day).toISOString();
      const next = new Date(Date.now() + 60 * day).toISOString();
      const created = await http()
        .post(subsUrl(c.id))
        .set(auth(token))
        .send(subBody(plan.id, { currentPeriodStart: new Date(Date.now() - day).toISOString(), currentPeriodEnd: end }))
        .expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;

      const auditBefore = (await audits()).length;
      const ok = await http().patch(url).set(auth(token)).send({ currentPeriodEnd: next, expectedPeriodEnd: end }).expect(200);
      expect(ok.body).toMatchObject({ status: 'active', currentPeriodEnd: next });
      const rows = await audits();
      expect(rows).toHaveLength(auditBefore + 1);
      const last = rows[rows.length - 1];
      expect(last.action).toBe('subscription.update');
      expect((last.before as { currentPeriodEnd: string }).currentPeriodEnd).toBe(end);
      expect((last.after as { currentPeriodEnd: string }).currentPeriodEnd).toBe(next);

      // The same click again, still holding the old end: refused, nothing written, the end stays where the first one put it.
      const before = await counts();
      const stale = await http().patch(url).set(auth(token)).send({ currentPeriodEnd: next, expectedPeriodEnd: end }).expect(409);
      expect(stale.body.code).toBe('period_changed');
      expect(await counts()).toEqual(before);

      // The guard is only a precondition: alone it changes nothing, and it must be a timestamp.
      await http().patch(url).set(auth(token)).send({ expectedPeriodEnd: next }).expect(422);
      await http().patch(url).set(auth(token)).send({ currentPeriodEnd: end, expectedPeriodEnd: 'x' }).expect(422);
      expect(await counts()).toEqual(before);
    });

    it('early extension: expectedPlanId must match the stored plan too (a stale tab cannot add a period after the plan was changed); end unchanged => still 409', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const yearly = await seedPlan(p.id, { name: 'Godišnji', period: 'year' });
      const monthly = await seedPlan(p.id, { name: 'Mesečni', period: 'month' });
      const day = 864e5;
      const end = new Date(Date.now() + 30 * day).toISOString();
      const next = new Date(Date.now() + 60 * day).toISOString();
      const created = await http()
        .post(subsUrl(c.id))
        .set(auth(token))
        .send(subBody(yearly.id, { currentPeriodStart: new Date(Date.now() - day).toISOString(), currentPeriodEnd: end }))
        .expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;

      // Another operator moves the subscription to the monthly plan; the end stays as the stale tab saw it.
      await http().patch(url).set(auth(token)).send({ planId: monthly.id, expectedPlanId: yearly.id }).expect(200);

      const before = await counts();
      const stale = await http()
        .patch(url)
        .set(auth(token))
        .send({ currentPeriodEnd: next, expectedPeriodEnd: end, expectedPlanId: yearly.id })
        .expect(409);
      expect(stale.body.code).toBe('period_changed');
      expect(await counts()).toEqual(before);
      const [still] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, created.body.id));
      expect(still.planId).toBe(monthly.id);
      expect(still.currentPeriodEnd.toISOString()).toBe(end);

      // Both match: allowed. A malformed or lone expectedPlanId is a validation error and writes nothing.
      await http().patch(url).set(auth(token)).send({ currentPeriodEnd: next, expectedPeriodEnd: end, expectedPlanId: monthly.id }).expect(200);
      const after = await counts();
      await http().patch(url).set(auth(token)).send({ currentPeriodEnd: end, expectedPlanId: 'x' }).expect(422);
      await http().patch(url).set(auth(token)).send({ expectedPlanId: monthly.id }).expect(422);
      expect(await counts()).toEqual(after);
    });

    it('ordinary save from a stale tab: the old end/plan it loaded is refused (409 period_changed) even for an unrelated change, nothing written; matching values pass', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const monthly = await seedPlan(p.id, { name: 'Mesečni', period: 'month' });
      const yearly = await seedPlan(p.id, { name: 'Godišnji', period: 'year' });
      const day = 864e5;
      const oldEnd = new Date(Date.now() + 30 * day).toISOString();
      const newEnd = new Date(Date.now() + 60 * day).toISOString();
      const created = await http()
        .post(subsUrl(c.id))
        .set(auth(token))
        .send(subBody(monthly.id, { currentPeriodStart: new Date(Date.now() - day).toISOString(), currentPeriodEnd: oldEnd }))
        .expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;
      // Tab A extends the period.
      await http().patch(url).set(auth(token)).send({ currentPeriodEnd: newEnd, expectedPeriodEnd: oldEnd }).expect(200);

      // Tab B loaded earlier and saves an unrelated change, as the form does: every field, the old end, both expectations.
      const before = await counts();
      const stale = await http()
        .patch(url)
        .set(auth(token))
        .send({ planId: monthly.id, limitOverrides: { rooms: 5 }, currentPeriodEnd: oldEnd, expectedPeriodEnd: oldEnd, expectedPlanId: monthly.id })
        .expect(409);
      expect(stale.body.code).toBe('period_changed');
      expect(await counts()).toEqual(before);
      const [row] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, created.body.id));
      expect(row.currentPeriodEnd.toISOString()).toBe(newEnd);
      expect(row.limitOverrides).not.toHaveProperty('rooms');

      // A stale plan is refused the same way.
      await http().patch(url).set(auth(token)).send({ planId: yearly.id, expectedPlanId: monthly.id }).expect(200);
      const stalePlan = await http()
        .patch(url)
        .set(auth(token))
        .send({ limitOverrides: { rooms: 5 }, expectedPeriodEnd: newEnd, expectedPlanId: monthly.id })
        .expect(409);
      expect(stalePlan.body.code).toBe('period_changed');

      // Values as currently stored pass.
      await http().patch(url).set(auth(token)).send({ limitOverrides: { rooms: 5 }, expectedPeriodEnd: newEnd, expectedPlanId: yearly.id }).expect(200);
    });

    it('a PATCH that really changes the end or the plan must carry the matching expectation (422 precondition_required, nothing written); other changes need none', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const monthly = await seedPlan(p.id, { name: 'Mesečni', period: 'month' });
      const yearly = await seedPlan(p.id, { name: 'Godišnji', period: 'year' });
      const day = 864e5;
      const end = new Date(Date.now() + 30 * day).toISOString();
      const next = new Date(Date.now() + 60 * day).toISOString();
      const created = await http()
        .post(subsUrl(c.id))
        .set(auth(token))
        .send(subBody(monthly.id, { currentPeriodStart: new Date(Date.now() - day).toISOString(), currentPeriodEnd: end }))
        .expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;
      const before = await counts();
      for (const body of [
        { currentPeriodEnd: next },
        { currentPeriodEnd: next, expectedPlanId: monthly.id },
        { planId: yearly.id },
        { planId: yearly.id, expectedPeriodEnd: end },
      ]) {
        const res = await http().patch(url).set(auth(token)).send(body).expect(422);
        expect(res.body.code).toBe('precondition_required');
      }
      expect(await counts()).toEqual(before);

      // Re-sending the stored end or plan changes nothing, so it needs no expectation; limits never do.
      await http().patch(url).set(auth(token)).send({ planId: monthly.id, currentPeriodEnd: end }).expect(200);
      await http().patch(url).set(auth(token)).send({ status: 'active', limitOverrides: { rooms: 3 } }).expect(200);
    });

    it('status: a stale form that re-sends the old status is refused (409 status_changed, nothing written); a PATCH that changes status without expectedStatus is 422 precondition_required', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      const url = `${subsUrl(c.id)}/${created.body.id}`;

      // Missing expectation on a real status change: refused, nothing written.
      const before = await counts();
      for (const status of ['suspended', 'past_due']) {
        const res = await http().patch(url).set(auth(token)).send({ status }).expect(422);
        expect(res.body.code).toBe('precondition_required');
      }
      expect(await counts()).toEqual(before);
      // A malformed expectation is a validation error.
      await http().patch(url).set(auth(token)).send({ limitOverrides: { rooms: 1 }, expectedStatus: 'nope' }).expect(422);

      // Another operator suspends; the stale form (loaded while active) saves with the old status 'active'.
      await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: 'test', expectedStatus: 'active' }).expect(200);
      const afterSuspend = await counts();
      const stale = await http().patch(url).set(auth(token)).send({ status: 'active', limitOverrides: { rooms: 5 }, expectedStatus: 'active' }).expect(409);
      expect(stale.body.code).toBe('status_changed');
      // Even an unrelated change from the stale form is refused.
      const staleOther = await http().patch(url).set(auth(token)).send({ limitOverrides: { rooms: 5 }, expectedStatus: 'active' }).expect(409);
      expect(staleOther.body.code).toBe('status_changed');
      expect(await counts()).toEqual(afterSuspend);
      const [row] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, created.body.id));
      expect(row.status).toBe('suspended');
      expect(row.limitOverrides).not.toHaveProperty('rooms');

      // Matching expectation passes.
      await http().patch(url).set(auth(token)).send({ status: 'active', expectedStatus: 'suspended' }).expect(200);
    });

    it('unknown client -> 404; another client\'s subscription id is not reachable through this client', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient('A');
      const d = await seedClient('B');
      const plan = await seedPlan(p.id);
      await http().post(subsUrl('00000000-0000-4000-8000-000000000000')).set(auth(token)).send(subBody(plan.id)).expect(404);
      const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
      await http().get(`${subsUrl(d.id)}/${created.body.id}`).set(auth(token)).expect(404);
      await http().patch(`${subsUrl(d.id)}/${created.body.id}`).set(auth(token)).send({ status: 'suspended' }).expect(404);
      await http().get(`${subsUrl(c.id)}/${created.body.id}`).set(auth(token)).expect(200);
    });

    it('list is paged, filterable by status, and readable by readonly', async () => {
      const writer = await login('sales');
      const reader = await login('readonly');
      const p = await seedProduct();
      const q = await seedProduct('other');
      const c = await seedClient();
      const plan = await seedPlan(p.id);
      const plan2 = await seedPlan(q.id, { modules: [] });
      await http().post(subsUrl(c.id)).set(auth(writer)).send(subBody(plan.id)).expect(201);
      await http().post(subsUrl(c.id)).set(auth(writer)).send(subBody(plan2.id, { status: 'trial' })).expect(201);
      const page = await http().get(`${subsUrl(c.id)}?limit=1`).set(auth(reader)).expect(200);
      expect(page.body.items).toHaveLength(1);
      expect(page.body.nextCursor).not.toBeNull();
      const next = await http().get(`${subsUrl(c.id)}?limit=1&cursor=${page.body.nextCursor}`).set(auth(reader)).expect(200);
      expect(next.body.items).toHaveLength(1);
      expect(next.body.items[0].id).not.toBe(page.body.items[0].id);
      expect((await http().get(`${subsUrl(c.id)}?status=trial`).set(auth(reader)).expect(200)).body.items).toHaveLength(1);
      await http().get(`${subsUrl(c.id)}?status=bogus`).set(auth(reader)).expect(422);
    });
  });

  describe('review fixes', () => {
    const insertSub = async (
      clientId: string,
      productId: string,
      planId: string,
      o: Partial<typeof schema.subscription.$inferInsert> = {},
    ) =>
      (
        await db
          .insert(schema.subscription)
          .values({ clientId, productId, planId, status: 'active', currentPeriodStart: new Date(now), currentPeriodEnd: new Date(now + 864e5), ...o })
          .returning()
      )[0];

    it('a deprecated module the subscription removed cannot be un-removed or re-added as extra', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      // The plan carries the retired module; this subscription removed it.
      const plan = await seedPlan(p.id, { modules: ['hotel.booking_engine', 'hotel.legacy'] });
      const sub = await insertSub(c.id, p.id, plan.id, { removedModules: ['hotel.legacy'] });
      const url = `${subsUrl(c.id)}/${sub.id}`;
      const before = await counts();
      expect((await http().patch(url).set(auth(token)).send({ removedModules: [] }).expect(422)).body.code).toBe('unknown_module');
      expect((await http().patch(url).set(auth(token)).send({ removedModules: [], extraModules: ['hotel.legacy'] }).expect(422)).body.code).toBe('unknown_module');
      expect(await counts()).toEqual(before);
      // Unrelated edits to the same subscription are fine while it stays removed.
      await http().patch(url).set(auth(token)).send({ extraModules: ['hotel.reports'] }).expect(200);

      // Same through a removal of a module the plan never had.
      const plan2 = await seedPlan(p.id, { modules: ['hotel.booking_engine'] });
      const c2 = await seedClient('Drugi');
      const sub2 = await insertSub(c2.id, p.id, plan2.id, { removedModules: ['hotel.legacy'] });
      const res = await http()
        .patch(`${subsUrl(c2.id)}/${sub2.id}`)
        .set(auth(token))
        .send({ removedModules: [], extraModules: ['hotel.legacy'] })
        .expect(422);
      expect(res.body.code).toBe('unknown_module');
    });

    it('a new subscription on a plan that carries a retired module is refused, naming the module', async () => {
      const token = await login('sales');
      const p = await seedProduct();
      const c = await seedClient();
      const plan = await seedPlan(p.id, { modules: ['hotel.legacy'] });
      const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(422);
      expect(res.body.code).toBe('unknown_module');
      expect(res.body.message).toContain('hotel.legacy');
      expect(res.body.message).toContain('povučen');
      expect(await db.select().from(schema.subscription)).toHaveLength(0);
    });

    describe('catalogue drift under a live subscription', () => {
      async function drifted() {
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        const sub = await insertSub(c.id, p.id, plan.id);
        // A later manifest made booking_engine depend on reports, which the
        // plan does not grant: the stored grant no longer computes.
        await db
          .update(schema.productModule)
          .set({ dependsOn: ['hotel.reports'] })
          .where(eq(schema.productModule.key, 'hotel.booking_engine'));
        return { p, c, plan, sub };
      }

      it.each(['suspended', 'past_due', 'cancelled'])(
        'status-only change to %s still succeeds and is audited, announced and fed',
        async (status) => {
          const token = await login('sales');
          const { c, sub } = await drifted();
          const before = await counts();
          await http().patch(`${subsUrl(c.id)}/${sub.id}`).set(auth(token)).send({ status, reason: 'test', expectedStatus: 'active' }).expect(200);
          const after = await counts();
          expect([after.audit, after.outbox, after.changes]).toEqual([before.audit + 1, before.outbox + 1, before.changes + 1]);
          expect((await changes()).slice(-1)[0].kind).toBe(status === 'cancelled' ? 'cancelled' : 'updated');
        },
      );

      it("but a change to the subscription's rights is still checked", async () => {
        const token = await login('sales');
        const { c, sub } = await drifted();
        const before = await counts();
        const res = await http().patch(`${subsUrl(c.id)}/${sub.id}`).set(auth(token)).send({ limitOverrides: { rooms: 5 } }).expect(422);
        expect(res.body.code).toBe('module_dependency');
        expect(await counts()).toEqual(before);
      });

      it('a limits-only plan edit goes through (and still validates limit types); a module edit is checked', async () => {
        const token = await login('owner');
        const { p, plan } = await drifted();
        const url = `${plansUrl(p.id)}/${plan.id}`;
        await http().patch(url).set(auth(token)).send({ limits: { rooms: 30 } }).expect(200);
        await http().patch(url).set(auth(token)).send({ priceMinor: 7 }).expect(200);
        expect((await http().patch(url).set(auth(token)).send({ limits: { seats: 1 } }).expect(422)).body.code).toBe('unknown_limit');
        expect((await http().patch(url).set(auth(token)).send({ modules: ['hotel.booking_engine'] }).expect(422)).body.code).toBe('module_dependency');
      });
    });

    describe('reason for a status change (audit only)', () => {
      async function live(status = 'active') {
        const token = await login('sales');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { status })).expect(201);
        return { token, url: `${subsUrl(c.id)}/${created.body.id}` };
      }

      it('suspend and cancel store the trimmed reason in the audit event "after"; the audit list returns it', async () => {
        const { token, url } = await live();
        await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: '  Neplaćena faktura 12  ', expectedStatus: 'active' }).expect(200);
        expect((await audits()).slice(-1)[0]).toMatchObject({ action: 'subscription.update', after: { status: 'suspended', reason: 'Neplaćena faktura 12' } });
        await http().patch(url).set(auth(token)).send({ status: 'cancelled', reason: 'Klijent zatvorio firmu', expectedStatus: 'suspended' }).expect(200);
        expect((await audits()).slice(-1)[0]).toMatchObject({ action: 'subscription.cancel', after: { status: 'cancelled', reason: 'Klijent zatvorio firmu' } });

        const owner = await login('owner');
        const list = await http().get('/admin/v1/audit').query({ entityType: 'subscription' }).set(auth(owner)).expect(200);
        expect(list.body.items[0].after.reason).toBe('Klijent zatvorio firmu');
      });

      it('suspend and cancel without a reason (absent, null, blank) are 422 reason_required and change nothing', async () => {
        const { token, url } = await live();
        const before = await counts();
        for (const status of ['suspended', 'cancelled']) {
          for (const extra of [{}, { reason: null }, { reason: '   ' }]) {
            const res = await http().patch(url).set(auth(token)).send({ status, ...extra, expectedStatus: 'active' }).expect(422);
            expect(res.body.code).toBe('reason_required');
          }
        }
        expect(await counts()).toEqual(before);
      });

      it('reactivating is allowed without a reason, and records one when given', async () => {
        const { token, url } = await live('suspended');
        await http().patch(url).set(auth(token)).send({ status: 'active', expectedStatus: 'suspended' }).expect(200);
        const [last] = (await audits()).slice(-1);
        expect(last.after).not.toHaveProperty('reason');
        await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: 'x', expectedStatus: 'active' }).expect(200);
        await http().patch(url).set(auth(token)).send({ status: 'active', reason: 'Uplata stigla', expectedStatus: 'suspended' }).expect(200);
        expect((await audits()).slice(-1)[0].after).toMatchObject({ status: 'active', reason: 'Uplata stigla' });
      });

      it('a status that is already set needs no reason (no transition)', async () => {
        const { token, url } = await live('suspended');
        const before = await counts();
        await http().patch(url).set(auth(token)).send({ status: 'suspended' }).expect(200);
        expect(await counts()).toEqual(before);
      });

      it.each([
        ['a number', 5],
        ['an object', { text: 'x' }],
        ['a control character', 'a\u0000b'],
        ['a line break', 'a\nb'],
        ['a lone high surrogate', 'a\ud800b'],
        ['a lone low surrogate', 'a\udc00'],
        ['501 characters', 'x'.repeat(501)],
      ])('%s as the reason is 422 invalid_reason; 500 characters are accepted', async (_name, reason) => {
        const { token, url } = await live();
        const before = await counts();
        const res = await http().patch(url).set(auth(token)).send({ status: 'suspended', reason, expectedStatus: 'active' }).expect(422);
        expect(res.body.code).toBe('invalid_reason');
        expect(JSON.stringify(res.body)).not.toContain('xxxxx');
        expect(await counts()).toEqual(before);
        await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: 'x'.repeat(500), expectedStatus: 'active' }).expect(200);
      });

      it('the reason is audit-only: not in the outbox payload, the change feed or the subscription view', async () => {
        const { token, url } = await live();
        const secret = 'PRIVATE-REASON ime i prezime';
        const res = await http().patch(url).set(auth(token)).send({ status: 'suspended', reason: secret, expectedStatus: 'active' }).expect(200);
        expect(JSON.stringify(res.body)).not.toContain('PRIVATE-REASON');
        expect(JSON.stringify(await outbox())).not.toContain('PRIVATE-REASON');
        expect(JSON.stringify(await changes())).not.toContain('PRIVATE-REASON');
        expect(JSON.stringify(await db.select().from(schema.subscription))).not.toContain('PRIVATE-REASON');
        expect((await outbox()).slice(-1)[0].payload).toEqual({ subscriptionId: expect.any(String), change: 'status' });
      });

      it('a reason on a create is an unknown field', async () => {
        const token = await login('sales');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        const res = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id, { reason: 'x' })).expect(422);
        expect(res.body.code).toBe('unknown_field');
      });
    });

    describe('atomicity: a failing outbox write rolls the whole change back', () => {
      const trigger = async (on: boolean) => {
        if (on) {
          await db.execute(
            sql.raw(`CREATE OR REPLACE FUNCTION fail_outbox() RETURNS trigger AS 'BEGIN RAISE EXCEPTION ''outbox down''; END' LANGUAGE plpgsql`),
          );
          await db.execute(sql.raw('CREATE TRIGGER fail_outbox_trg BEFORE INSERT ON outbox_event FOR EACH ROW EXECUTE FUNCTION fail_outbox()'));
        } else {
          await db.execute(sql.raw('DROP TRIGGER IF EXISTS fail_outbox_trg ON outbox_event'));
        }
      };
      afterEach(() => trigger(false));

      it('create and patch leave no subscription change, audit or feed row behind (and answer 500, never success)', async () => {
        const token = await login('sales');
        const p = await seedProduct();
        const c = await seedClient();
        const plan = await seedPlan(p.id);
        await trigger(true);
        await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(500);
        expect(await counts()).toMatchObject({ audit: 0, outbox: 0, changes: 0 });
        expect(await db.select().from(schema.subscription)).toHaveLength(0);

        await trigger(false);
        const created = await http().post(subsUrl(c.id)).set(auth(token)).send(subBody(plan.id)).expect(201);
        await trigger(true);
        const before = await counts();
        await http().patch(`${subsUrl(c.id)}/${created.body.id}`).set(auth(token)).send({ status: 'suspended', reason: 'test', expectedStatus: 'active' }).expect(500);
        expect(await counts()).toEqual(before);
      });
    });
  });
});
