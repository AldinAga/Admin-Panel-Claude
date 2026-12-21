import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { findKey, verifyPayloadSignature, verifySignedLicenseCheck, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { Controller, Get, Logger, Module, UseGuards } from '@nestjs/common';
import { KeysService } from '../src/keys/keys.service';
import { recordSubscriptionChange } from '../src/licenses/outbox';
import { routeHandlers } from '../src/operators/permissions';
import { hashServiceToken, newServiceToken, PRODUCT_FROM_TOKEN_METADATA, ServiceTokenGuard, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedInstallation, seedSubscription, Seed } from './license-fixtures';
import { activatedInstallation } from './installation-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

// The answer without its `signed` envelope: what an older hub reads.
const unsigned = (body: Record<string, unknown>) => {
  const rest = { ...body };
  delete rest.signed;
  return rest;
};

interface CheckEnvelope {
  format?: number;
  key_id: string;
  payload: Record<string, any>;
  signature?: string;
}

// What a hub does: take the key the envelope names from the PUBLISHED key set
// (GET /v1/keys), the one valid at issued_at, and verify the signature over the
// payload. Anything that is not a clean "yes" is a "no".
const verifiesAgainst = (env: CheckEnvelope, set: SignedKeySet): boolean => {
  const entry = findKey({ issued_at: set.payload.issued_at, keys: set.payload.keys }, env.key_id, new Date(env.payload.issued_at));
  return entry !== null && verifyPayloadSignature(env.payload, env.signature as string, entry.public_key);
};

describe('hosted-service API (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hosted-api-keys-e2e-'));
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
    // A licence check is signed, so there must be an active key.
    await keys.rotate(SYSTEM_ACTOR);
  });

  async function tokenFor(productId: string, role: ServiceTokenRole = 'hosted_service', revoked = false) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({
      productId,
      role,
      name: 'test',
      tokenHash: hashServiceToken(token),
      revokedAt: revoked ? new Date() : null,
    });
    return token;
  }
  const change = (s: Seed, kind: 'created' | 'updated' | 'cancelled' = 'created') =>
    db.insert(schema.subscriptionChange).values({ productId: s.productId, clientId: s.clientId, subscriptionId: s.subscriptionId, kind });

  // A second product whose subscription belongs to the SAME client, with
  // modules that differ from the first, so a query that ignores the product
  // returns visibly wrong data.
  async function secondProductFor(first: Seed, status = 'active') {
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
        status,
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30),
      })
      .returning();
    return { productId: product.id, productKey: key, subscriptionId: sub.id, clientId: first.clientId };
  }

  describe('GET /v1/products/:productKey/changes', () => {
    it('returns only that product\'s changes, ascending, honouring since and limit', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      await change(a, 'created');
      await change(b, 'created'); // another product, in the middle
      await change(a, 'updated');
      await change(a, 'cancelled');
      const t = await tokenFor(a.productId);

      const all = await http().get(`/v1/products/${a.productKey}/changes`).set(bearer(t)).expect(200);
      expect(all.body.changes.map((c: { kind: string }) => c.kind)).toEqual(['created', 'updated', 'cancelled']);
      expect(all.body.changes[0]).toMatchObject({ clientId: a.clientId, subscriptionId: a.subscriptionId });
      const seqs: number[] = all.body.changes.map((c: { seq: number }) => c.seq);
      expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
      expect(all.body.nextSince).toBe(seqs[2]);
      expect(JSON.stringify(all.body)).not.toContain(b.clientId);

      const page = await http().get(`/v1/products/${a.productKey}/changes?limit=2`).set(bearer(t)).expect(200);
      expect(page.body.changes).toHaveLength(2);
      expect(page.body.nextSince).toBe(seqs[1]);
      const rest = await http().get(`/v1/products/${a.productKey}/changes?since=${page.body.nextSince}`).set(bearer(t)).expect(200);
      expect(rest.body.changes.map((c: { seq: number }) => c.seq)).toEqual([seqs[2]]);

      const none = await http().get(`/v1/products/${a.productKey}/changes?since=${seqs[2]}`).set(bearer(t)).expect(200);
      expect(none.body).toEqual({ changes: [], nextSince: seqs[2] });
    });

    it('rejects a negative, fractional, non-numeric or unsafe since, and a bad limit', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const t = await tokenFor(a.productId);
      for (const since of ['-1', '1.5', 'abc', '9007199254740993', '1e3', '']) {
        const res = await http().get(`/v1/products/${a.productKey}/changes?since=${since}`).set(bearer(t));
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('validation_error');
      }
      await http().get(`/v1/products/${a.productKey}/changes?limit=0`).set(bearer(t)).expect(400);
      // Over the cap is clamped, not refused.
      await http().get(`/v1/products/${a.productKey}/changes?limit=100000`).set(bearer(t)).expect(200);
    });

    it('a token of another product -> 403 forbidden_product', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      await change(b);
      const t = await tokenFor(a.productId);
      const res = await http().get(`/v1/products/${b.productKey}/changes`).set(bearer(t)).expect(403);
      expect(res.body.code).toBe('forbidden_product');
    });

    it('a product_publisher token -> 403 forbidden_role; no, unknown or revoked token -> 401', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const publisher = await tokenFor(a.productId, 'product_publisher');
      const revoked = await tokenFor(a.productId, 'hosted_service', true);
      expect((await http().get(`/v1/products/${a.productKey}/changes`).set(bearer(publisher)).expect(403)).body.code).toBe('forbidden_role');
      expect((await http().get(`/v1/products/${a.productKey}/changes`).expect(401)).body.code).toBe('token_invalid');
      expect((await http().get(`/v1/products/${a.productKey}/changes`).set(bearer(newServiceToken())).expect(401)).body.code).toBe('token_invalid');
      expect((await http().get(`/v1/products/${a.productKey}/changes`).set(bearer(revoked)).expect(401)).body.code).toBe('token_invalid');
    });
  });

  describe('POST /v1/licenses/check', () => {
    const check = (token: string | undefined, body: unknown) => {
      const r = http().post('/v1/licenses/check');
      if (token) r.set(bearer(token));
      return r.send(body as object);
    };

    it('a live subscription answers active with the effective modules and limits of the token\'s product', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const other = await secondProductFor(a);
      const t = await tokenFor(a.productId);
      const res = await check(t, { clientId: a.clientId }).expect(200);
      const [sub] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, a.subscriptionId));
      expect(unsigned(res.body)).toEqual({
        status: 'active',
        subscriptionStatus: 'active',
        modules: ['kds', 'pos'],
        limits: { sms: 100, installations: 1 },
        // Ruling R18: the hosted service sees the same end dates an on-prem licence carries.
        currentPeriodEnd: sub.currentPeriodEnd.toISOString(),
        graceUntil: new Date(sub.currentPeriodEnd.getTime() + 7 * 86_400_000).toISOString(),
      });
      // The same client, asked through the other product's token, gets that product's rights.
      const t2 = await tokenFor(other.productId);
      const res2 = await check(t2, { clientId: a.clientId }).expect(200);
      expect(res2.body.modules).toEqual(['other.core', 'other.extra']);
    });

    it('a limit the plan does not carry is absent from the answer, never null, 0 or a default', async () => {
      // The hotel hub treats a limit the licence does not carry as a ban, so a
      // filled-in 0/null would switch a feature off (or, for null, on) by accident.
      const [client] = await db.insert(schema.client).values({ name: 'Hotel' }).returning();
      const [product] = await db.insert(schema.product).values({ key: `hotel_${Math.random().toString(36).slice(2, 8)}`, name: 'Hotel' }).returning();
      await db.insert(schema.productModule).values([
        { productId: product.id, key: 'hotel.core', name: 'Core', core: true },
        { productId: product.id, key: 'hotel.spa', name: 'Spa' },
        { productId: product.id, key: 'hotel.reports', name: 'Reports' },
      ]);
      await db.insert(schema.productLimitType).values([
        { productId: product.id, key: 'rooms', name: 'Rooms', unit: 'count' },
        { productId: product.id, key: 'website_languages', name: 'Website languages', unit: 'count' },
      ]);
      const [plan] = await db
        .insert(schema.plan)
        .values({ productId: product.id, name: 'Small', modules: ['hotel.spa'], limits: { rooms: 40 }, priceMinor: 1, currency: 'RSD', period: 'month' })
        .returning();
      await db.insert(schema.subscription).values({
        clientId: client.id,
        productId: product.id,
        planId: plan.id,
        status: 'active',
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30),
      });

      const res = await check(await tokenFor(product.id), { clientId: client.id }).expect(200);
      expect(res.body.status).toBe('active');
      expect(res.body.modules).toEqual(['hotel.core', 'hotel.spa']);
      // installations is the built-in default; rooms is the plan's; website_languages is not carried.
      expect(res.body.limits).toEqual({ installations: 1, rooms: 40 });
      expect(Object.keys(res.body.limits)).not.toContain('website_languages');
    });

    it('a client with only another product\'s subscription -> none, never that product\'s data', async () => {
      const hotelOnly = await seedSubscription(db, { now: new Date() });
      const pos = await seedSubscription(db, { now: new Date() });
      const t = await tokenFor(pos.productId);
      const res = await check(t, { clientId: hotelOnly.clientId }).expect(200);
      expect(unsigned(res.body)).toEqual({ status: 'none', modules: [], limits: {} });
      // Unknown client: same answer, so existence is not revealed.
      const unknown = await check(t, { clientId: '00000000-0000-4000-8000-000000000000' }).expect(200);
      expect(unsigned(unknown.body)).toEqual({ status: 'none', modules: [], limits: {} });
    });

    it('trial and past_due are active, suspended is suspended, cancelled is none', async () => {
      for (const [status, expected] of [
        ['trial', 'active'],
        ['past_due', 'active'],
        ['suspended', 'suspended'],
        ['cancelled', 'none'],
      ] as const) {
        await resetDb(db);
        await keys.rotate(SYSTEM_ACTOR); // resetDb removed the signing key
        const s = await seedSubscription(db, { now: new Date(), status });
        const res = await check(await tokenFor(s.productId), { clientId: s.clientId }).expect(200);
        expect(res.body.status).toBe(expected);
        if (expected === 'active') expect(res.body).toMatchObject({ subscriptionStatus: status, modules: ['kds', 'pos'] });
        else expect(unsigned(res.body)).toEqual({ status: expected, modules: [], limits: {} });
      }
    });

    // Ruling R18: an on-prem licence stops granting anything after grace_until;
    // a hosted product must see the same expiry, not "active forever".
    describe('expiry after the grace period', () => {
      const MIN = 60_000;
      const DAYS = 86_400_000;
      const setEnd = (id: string, end: Date, status?: string) =>
        db.update(schema.subscription).set({ currentPeriodStart: new Date(end.getTime() - 30 * DAYS), currentPeriodEnd: end, ...(status ? { status } : {}) }).where(eq(schema.subscription.id, id));

      it('period ended but still inside grace (7 d, product default): still active, dates reported', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const end = new Date(Date.now() - 7 * DAYS + 5 * MIN);
        await setEnd(a.subscriptionId, end);
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
        expect(res.body).toMatchObject({
          status: 'active',
          modules: ['kds', 'pos'],
          currentPeriodEnd: end.toISOString(),
          graceUntil: new Date(end.getTime() + 7 * DAYS).toISOString(),
        });
      });

      it.each(['trial', 'active', 'past_due'])(
        'a %s subscription past period end + grace is expired with no modules or limits, and the dates',
        async (status) => {
          const a = await seedSubscription(db, { now: new Date() });
          const end = new Date(Date.now() - 7 * DAYS - 5 * MIN);
          await setEnd(a.subscriptionId, end, status);
          const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
          expect(unsigned(res.body)).toEqual({
            status: 'expired',
            modules: [],
            limits: {},
            currentPeriodEnd: end.toISOString(),
            graceUntil: new Date(end.getTime() + 7 * DAYS).toISOString(),
          });
        },
      );

      it("uses the product's own grace_days, not a global one", async () => {
        const a = await seedSubscription(db, { now: new Date(), graceDays: 30 });
        const end = new Date(Date.now() - 20 * DAYS);
        await setEnd(a.subscriptionId, end);
        const t = await tokenFor(a.productId);
        expect((await check(t, { clientId: a.clientId }).expect(200)).body.status).toBe('active');
        await db.update(schema.product).set({ graceDays: 10 }).where(eq(schema.product.id, a.productId));
        expect((await check(t, { clientId: a.clientId }).expect(200)).body.status).toBe('expired');
      });

      it('an expired period does not hide behind suspended: suspended still answers suspended', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        await setEnd(a.subscriptionId, new Date(Date.now() - 30 * DAYS), 'suspended');
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
        expect(unsigned(res.body)).toEqual({ status: 'suspended', modules: [], limits: {} });
      });
    });

    it('takes the product from the token only: a productId in the body is refused', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      const res = await check(await tokenFor(b.productId), { clientId: a.clientId, productId: a.productId }).expect(422);
      expect(res.body.code).toBe('unknown_field');
    });

    it('rejects a missing or malformed clientId', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const t = await tokenFor(a.productId);
      await check(t, {}).expect(422);
      await check(t, { clientId: 'nope' }).expect(422);
      await check(t, { clientId: 5 }).expect(422);
    });

    it('stored rights that no longer compute -> 200 status error with a code, no invented modules', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      // Catalogue drift: the plan now names a module the catalogue has never had.
      await db.update(schema.plan).set({ modules: ['ghost'] }).where(eq(schema.plan.id, a.planId));
      const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
      expect(res.body.status).toBe('error');
      expect(typeof res.body.code).toBe('string');
      expect(res.body.modules).toBeUndefined();
    });

    it('wrong role -> 403 forbidden_role, no token -> 401 (the role check applies without :productKey)', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const res = await check(await tokenFor(a.productId, 'product_publisher'), { clientId: a.clientId }).expect(403);
      expect(res.body.code).toBe('forbidden_role');
      await check(undefined, { clientId: a.clientId }).expect(401);
    });

    // The unsigned fields above are for older hubs. A hub that verifies trusts
    // only `signed`, checked against the key set from GET /v1/keys.
    describe('signed answer', () => {
      const keySet = async () => (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
      const activeKey = (set: SignedKeySet) => set.payload.keys.find((k) => k.active_until === null)!;
      const signedOf = async (token: string, body: Record<string, unknown>) => (await check(token, body).expect(200)).body.signed as CheckEnvelope;

      it('is signed by the active key, bound to product and client, and short-lived', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const t = await tokenFor(a.productId);
        const res = await check(t, { clientId: a.clientId }).expect(200);
        const env = res.body.signed as CheckEnvelope;
        const set = await keySet();
        const active = activeKey(set);

        expect(env.format).toBe(1);
        expect(env.key_id).toBe(active.key_id);
        expect(verifyPayloadSignature(env.payload, env.signature as string, active.public_key)).toBe(true);
        expect(verifiesAgainst(env, set)).toBe(true);
        // The signed statement says what the unsigned fields say.
        expect(env.payload).toEqual({
          type: 'license_check',
          product: a.productKey,
          client_id: a.clientId,
          installation_id: null,
          nonce: null,
          result: 'active',
          subscription_status: 'active',
          modules: res.body.modules,
          limits: res.body.limits,
          current_period_end: res.body.currentPeriodEnd,
          grace_until: res.body.graceUntil,
          error_code: null,
          issued_at: env.payload.issued_at,
          expires_at: env.payload.expires_at,
        });
        expect(env.payload.modules).toEqual(['kds', 'pos']);
        const issued = Date.parse(env.payload.issued_at);
        expect(Math.abs(issued - Date.now())).toBeLessThan(60_000);
        expect(Date.parse(env.payload.expires_at) - issued).toBe(10 * 60_000);
      });

      it('a removed, empty, swapped or tampered signature or payload does not verify', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const t = await tokenFor(a.productId);
        const env = await signedOf(t, { clientId: a.clientId });
        const set = await keySet();
        // Control: the untouched envelope verifies, so the "false" answers below mean something.
        expect(verifiesAgainst(env, set)).toBe(true);

        const withPayload = (patch: Record<string, unknown>): CheckEnvelope => ({ ...env, payload: { ...env.payload, ...patch } });
        const tampered: Array<[string, CheckEnvelope]> = [
          ['extra module', withPayload({ modules: [...env.payload.modules, 'ghost'] })],
          ['bigger limit', withPayload({ limits: { ...env.payload.limits, sms: 1_000_000 } })],
          ['result flipped', withPayload({ result: 'suspended' })],
          ['other client', withPayload({ client_id: '00000000-0000-4000-8000-000000000000' })],
          ['other product', withPayload({ product: 'other_product' })],
          ['later expiry', withPayload({ expires_at: '2099-01-01T00:00:00.000Z' })],
          ['nonce added', withPayload({ nonce: 'a'.repeat(16) })],
          ['empty signature', { ...env, signature: '' }],
          ['signature of another answer', { ...env, signature: (await signedOf(t, { clientId: a.clientId, nonce: 'b'.repeat(16) })).signature }],
          ['one signature character changed', { ...env, signature: (env.signature as string).replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }],
        ];
        for (const [what, forged] of tampered) expect([what, verifiesAgainst(forged, set)]).toEqual([what, false]);

        const noSignature: CheckEnvelope = { ...env };
        delete noSignature.signature;
        expect(verifiesAgainst(noSignature, set)).toBe(false);
      });

      it('echoes a request nonce into the signed payload, and refuses a malformed one', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const t = await tokenFor(a.productId);
        const nonce = 'hub-nonce_0123456789';
        const env = await signedOf(t, { clientId: a.clientId, nonce });
        expect(env.payload.nonce).toBe(nonce);
        expect(verifiesAgainst(env, await keySet())).toBe(true);
        for (const bad of ['short', 'has space in it 0123456789', 'x'.repeat(65), 5]) {
          const res = await check(t, { clientId: a.clientId, nonce: bad }).expect(422);
          expect(res.body.code).toBe('validation_error');
        }
      });

      it('binds an installation of this client, and answers none for anyone else\'s', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const b = await seedSubscription(db, { now: new Date() });
        const mine = await activatedInstallation(db, keys, { seed: a, withLicense: false });
        const theirs = await activatedInstallation(db, keys, { seed: b, withLicense: false });
        const t = await tokenFor(a.productId);
        const set = await keySet();

        const ok = await check(t, { clientId: a.clientId, installationId: mine.installationId }).expect(200);
        expect(ok.body.status).toBe('active');
        expect(ok.body.signed.payload).toMatchObject({ installation_id: mine.installationId, result: 'active' });
        expect(verifiesAgainst(ok.body.signed, set)).toBe(true);

        const foreign = await check(t, { clientId: a.clientId, installationId: theirs.installationId }).expect(200);
        expect(unsigned(foreign.body)).toEqual({ status: 'none', modules: [], limits: {} });
        expect(foreign.body.signed.payload).toMatchObject({ installation_id: theirs.installationId, result: 'none', modules: [], limits: {} });
        expect(verifiesAgainst(foreign.body.signed, set)).toBe(true);

        // A revoked installation is no longer one the client may run.
        await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, mine.installationId));
        const revoked = await check(t, { clientId: a.clientId, installationId: mine.installationId }).expect(200);
        expect(revoked.body.signed.payload.result).toBe('none');

        await check(t, { clientId: a.clientId, installationId: 'nope' }).expect(422);
      });

      // seedSubscription makes a new product each call, so the test above is
      // cross-product. Here the product is the same and only the client differs:
      // the subscription predicate (installation.subscriptionId = sub.id) must hold.
      it('an installation of ANOTHER client of the SAME product is none for this client, active for its own', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const [clientB] = await db.insert(schema.client).values({ name: 'Klijent B' }).returning();
        const [subB] = await db
          .insert(schema.subscription)
          .values({ clientId: clientB.id, productId: a.productId, planId: a.planId, status: 'active', currentPeriodStart: new Date(Date.now() - 86_400_000), currentPeriodEnd: new Date(Date.now() + 86_400_000 * 30) })
          .returning();
        const instB = await seedInstallation(db, subB.id);
        const t = await tokenFor(a.productId);
        const set = await keySet();

        // Control: B's own credentials accept B's installation, so "none" below is not a broken fixture.
        const own = await check(t, { clientId: clientB.id, installationId: instB }).expect(200);
        expect(own.body.signed.payload).toMatchObject({ result: 'active', client_id: clientB.id, installation_id: instB });

        const cross = await check(t, { clientId: a.clientId, installationId: instB }).expect(200);
        expect(unsigned(cross.body)).toEqual({ status: 'none', modules: [], limits: {} });
        expect(cross.body.signed.payload).toMatchObject({ client_id: a.clientId, installation_id: instB, result: 'none', modules: [], limits: {} });
        expect(verifiesAgainst(cross.body.signed, set)).toBe(true);
      });

      it('an expired answer is signed and verifies, with no modules and the dates', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const end = new Date(Date.now() - 8 * 86_400_000);
        await db.update(schema.subscription).set({ currentPeriodStart: new Date(end.getTime() - 30 * 86_400_000), currentPeriodEnd: end }).where(eq(schema.subscription.id, a.subscriptionId));
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
        expect(res.body.status).toBe('expired');
        expect(res.body.signed.payload).toMatchObject({
          result: 'expired',
          subscription_status: null,
          modules: [],
          limits: {},
          current_period_end: end.toISOString(),
          grace_until: new Date(end.getTime() + 7 * 86_400_000).toISOString(),
          error_code: null,
        });
        expect(verifiesAgainst(res.body.signed, await keySet())).toBe(true);
      });

      it('suspended, none and error answers are signed too', async () => {
        const suspended = await seedSubscription(db, { now: new Date(), status: 'suspended' });
        const drifted = await seedSubscription(db, { now: new Date() });
        await db.update(schema.plan).set({ modules: ['ghost'] }).where(eq(schema.plan.id, drifted.planId));
        const set = await keySet();

        const s = await check(await tokenFor(suspended.productId), { clientId: suspended.clientId }).expect(200);
        expect(s.body.signed.payload).toMatchObject({ result: 'suspended', modules: [], limits: {}, subscription_status: null });
        const n = await check(await tokenFor(suspended.productId), { clientId: '00000000-0000-4000-8000-000000000000' }).expect(200);
        expect(n.body.signed.payload).toMatchObject({ result: 'none', modules: [], limits: {} });
        const e = await check(await tokenFor(drifted.productId), { clientId: drifted.clientId }).expect(200);
        expect(e.body.signed.payload).toMatchObject({ result: 'error', modules: [], error_code: e.body.code });
        expect(typeof e.body.signed.payload.error_code).toBe('string');
        for (const r of [s, n, e]) expect(verifiesAgainst(r.body.signed, set)).toBe(true);
      });

      // A valid request is never a 500: bad stored data is a signed `error` the hub reads as an outage.
      // This one is caught in evaluate() (catalogue drift), before signCheck is reached.
      it('a stored fractional limit is a 200 signed invalid_limit error (evaluate path), with no modules or limits', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        await db.update(schema.plan).set({ limits: { seats: 1.5 } }).where(eq(schema.plan.id, a.planId));
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
        expect(res.body).toMatchObject({ status: 'error', code: 'invalid_limit' });
        expect(res.body.signed.payload).toMatchObject({ result: 'error', error_code: 'invalid_limit', modules: [], limits: {} });
        expect(verifiesAgainst(res.body.signed, await keySet())).toBe(true);
      });

      // 4M days of grace is a valid Date, so evaluate() answers `active`; its ISO year has six digits,
      // the kit refuses it, and signCheck turns that into the signed error. The only way here from the API.
      it('a grace past year 9999 reaches signCheck: 200 signed license_check_invalid, logged with the subscription id only', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        await db.update(schema.product).set({ graceDays: 4_000_000 }).where(eq(schema.product.id, a.productId));
        const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const res = await check(await tokenFor(a.productId), { clientId: a.clientId, nonce: 'grace-nonce_0123456789' }).expect(200);
          expect(res.body).toMatchObject({ status: 'error', code: 'license_check_invalid' });
          expect(res.body.signed.payload).toMatchObject({ result: 'error', error_code: 'license_check_invalid', modules: [], limits: {}, grace_until: null });
          expect(verifiesAgainst(res.body.signed, await keySet())).toBe(true);
          expect(warn.mock.calls.map((c) => c[0])).toEqual([`licence check answered error: license_check_invalid (subscription ${a.subscriptionId})`]);
        } finally {
          warn.mockRestore();
        }
      });

      it('a grace so long that its date does not exist is a 200 signed error', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        await db.update(schema.product).set({ graceDays: 2_000_000_000 }).where(eq(schema.product.id, a.productId));
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(200);
        expect(res.body).toMatchObject({ status: 'error', code: 'license_check_invalid' });
        expect(res.body.signed.payload).toMatchObject({ result: 'error', error_code: 'license_check_invalid', modules: [], limits: {} });
      });

      // Every subscription state x period position x installation binding: 200, never 500.
      const lifecycle: Array<[string, number]> = [];
      for (const status of ['trial', 'active', 'past_due', 'suspended', 'cancelled']) {
        for (const days of [30, -3, -10]) lifecycle.push([status, days]);
      }
      it.each(lifecycle)('%s with the period ending in %i days answers 200 for every installation binding', async (status, days) => {
        const a = await seedSubscription(db, { now: new Date(), status, periodEndInDays: days });
        const other = await seedSubscription(db, { now: new Date() });
        const mine = await seedInstallation(db, a.subscriptionId);
        const revoked = await seedInstallation(db, a.subscriptionId);
        await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, revoked));
        const foreign = await seedInstallation(db, other.subscriptionId);
        const t = await tokenFor(a.productId);
        const set = await keySet();
        const nonce = 'matrix-nonce_0123456789';
        for (const installationId of [undefined, mine, revoked, foreign]) {
          const res = await check(t, { clientId: a.clientId, installationId, nonce });
          expect([status, days, installationId, res.status]).toEqual([status, days, installationId, 200]);
          expect(verifiesAgainst(res.body.signed, set)).toBe(true);
          // Grace is 7 days: -3 is inside it, -10 is past it. A bound installation must be a live one of this subscription.
          const bound = installationId === undefined || installationId === mine; // revoked and foreign are not
          const expected =
            status === 'cancelled' || !bound ? 'none' : status === 'suspended' ? 'suspended' : days === -10 ? 'expired' : 'active';
          expect([status, days, installationId, res.body.signed.payload.result, res.body.status]).toEqual([status, days, installationId, expected, expected]);
        }
      });

      // What a hub calls: the kit's own verifier, with the nonce it sent and the key set it trusts.
      it('the kit\'s verifySignedLicenseCheck accepts every answer kind and binds it to the request', async () => {
        const nonce = 'hub-nonce_0123456789';
        const a = await seedSubscription(db, { now: new Date() });
        const mine = await activatedInstallation(db, keys, { seed: a, withLicense: false });
        const exp = await seedSubscription(db, { now: new Date() });
        const end = new Date(Date.now() - 8 * 86_400_000);
        await db.update(schema.subscription).set({ currentPeriodStart: new Date(end.getTime() - 30 * 86_400_000), currentPeriodEnd: end }).where(eq(schema.subscription.id, exp.subscriptionId));
        const sus = await seedSubscription(db, { now: new Date(), status: 'suspended' });
        const drifted = await seedSubscription(db, { now: new Date() });
        await db.update(schema.plan).set({ modules: ['ghost'] }).where(eq(schema.plan.id, drifted.planId));
        const set = await keySet();
        const trusted = { issued_at: set.payload.issued_at, keys: set.payload.keys };
        const none = '00000000-0000-4000-8000-000000000000';
        const verdict = (signed: unknown, expected: { product: string; clientId: string; installationId?: string | null; nonce: string }) =>
          verifySignedLicenseCheck({ signed, keySet: trusted, expected, now: new Date() });

        const cases: Array<[string, Seed, string, string | null, string]> = [
          ['active', a, a.clientId, mine.installationId, 'active'],
          ['expired', exp, exp.clientId, null, 'expired'],
          ['suspended', sus, sus.clientId, null, 'suspended'],
          ['none', sus, none, null, 'none'],
          ['error', drifted, drifted.clientId, null, 'error'],
        ];
        for (const [what, seed, clientId, installationId, result] of cases) {
          const res = await check(await tokenFor(seed.productId), { clientId, installationId, nonce }).expect(200);
          const expected = { product: seed.productKey, clientId, installationId, nonce };
          const v = verdict(res.body.signed, expected);
          expect([what, v.ok]).toEqual([what, true]);
          if (v.ok) expect(v.payload.result).toBe(result);
          // The same answer is not accepted for another request.
          expect([what, verdict(res.body.signed, { ...expected, nonce: 'other-nonce_012345678' })]).toEqual([what, { ok: false, reason: 'wrong_nonce' }]);
          expect([what, verdict(res.body.signed, { ...expected, clientId: '00000000-0000-4000-8000-0000000000ff' })]).toEqual([what, { ok: false, reason: 'wrong_client' }]);
          expect([what, verdict(res.body.signed, { ...expected, product: 'other_product' })]).toEqual([what, { ok: false, reason: 'wrong_product' }]);
        }
      });

      it('after a key rotation the answer is signed by the new active key', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const t = await tokenFor(a.productId);
        const before = await signedOf(t, { clientId: a.clientId });
        expect(before.key_id).toBe(activeKey(await keySet()).key_id);

        await keys.rotate(SYSTEM_ACTOR);
        const set = await keySet();
        const active = activeKey(set);
        expect(active.key_id).not.toBe(before.key_id);

        const after = await signedOf(t, { clientId: a.clientId });
        expect(after.key_id).toBe(active.key_id);
        expect(verifyPayloadSignature(after.payload, after.signature as string, active.public_key)).toBe(true);
        expect(verifiesAgainst(after, set)).toBe(true);
        // The earlier answer is still the old key's, and the new key does not vouch for it.
        expect(verifyPayloadSignature(before.payload, before.signature as string, active.public_key)).toBe(false);
        expect(verifiesAgainst(before, set)).toBe(true);
      });

      it('without an active signing key the check fails closed: 503, never an unsigned answer', async () => {
        await resetDb(db); // removes the key rotated in beforeEach
        const a = await seedSubscription(db, { now: new Date() });
        const res = await check(await tokenFor(a.productId), { clientId: a.clientId }).expect(503);
        expect(res.body.code).toBe('no_signing_key');
        expect(res.body.status).toBeUndefined();
        expect(res.body.modules).toBeUndefined();
      });

      it('when the active key file is gone the check fails closed: 503 signing_key_unavailable, never an unsigned answer', async () => {
        const a = await seedSubscription(db, { now: new Date() });
        const t = await tokenFor(a.productId);
        await check(t, { clientId: a.clientId }).expect(200); // control: signs while the key file exists
        await rm(join(dir, `${activeKey(await keySet()).key_id}.pem`));
        const res = await check(t, { clientId: a.clientId }).expect(503);
        expect(res.body.code).toBe('signing_key_unavailable');
        expect(res.body.status).toBeUndefined();
        expect(res.body.signed).toBeUndefined();
      });
    });
  });

  it('every route guarded by a ServiceTokenGuard has :productKey in its path or is marked @ProductFromToken, with the right role', () => {
    const found = new Map<string, string>();
    const bad: string[] = [];
    for (const m of app.get(ModulesContainer).values()) {
      for (const w of m.controllers.values()) {
        const ctor = w.metatype as Function | null;
        if (!ctor) continue;
        const classPath = String(Reflect.getMetadata(PATH_METADATA, ctor) ?? '');
        const onClass: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ctor) ?? [];
        for (const [name, fn] of routeHandlers(ctor)) {
          const guards = [...onClass, ...((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[]) ?? [])];
          const role = guards.map((g) => (g as { serviceTokenRole?: string }).serviceTokenRole).find((r) => r !== undefined);
          if (role === undefined) continue;
          const id = `${ctor.name}.${name}`;
          const fullPath = `${classPath}/${String(Reflect.getMetadata(PATH_METADATA, fn) ?? '')}`;
          const marked = Reflect.getMetadata(PRODUCT_FROM_TOKEN_METADATA, fn) === true;
          if (!fullPath.includes(':productKey') && !marked) bad.push(id);
          found.set(id, role);
        }
      }
    }
    expect(bad).toEqual([]);
    expect(Object.fromEntries(found)).toEqual({
      'HostedLicenseCheckController.check': 'hosted_service',
      'HostedChangesController.changes': 'hosted_service',
      'HostedClientsController.get': 'hosted_service',
      'HostedInstallationsController.request': 'hosted_service',
      'HostedOwnerInviteController.read': 'hosted_service',
      'HostedOwnerInviteController.claim': 'hosted_service',
      'ManifestsController.publish': 'product_publisher',
      'ReleasesPublishController.publish': 'product_publisher',
    });
  });

  it('the licence-check route is the one marked product-from-token', () => {
    const marked: string[] = [];
    for (const m of app.get(ModulesContainer).values()) {
      for (const w of m.controllers.values()) {
        const ctor = w.metatype as Function | null;
        if (!ctor) continue;
        for (const [name, fn] of routeHandlers(ctor)) {
          if (Reflect.getMetadata(PRODUCT_FROM_TOKEN_METADATA, fn) === true) marked.push(`${ctor.name}.${name}`);
        }
      }
    }
    expect(marked).toEqual(['HostedLicenseCheckController.check']);
  });

  describe('feed ordering', () => {
    // seq is assigned at INSERT but visible at COMMIT. Transaction A inserts
    // first (lower seq) and is slow to commit; B inserts after. Without the
    // advisory lock B would commit first and a poller could read B, advance past
    // A's seq and never see A.
    it('a second writer waits for the first to commit, so the feed delivers both in seq order', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const t = await tokenFor(s.productId);
      const row = (kind: 'created' | 'updated') => ({ productId: s.productId, clientId: s.clientId, subscriptionId: s.subscriptionId, kind });

      let releaseA!: () => void;
      const aMayCommit = new Promise<void>((r) => (releaseA = r));
      let aInserted!: () => void;
      const aHasInserted = new Promise<void>((r) => (aInserted = r));
      const txA = db.transaction(async (tx) => {
        await recordSubscriptionChange(tx, row('created'));
        aInserted();
        await aMayCommit;
      });
      await aHasInserted;

      let bCommitted = false;
      const txB = db
        .transaction((tx) => recordSubscriptionChange(tx, row('updated')))
        .then(() => {
          bCommitted = true;
        });
      await new Promise((r) => setTimeout(r, 400));
      const bWaited = !bCommitted;
      // Nothing is visible yet, and nothing can be read out of order.
      const early = await http().get(`/v1/products/${s.productKey}/changes`).set(bearer(t));
      // Always let A finish, or a failing assertion would leave its transaction open.
      releaseA();
      expect(bWaited).toBe(true);
      expect(early.body.changes).toEqual([]);
      await Promise.all([txA, txB]);
      const res = await http().get(`/v1/products/${s.productKey}/changes`).set(bearer(t)).expect(200);
      expect(res.body.changes.map((c: { kind: string }) => c.kind)).toEqual(['created', 'updated']);
    });
  });

  describe('guard without :productKey', () => {
    @Controller('probe-token')
    @UseGuards(ServiceTokenGuard('hosted_service'))
    class UnmarkedProbe {
      @Get()
      get() {
        return { ok: true };
      }
    }
    @Module({ controllers: [UnmarkedProbe] })
    class ProbeModule {}

    it('fails closed (403 forbidden_product) when the route neither has :productKey nor is marked', async () => {
      const probe = await createTestApp([ProbeModule]);
      try {
        const s = await seedSubscription(probe.db, { now: new Date() });
        const t = await tokenFor(s.productId);
        const res = await request(probe.app.getHttpServer()).get('/probe-token').set(bearer(t)).expect(403);
        expect(res.body.code).toBe('forbidden_product');
      } finally {
        await probe.app.close();
      }
    });
  });
});
