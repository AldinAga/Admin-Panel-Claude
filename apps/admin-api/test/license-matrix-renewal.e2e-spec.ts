import { INestApplication, Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, findKey, verifyPayloadSignature, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { seedIssuedInvoice } from './billing-fixtures';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, signedRequest, type ActivatedInstallation, type SignedOptions } from './installation-fixtures';
import { DAY, publishedKeySet, seedSubscription } from './license-fixtures';

// The licence matrix row "lapsed, then paid again" through the REAL payment path: a licence that has run out (and a
// trial in grace and past grace), then a payment posted through POST /admin/v1/payments, which pays the invoice and
// extends the subscription (subscription-extension.ts). Both consumers must follow: the hosted check answers active
// at once, and the installation's next GET /v1/license (and heartbeat) carries a NEW revision, VALID, with a
// signature that verifies against the published key set. license-state-matrix.e2e-spec.ts T16 moves the period by
// writing the row; here the money moves it.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MODULES = ['kds', 'pos'];
const INVOICE_MINOR = 120_000;

describe('licence matrix: expired or trial, then paid (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-renewal-keys-e2e-'));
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
    await keys.rotate(SYSTEM_ACTOR);
    // The issuer warns on every licence it issues for an already lapsed period.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const seed = (status: string, endInDays: number) => seedSubscription(db, { now: new Date(), status, periodEndInDays: endInDays });
  async function hostedAuth(productId: string) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'renewal', tokenHash: hashServiceToken(token) });
    return { Authorization: `Bearer ${token}` };
  }
  const check = (auth: Record<string, string>, body: object) => http().post('/v1/licenses/check').set(auth).send(body);
  function signedCall(i: ActivatedInstallation, o: SignedOptions) {
    const r = signedRequest(i, o);
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers as Record<string, string>);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  }
  const rate = async (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
  const verifies = async (env: { key_id: string; payload: Record<string, any>; signature: string }) => {
    const set = (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
    const entry = findKey({ issued_at: set.payload.issued_at, keys: set.payload.keys }, env.key_id, new Date(env.payload.issued_at));
    return entry !== null && verifyPayloadSignature(env.payload, env.signature, entry.public_key);
  };

  // An invoice for the next period, then the payment that covers it, as the finance operator does it.
  async function payNextPeriod(subscriptionId: string, clientId: string) {
    const inv = await seedIssuedInvoice(db, { subscriptionId, totalMinor: INVOICE_MINOR });
    const op = await seedOperator(db, { email: `finance-${Date.now()}@example.rs`, roles: ['finance'] });
    const today = (await db.execute<{ d: string }>(sql`SELECT (now() AT TIME ZONE 'Europe/Belgrade')::date::text AS d`)).rows[0].d;
    const res = await http()
      .post('/admin/v1/payments')
      .set('Authorization', `Bearer ${await loginToken(app, op)}`)
      .send({ clientId, amountMinor: INVOICE_MINOR, currency: 'RSD', receivedOn: today, allocations: [{ invoiceId: inv.invoiceId, amountMinor: INVOICE_MINOR }] });
    expect([res.status, res.body.status]).toEqual([201, 'posted']);
    return inv;
  }

  it.each([
    ['past_due, past grace', 'past_due', -10],
    ['active, past grace (the sweeper has not run)', 'active', -10],
  ] as const)('%s: expired, then paid: hosted check active at once, the next fetch is revision 2, VALID and verifies', async (_n, status, endInDays) => {
    const sd = await seed(status, endInDays);
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const auth = await hostedAuth(sd.productId);
    const body = { clientId: sd.clientId, installationId: inst.installationId };

    const lapsed = await signedCall(inst, { path: '/v1/license' }).expect(200);
    expect((await rate(lapsed.body, inst.installationId)).state).toBe('EXPIRED');
    expect((await check(auth, body).expect(200)).body.status).toBe('expired');

    await payNextPeriod(sd.subscriptionId, sd.clientId);

    const hosted = await check(auth, body).expect(200);
    expect(hosted.body).toMatchObject({ status: 'active', subscriptionStatus: 'active', modules: MODULES });
    expect(hosted.body.signed.payload).toMatchObject({ result: 'active', installation_id: inst.installationId });
    expect(await verifies(hosted.body.signed)).toBe(true);

    const fresh = await signedCall(inst, { path: '/v1/license' }).expect(200);
    expect(fresh.body.payload).toMatchObject({ revision: 2, subscription_status: 'active', modules: MODULES });
    expect(new Date(fresh.body.payload.valid_until).getTime()).toBeGreaterThan(Date.now());
    expect(fresh.body.payload.revision).toBeGreaterThan(lapsed.body.payload.revision);
    expect(fresh.body.signature).not.toBe(lapsed.body.signature);
    expect((await rate(fresh.body, inst.installationId)).state).toBe('VALID');
    expect(await verifies(fresh.body)).toBe(true);
    // Exactly one new licence was written by that fetch; a repeat fetch issues nothing more.
    await signedCall(inst, { path: '/v1/license' }).expect(200);
    const rows = await db.select().from(schema.license).where(eq(schema.license.installationId, inst.installationId));
    expect(rows.map((r) => r.revision).sort()).toEqual([1, 2]);
  });

  it('T33: the heartbeat after the payment reports latestRevision 2, the licence is there to fetch, and a repeat issues nothing more', async () => {
    const sd = await seed('past_due', -10);
    const inst = await activatedInstallation(db, keys, { seed: sd });
    await payNextPeriod(sd.subscriptionId, sd.clientId);

    const beat = await signedCall(inst, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) }).expect(200);
    expect(beat.body.latestRevision).toBe(2);
    const lic = await signedCall(inst, { path: '/v1/license' }).expect(200);
    expect(lic.body.payload).toMatchObject({ revision: 2, subscription_status: 'active' });
    expect((await rate(lic.body, inst.installationId)).state).toBe('VALID');
    const again = await signedCall(inst, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) }).expect(200);
    expect(again.body.latestRevision).toBe(2);
  });

  describe('trial', () => {
    it.each([
      ['inside grace', -3, 'active', 'GRACE'],
      ['past grace', -10, 'expired', 'EXPIRED'],
    ] as const)('a trial whose period ended %s: hosted %s, licence %s', async (_n, endInDays, hosted, verdict) => {
      const sd = await seed('trial', endInDays);
      const inst = await activatedInstallation(db, keys, { seed: sd });
      const res = await check(await hostedAuth(sd.productId), { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
      expect(res.body.status).toBe(hosted);
      const lic = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect((await rate(lic.body, inst.installationId)).state).toBe(verdict);
    });

    it('a trial past grace, then paid: active, revision 2, VALID', async () => {
      const sd = await seed('trial', -10);
      const inst = await activatedInstallation(db, keys, { seed: sd });
      const before = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect((await rate(before.body, inst.installationId)).state).toBe('EXPIRED');

      await payNextPeriod(sd.subscriptionId, sd.clientId);

      const hosted = await check(await hostedAuth(sd.productId), { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
      expect(hosted.body).toMatchObject({ status: 'active', subscriptionStatus: 'active' });
      const after = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(after.body.payload).toMatchObject({ revision: 2, subscription_status: 'active' });
      expect((await rate(after.body, inst.installationId)).state).toBe('VALID');
    });

    it('a running trial is VALID and a trial inside grace is GRACE, both with their modules', async () => {
      for (const [endInDays, verdict] of [[30, 'VALID'], [-3, 'GRACE']] as const) {
        await resetDb(db);
        await keys.rotate(SYSTEM_ACTOR);
        const sd = await seed('trial', endInDays);
        const inst = await activatedInstallation(db, keys, { seed: sd });
        const lic = await signedCall(inst, { path: '/v1/license' }).expect(200);
        expect(lic.body.payload).toMatchObject({ subscription_status: 'trial', modules: MODULES });
        expect((await rate(lic.body, inst.installationId)).state).toBe(verdict);
      }
    });
  });
});
