import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, nonLoginAudit, seedOperator } from './app-harness';
import { resetDb } from './db-harness';

const DAY = 864e5;
// Relative to now: an extension that still ends in the past is refused (extend_period_in_past).
const START = Date.now();

describe('subscription discount and extend (e2e)', () => {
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

  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  async function login(role: string) {
    return loginToken(app, await seedOperator(db, { email: `${role}@example.com`, roles: [role] }));
  }
  const outbox = () => db.select().from(schema.outboxEvent).orderBy(schema.outboxEvent.seq);

  async function seedPlan() {
    const [p] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
    await db.insert(schema.productModule).values([
      { productId: p.id, key: 'hotel.core', name: 'Core', core: true },
      { productId: p.id, key: 'hotel.booking_engine', name: 'Booking', remoteToggle: true },
    ]);
    const [plan] = await db
      .insert(schema.plan)
      .values({ productId: p.id, name: 'Standard', modules: ['hotel.booking_engine'], limits: {}, priceMinor: 500000, currency: 'RSD', period: 'month' })
      .returning();
    return { product: p, plan };
  }
  // One live subscription per client and product, so every subscription gets its own client.
  async function seedSub(seed: Awaited<ReturnType<typeof seedPlan>>, o: Partial<typeof schema.subscription.$inferInsert> = {}) {
    const [client] = await db.insert(schema.client).values({ name: `Klijent ${Math.random()}` }).returning();
    const [sub] = await db
      .insert(schema.subscription)
      .values({
        clientId: client.id,
        productId: seed.product.id,
        planId: seed.plan.id,
        status: 'active',
        currentPeriodStart: new Date((o.currentPeriodEnd?.getTime() ?? START + 30 * DAY) - 30 * DAY),
        currentPeriodEnd: new Date(START + 30 * DAY),
        ...o,
      })
      .returning();
    return sub;
  }
  const patchUrl = (s: { clientId: string; id: string }) => `/admin/v1/clients/${s.clientId}/subscriptions/${s.id}`;
  const extendUrl = (id: string) => `/admin/v1/subscriptions/${id}/extend`;
  const reload = async (id: string) => (await db.select().from(schema.subscription).where(eq(schema.subscription.id, id)))[0];

  describe('discount', () => {
    it('a new subscription has no discount; the view carries both fields', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const [client] = await db.insert(schema.client).values({ name: 'Hotel Dunav' }).returning();
      const res = await http()
        .post(`/admin/v1/clients/${client.id}/subscriptions`)
        .set(auth(token))
        .send({ planId: seed.plan.id, status: 'active', currentPeriodStart: new Date(START).toISOString(), currentPeriodEnd: new Date(START + 30 * DAY).toISOString() })
        .expect(201);
      expect(res.body).toMatchObject({ discountPercent: 0, discountUntil: null });
    });

    it('the list carries discountPercent as a number and discountUntil as an ISO date or null', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const plain = await seedSub(seed);
      const until = new Date(START + 60 * DAY);
      const discounted = await seedSub(seed, { discountPercent: '12.50', discountUntil: until });
      const res = await http().get('/admin/v1/subscriptions').set(auth(token)).expect(200);
      const byId = (id: string) => res.body.items.find((i: { id: string }) => i.id === id);
      expect(byId(plain.id)).toMatchObject({ discountPercent: 0, discountUntil: null });
      expect(byId(discounted.id)).toMatchObject({ discountPercent: 12.5, discountUntil: until.toISOString() });
    });

    it('can be given on creation', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const [client] = await db.insert(schema.client).values({ name: 'Hotel Dunav' }).returning();
      const until = new Date(START + 90 * DAY).toISOString();
      const res = await http()
        .post(`/admin/v1/clients/${client.id}/subscriptions`)
        .set(auth(token))
        .send({
          planId: seed.plan.id,
          status: 'active',
          currentPeriodStart: new Date(START).toISOString(),
          currentPeriodEnd: new Date(START + 30 * DAY).toISOString(),
          discountPercent: 25,
          discountUntil: until,
        })
        .expect(201);
      expect(res.body).toMatchObject({ discountPercent: 25, discountUntil: until });
      expect(Number((await reload(res.body.id)).discountPercent)).toBe(25);
    });

    it('PATCH sets it and clears the end; the audit row holds before and after', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      const until = new Date(START + 60 * DAY).toISOString();
      const res = await http().patch(patchUrl(sub)).set(auth(token)).send({ discountPercent: 12.5, discountUntil: until }).expect(200);
      expect(res.body).toMatchObject({ discountPercent: 12.5, discountUntil: until, status: 'active' });
      const stored = await reload(sub.id);
      expect(Number(stored.discountPercent)).toBe(12.5);
      expect(stored.discountUntil?.toISOString()).toBe(until);
      const [a] = await nonLoginAudit(db);
      expect(a).toMatchObject({ action: 'subscription.update', entityId: sub.id });
      expect(a.before).toMatchObject({ discountPercent: 0, discountUntil: null });
      expect(a.after).toMatchObject({ discountPercent: 12.5, discountUntil: until });
      expect(await outbox()).toHaveLength(1);

      const cleared = await http().patch(patchUrl(sub)).set(auth(token)).send({ discountUntil: null }).expect(200);
      expect(cleared.body).toMatchObject({ discountPercent: 12.5, discountUntil: null });
    });

    it.each([0, 100, 0.01, 99.99, 50])('%p is accepted (the range is 0 to 100 inclusive)', async (value) => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan(), { discountPercent: '7' });
      await http().patch(patchUrl(sub)).set(auth(token)).send({ discountPercent: value }).expect(200);
      expect(Number((await reload(sub.id)).discountPercent)).toBe(value);
    });

    it.each([
      ['below zero', -0.01],
      ['above 100', 100.01],
      ['far above', 1000],
      ['three decimals', 12.345],
      ['a string', '10'],
      ['null', null],
      ['a boolean', true],
      ['an object', {}],
    ])('%s -> 422 invalid_discount and nothing changes', async (_n, value) => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan(), { discountPercent: '7' });
      const res = await http().patch(patchUrl(sub)).set(auth(token)).send({ discountPercent: value }).expect(422);
      expect(res.body.code).toBe('invalid_discount');
      expect(Number((await reload(sub.id)).discountPercent)).toBe(7);
      expect(await nonLoginAudit(db)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    });

    it('a bad end date is refused, and the database itself refuses a percentage outside 0 to 100', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      await http().patch(patchUrl(sub)).set(auth(token)).send({ discountUntil: 'sutra' }).expect(422);
      await expect(db.update(schema.subscription).set({ discountPercent: '100.01' }).where(eq(schema.subscription.id, sub.id))).rejects.toThrow();
      await expect(db.update(schema.subscription).set({ discountPercent: '-1' }).where(eq(schema.subscription.id, sub.id))).rejects.toThrow();
    });

    it('is refused on a cancelled subscription and to an operator without subscription.write', async () => {
      const owner = await login('owner');
      const readonly = await login('readonly');
      const seed = await seedPlan();
      const sub = await seedSub(seed);
      await http().patch(patchUrl(sub)).set(auth(readonly)).send({ discountPercent: 10 }).expect(403);
      const cancelled = await seedSub(seed, { status: 'cancelled' });
      expect((await http().patch(patchUrl(cancelled)).set(auth(owner)).send({ discountPercent: 10 }).expect(409)).body.code).toBe('subscription_cancelled');
      expect(Number((await reload(sub.id)).discountPercent)).toBe(0);
    });
  });

  describe('POST /admin/v1/subscriptions/:id/extend', () => {
    const end = (sub: { currentPeriodEnd: Date }) => sub.currentPeriodEnd.toISOString();

    it('adds the days to the end the caller saw, with the audit row and outbox event of a PATCH', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      const res = await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 14, expectedPeriodEnd: end(sub), reason: 'dogovor' }).expect(200);
      const want = new Date(sub.currentPeriodEnd.getTime() + 14 * DAY).toISOString();
      expect(res.body).toMatchObject({ id: sub.id, currentPeriodEnd: want, status: 'active' });
      expect((await reload(sub.id)).currentPeriodEnd.toISOString()).toBe(want);
      const [a] = await nonLoginAudit(db);
      expect(a).toMatchObject({ action: 'subscription.update', entityId: sub.id });
      expect(a.before).toMatchObject({ currentPeriodEnd: end(sub) });
      expect(a.after).toMatchObject({ currentPeriodEnd: want, reason: 'dogovor' });
      const events = await outbox();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'subscription.changed', payload: { subscriptionId: sub.id } });
    });

    it('gives the same result as the PATCH it stands for (view, audit trail, outbox)', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const viaExtend = await seedSub(seed);
      const viaPatch = await seedSub(seed);
      const newEnd = new Date(viaExtend.currentPeriodEnd.getTime() + 30 * DAY).toISOString();
      const a = await http().post(extendUrl(viaExtend.id)).set(auth(token)).send({ days: 30, expectedPeriodEnd: end(viaExtend) }).expect(200);
      const b = await http().patch(patchUrl(viaPatch)).set(auth(token)).send({ currentPeriodEnd: newEnd, expectedPeriodEnd: end(viaPatch) }).expect(200);
      const strip = ({ id, clientId, createdAt, ...rest }: Record<string, unknown>) => rest;
      expect(strip(a.body)).toEqual(strip(b.body));
      const audit = await nonLoginAudit(db);
      expect(audit.map((r) => r.action)).toEqual(['subscription.update', 'subscription.update']);
      const shape = (r: (typeof audit)[number]) => JSON.stringify({ b: { ...(r.before as object), clientId: 0 }, a: { ...(r.after as object), clientId: 0 } });
      expect(shape(audit[0])).toBe(shape(audit[1]));
      expect(await outbox()).toHaveLength(2);
    });

    it('a stale expectedPeriodEnd -> 409 period_changed, nothing written', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      const stale = new Date(sub.currentPeriodEnd.getTime() - DAY).toISOString();
      const res = await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 7, expectedPeriodEnd: stale }).expect(409);
      expect(res.body.code).toBe('period_changed');
      expect((await reload(sub.id)).currentPeriodEnd.toISOString()).toBe(end(sub));
      expect(await nonLoginAudit(db)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
    });

    it('a second identical call after a first one -> 409 period_changed (no double extension)', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      const body = { days: 10, expectedPeriodEnd: end(sub) };
      await http().post(extendUrl(sub.id)).set(auth(token)).send(body).expect(200);
      expect((await http().post(extendUrl(sub.id)).set(auth(token)).send(body).expect(409)).body.code).toBe('period_changed');
      expect((await reload(sub.id)).currentPeriodEnd.getTime()).toBe(sub.currentPeriodEnd.getTime() + 10 * DAY);
    });

    it('without expectedPeriodEnd -> 422 precondition_required', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      expect((await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 7 }).expect(422)).body.code).toBe('precondition_required');
    });

    it.each([
      ['zero', 0],
      ['negative', -3],
      ['above a year', 367],
      ['fractional', 1.5],
      ['a string', '30'],
      ['missing', undefined],
    ])('days %s -> 422 invalid_days', async (_n, days) => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      const res = await http().post(extendUrl(sub.id)).set(auth(token)).send({ days, expectedPeriodEnd: end(sub) }).expect(422);
      expect(res.body.code).toBe('invalid_days');
      expect((await reload(sub.id)).currentPeriodEnd.toISOString()).toBe(end(sub));
    });

    it('an extension that still ends in the past -> 422 extend_period_in_past, nothing written; one that ends in the future passes', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const old = await seedSub(seed, { status: 'suspended', currentPeriodEnd: new Date(Date.now() - 60 * DAY) });
      const res = await http().post(extendUrl(old.id)).set(auth(token)).send({ days: 10, expectedPeriodEnd: end(old) }).expect(422);
      expect(res.body.code).toBe('extend_period_in_past');
      expect((await reload(old.id)).currentPeriodEnd.toISOString()).toBe(end(old));
      expect(await nonLoginAudit(db)).toHaveLength(0);
      expect(await outbox()).toHaveLength(0);
      await http().post(extendUrl(old.id)).set(auth(token)).send({ days: 90, expectedPeriodEnd: end(old) }).expect(200);
    });

    it('takes 1 and 366 days; an unknown field is refused', async () => {
      const token = await login('owner');
      const sub = await seedSub(await seedPlan());
      await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 7, expectedPeriodEnd: end(sub), status: 'active' }).expect(422);
      const one = await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 1, expectedPeriodEnd: end(sub) }).expect(200);
      await http().post(extendUrl(sub.id)).set(auth(token)).send({ days: 366, expectedPeriodEnd: one.body.currentPeriodEnd }).expect(200);
    });

    it('keeps the PATCH rules: a suspended subscription whose period still runs must be reactivated first', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const running = await seedSub(seed, { status: 'suspended', currentPeriodEnd: new Date(Date.now() + 10 * DAY) });
      const viaExtend = await http().post(extendUrl(running.id)).set(auth(token)).send({ days: 5, expectedPeriodEnd: end(running) }).expect(409);
      expect(viaExtend.body.code).toBe('extend_requires_active');
      // The very same refusal the PATCH gives.
      const viaPatch = await http()
        .patch(patchUrl(running))
        .set(auth(token))
        .send({ currentPeriodEnd: new Date(running.currentPeriodEnd.getTime() + 5 * DAY).toISOString(), expectedPeriodEnd: end(running) })
        .expect(409);
      expect(viaPatch.body.code).toBe('extend_requires_active');
      expect((await reload(running.id)).currentPeriodEnd.toISOString()).toBe(end(running));
      expect(await outbox()).toHaveLength(0);
    });

    it('a lapsed suspended subscription may be extended, a cancelled one may not', async () => {
      const token = await login('owner');
      const seed = await seedPlan();
      const lapsed = await seedSub(seed, { status: 'suspended', currentPeriodEnd: new Date(Date.now() - 5 * DAY) });
      await http().post(extendUrl(lapsed.id)).set(auth(token)).send({ days: 30, expectedPeriodEnd: end(lapsed) }).expect(200);
      const cancelled = await seedSub(seed, { status: 'cancelled' });
      const res = await http().post(extendUrl(cancelled.id)).set(auth(token)).send({ days: 30, expectedPeriodEnd: end(cancelled) }).expect(409);
      expect(res.body.code).toBe('subscription_cancelled');
    });

    it('unknown subscription -> 404; without subscription.write -> 403 and nothing written', async () => {
      const owner = await login('owner');
      const readonly = await login('readonly');
      const sub = await seedSub(await seedPlan());
      await http().post(extendUrl('00000000-0000-4000-8000-000000000000')).set(auth(owner)).send({ days: 1, expectedPeriodEnd: end(sub) }).expect(404);
      await http().post(extendUrl('not-a-uuid')).set(auth(owner)).send({ days: 1, expectedPeriodEnd: end(sub) }).expect(404);
      await http().post(extendUrl(sub.id)).set(auth(readonly)).send({ days: 1, expectedPeriodEnd: end(sub) }).expect(403);
      expect((await reload(sub.id)).currentPeriodEnd.toISOString()).toBe(end(sub));
    });
  });
});
