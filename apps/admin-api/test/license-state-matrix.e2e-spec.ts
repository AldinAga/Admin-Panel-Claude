import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import {
  createAccessResolver,
  EMPTY_MEMORY,
  evaluateLicense,
  findKey,
  generateSigningKeyPair,
  verifyPayloadSignature,
  type KeySet,
  type SignedKeySet,
} from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashCode, newActivationCode } from '../src/installations/activation-code';
import { InstallationApiService } from '../src/installation-api/installation-api.service';
import { KeysService } from '../src/keys/keys.service';
import { issueLicense } from '../src/licenses/license-issuer';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { DAY, publishedKeySet, seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, SignedOptions, ActivatedInstallation } from './installation-fixtures';

// The licence state matrix (docs/license-state-matrix.md): what each consumer of
// the licence gets for one subscription in each state. The time is moved by
// writing current_period_end directly (seedSubscription's periodEndInDays), as the
// neighbouring specs do; nothing waits. Every product here has the default
// 7-day grace and a hard_lock expiry mode.
//
// What is NOT repeated here, because a neighbouring spec already proves it:
// revoked installation on GET /v1/license and heartbeat (installation-api.e2e-spec),
// refused installation creation and activation for past_due / suspended / cancelled
// (activation.e2e-spec, hosted-children.e2e-spec), used / expired / unknown code
// (activation.e2e-spec), an unknown or other-product client on the hosted check
// (hosted-api.e2e-spec).

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const GRACE_DAYS = 7;
const MODULES = ['kds', 'pos'];
const LIMITS = { installations: 1, sms: 100 };

type Verdict = 'VALID' | 'GRACE' | 'EXPIRED';
// What the licence verifier says at the moment of the request, and what the
// access resolver then does with the module "pos" (hard_lock product). An EXPIRED
// row here is always a lapsed one (suspended, cancelled, past grace), so its
// licence lists no modules (F3, fixed): the resolver refuses with
// module_not_licensed before it gets to the expiry mode.
const ACCESS: Record<Verdict, [boolean, string]> = {
  VALID: [true, 'ok'],
  GRACE: [true, 'grace'],
  EXPIRED: [false, 'module_not_licensed'],
};

interface LifeState {
  name: string;
  status: string;
  endInDays: number;
  // POST /v1/licenses/check
  check: 'active' | 'expired' | 'suspended' | 'none';
  subscriptionStatus: string | null;
  // The licence document, rated by evaluateLicense.
  verdict: Verdict;
}

const STATES: LifeState[] = [
  { name: 'active', status: 'active', endInDays: 30, check: 'active', subscriptionStatus: 'active', verdict: 'VALID' },
  { name: 'trial', status: 'trial', endInDays: 30, check: 'active', subscriptionStatus: 'trial', verdict: 'VALID' },
  { name: 'active, period ended, inside grace', status: 'active', endInDays: -3, check: 'active', subscriptionStatus: 'active', verdict: 'GRACE' },
  { name: 'past_due, inside grace', status: 'past_due', endInDays: -3, check: 'active', subscriptionStatus: 'past_due', verdict: 'GRACE' },
  { name: 'past_due, past grace', status: 'past_due', endInDays: -10, check: 'expired', subscriptionStatus: null, verdict: 'EXPIRED' },
  { name: 'active, past grace (sweeper has not run yet)', status: 'active', endInDays: -10, check: 'expired', subscriptionStatus: null, verdict: 'EXPIRED' },
  { name: 'suspended, period running', status: 'suspended', endInDays: 30, check: 'suspended', subscriptionStatus: null, verdict: 'EXPIRED' },
  { name: 'suspended, past grace', status: 'suspended', endInDays: -10, check: 'suspended', subscriptionStatus: null, verdict: 'EXPIRED' },
  { name: 'cancelled', status: 'cancelled', endInDays: 30, check: 'none', subscriptionStatus: null, verdict: 'EXPIRED' },
];
const table = STATES.map((s) => [s.name, s] as const);

describe('licence state matrix (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-matrix-keys-e2e-'));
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

  const seed = (s: Pick<LifeState, 'status' | 'endInDays'>) =>
    seedSubscription(db, { now: new Date(), status: s.status, periodEndInDays: s.endInDays });

  async function hostedToken(productId: string) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'matrix', tokenHash: hashServiceToken(token) });
    return { Authorization: `Bearer ${token}` };
  }
  const check = (auth: Record<string, string>, body: object) => http().post('/v1/licenses/check').set(auth).send(body);
  const keySetOf = async () => (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
  const verifies = (env: { key_id: string; payload: Record<string, any>; signature: string }, set: SignedKeySet) => {
    const entry = findKey({ issued_at: set.payload.issued_at, keys: set.payload.keys }, env.key_id, new Date(env.payload.issued_at));
    return entry !== null && verifyPayloadSignature(env.payload, env.signature, entry.public_key);
  };
  function signedCall(i: ActivatedInstallation, o: SignedOptions) {
    const r = signedRequest(i, o);
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers as Record<string, string>);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  }
  const licensesOf = (id: string) => db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision);
  const rate = async (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
  const resolvePos = (ev: Awaited<ReturnType<typeof rate>>) =>
    createAccessResolver({ safeModeAllowed: new Set<string>() })(ev, { module: 'pos', action: 'checkout' });

  describe('(a) POST /v1/licenses/check, hosted service', () => {
    it.each(table)('hosted check: %s', async (_name, s) => {
      const sd = await seed(s);
      const inst = await activatedInstallation(db, keys, { seed: sd, withLicense: false });
      const [sub] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, sd.subscriptionId));
      const rights = s.check === 'active';
      const dated = s.check === 'active' || s.check === 'expired';
      const end = sub.currentPeriodEnd.toISOString();
      const grace = new Date(sub.currentPeriodEnd.getTime() + GRACE_DAYS * DAY).toISOString();

      const res = await check(await hostedToken(sd.productId), { clientId: sd.clientId, installationId: inst.installationId });

      expect(res.status).toBe(200);
      // Legacy unsigned fields.
      expect(res.body.status).toBe(s.check);
      expect(res.body.modules).toEqual(rights ? MODULES : []);
      expect(res.body.limits).toEqual(rights ? LIMITS : {});
      // The signed envelope says the same, and verifies against the published key set.
      expect(res.body.signed.payload).toMatchObject({
        type: 'license_check',
        product: sd.productKey,
        client_id: sd.clientId,
        installation_id: inst.installationId,
        result: s.check,
        subscription_status: s.subscriptionStatus,
        modules: rights ? MODULES : [],
        limits: rights ? LIMITS : {},
        current_period_end: dated ? end : null,
        grace_until: dated ? grace : null,
        error_code: null,
      });
      expect(verifies(res.body.signed, await keySetOf())).toBe(true);
    });

    it('a suspended subscription answers suspended for its live installation, and none for a revoked one', async () => {
      const sd = await seed({ status: 'suspended', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd, withLicense: false });
      const auth = await hostedToken(sd.productId);
      const body = { clientId: sd.clientId, installationId: inst.installationId };

      const live = await check(auth, body).expect(200);
      expect(live.body.signed.payload).toMatchObject({ result: 'suspended', installation_id: inst.installationId, modules: [], limits: {} });

      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, inst.installationId));
      const revoked = await check(auth, body).expect(200);
      expect(revoked.body.status).toBe('none');
      expect(revoked.body.signed.payload).toMatchObject({ result: 'none', modules: [], limits: {}, subscription_status: null, error_code: null });
      expect(verifies(revoked.body.signed, await keySetOf())).toBe(true);
    });
  });

  describe('(b) installation API: GET /v1/license and POST /v1/heartbeat', () => {
    it.each(table)('installation API: %s', async (_name, s) => {
      const sd = await seed(s);
      const inst = await activatedInstallation(db, keys, { seed: sd });

      const lic = await signedCall(inst, { path: '/v1/license' });
      // A licence is always handed back, whatever the state. A lapsed hard_lock
      // licence (EXPIRED) lists no modules or limits (F3); the others carry the rights.
      const lapsed = s.verdict === 'EXPIRED';
      expect(lic.status).toBe(200);
      expect(lic.body.payload).toMatchObject({
        revision: 1,
        installation_id: inst.installationId,
        subscription_status: s.status,
        modules: lapsed ? [] : MODULES,
        limits: lapsed ? {} : LIMITS,
        expiry_mode: 'hard_lock',
      });
      const ev = await rate(lic.body, inst.installationId);
      expect(ev.state).toBe(s.verdict);
      const access = resolvePos(ev);
      expect([access.allowed, access.reason]).toEqual(ACCESS[s.verdict]);
      // The fetch itself issued nothing.
      expect(await licensesOf(inst.installationId)).toHaveLength(1);

      const beat = await signedCall(inst, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
      expect(beat.status).toBe(200);
      expect(beat.body.latestRevision).toBe(1);
    });

    // The order that happens in production: the licence was issued while the
    // subscription was live, and the status changes afterwards. GET /v1/license
    // sees that the stored licence says "active" while the subscription says
    // otherwise and issues the next revision itself (F1, fixed), without waiting
    // for the outbox worker on subscription.changed.
    const setStatus = (subscriptionId: string, status: string) =>
      db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, subscriptionId));
    const heartbeatOf = (i: ActivatedInstallation) =>
      signedCall(i, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
    const revisionsOf = async (id: string) => (await licensesOf(id)).map((r) => r.revision);

    it.each(['suspended', 'cancelled'] as const)(
      'a subscription %s AFTER the licence was issued: the FIRST GET returns revision 2, EXPIRED, without the outbox worker; a repeat GET issues nothing more',
      async (status) => {
        const sd = await seed({ status: 'active', endInDays: 30 });
        const inst = await activatedInstallation(db, keys, { seed: sd });
        await setStatus(sd.subscriptionId, status);

        // The hosted check says the subscription is gone ...
        const hosted = await check(await hostedToken(sd.productId), { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
        expect(hosted.body.status).toBe(status === 'suspended' ? 'suspended' : 'none');

        // ... and so does the installation's own first fetch, signed, revision N+1.
        const fresh = await signedCall(inst, { path: '/v1/license' }).expect(200);
        expect(fresh.body.payload).toMatchObject({ revision: 2, subscription_status: status, modules: [], limits: {} });
        const freshVerdict = await rate(fresh.body, inst.installationId);
        expect(freshVerdict.state).toBe('EXPIRED');
        expect(resolvePos(freshVerdict)).toMatchObject({ allowed: false, reason: 'module_not_licensed' });
        expect(verifies(fresh.body, await keySetOf())).toBe(true);
        expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);

        // Loop safety: the new licence copies the status, so nothing is due again.
        for (let n = 0; n < 3; n++) expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload.revision).toBe(2);
        expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
      },
    );

    it('two or three parallel GETs after a suspension create exactly one new revision (repeated)', async () => {
      for (let round = 0; round < 3; round++) {
        await resetDb(db);
        await keys.rotate(SYSTEM_ACTOR);
        const sd = await seed({ status: 'active', endInDays: 30 });
        const inst = await activatedInstallation(db, keys, { seed: sd });
        await setStatus(sd.subscriptionId, 'suspended');
        const results = await Promise.all([1, 2, 3].map(() => signedCall(inst, { path: '/v1/license' })));
        expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(results.map((r) => r.body.payload.revision)).toEqual([2, 2, 2]);
        expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
      }
    });

    it('a heartbeat after a status change reports the higher latestRevision, and the licence is there to fetch; repeats issue nothing', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');

      const beat = await heartbeatOf(inst).expect(200);
      expect(beat.body.latestRevision).toBe(2);
      expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
      expect((await heartbeatOf(inst).expect(200)).body.latestRevision).toBe(2);

      const lic = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(lic.body.payload).toMatchObject({ revision: 2, subscription_status: 'suspended', modules: [] });
      expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
    });

    it('a heartbeat never runs the lease check: a due lease of a live subscription is left to GET', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd, remainingDays: 10 });
      expect((await heartbeatOf(inst).expect(200)).body.latestRevision).toBe(1);
      expect(await revisionsOf(inst.installationId)).toEqual([1]);
    });

    it('a subscription suspended and then paid again gets a licence on each next GET: revision 2 EXPIRED, revision 3 VALID', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');
      expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload).toMatchObject({ revision: 2, subscription_status: 'suspended' });

      await setStatus(sd.subscriptionId, 'active');
      const back = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(back.body.payload).toMatchObject({ revision: 3, subscription_status: 'active', modules: MODULES });
      expect((await rate(back.body, inst.installationId)).state).toBe('VALID');
      expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload.revision).toBe(3);
      expect(await revisionsOf(inst.installationId)).toEqual([1, 2, 3]);
    });

    it('if the re-issue fails, GET and heartbeat still answer 200: the old licence plus X-License-Refresh-Error', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');
      await db.update(schema.signingKey).set({ status: 'retired' });

      const res = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(res.body.payload).toMatchObject({ revision: 1, subscription_status: 'active' });
      expect(res.headers['x-license-refresh-error']).toBe('no_signing_key');
      expect((await heartbeatOf(inst).expect(200)).body.latestRevision).toBe(1);
      expect(await revisionsOf(inst.installationId)).toEqual([1]);
    });

    // Licences signed before F3 (PR #61) and issued after the status change still
    // list their modules although they say suspended/cancelled. Built with a
    // safe_mode product (the issuer keeps modules there), then the product is
    // switched to hard_lock, which is the state of a pre-F3 licence on a hard_lock product.
    it.each(['suspended', 'cancelled'] as const)('backfill: a stored %s licence that still lists modules of a hard_lock product is re-issued with none', async (status) => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      await db.update(schema.product).set({ defaultExpiryMode: 'safe_mode' }).where(eq(schema.product.id, sd.productId));
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, status);
      await db.transaction((tx) => issueLicense(tx, inst.installationId, keys));
      const [pre] = await licensesOf(inst.installationId).then((r) => r.slice(-1));
      expect(pre.envelope).toMatchObject({ payload: { revision: 2, subscription_status: status, modules: MODULES } });

      // safe_mode product: the licence keeps its modules by design, so it is not stale.
      expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload.revision).toBe(2);

      await db.update(schema.product).set({ defaultExpiryMode: 'hard_lock' }).where(eq(schema.product.id, sd.productId));
      const fixed = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(fixed.body.payload).toMatchObject({ revision: 3, subscription_status: status, modules: [], limits: {} });
      expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload.revision).toBe(3);
      expect(await revisionsOf(inst.installationId)).toEqual([1, 2, 3]);
    });

    // Guard test only: the auth guard refuses a revoked installation before the service runs.
    // The ordering inside the heartbeat is proven by the next test.
    it('guard: a revoked installation gets 403 on GET and heartbeat after a status change, and no licence is issued for it', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, inst.installationId));

      expect((await signedCall(inst, { path: '/v1/license' })).status).toBe(403);
      expect((await heartbeatOf(inst)).status).toBe(403);
      expect(await revisionsOf(inst.installationId)).toEqual([1]);
    });

    // Past the guard (revoked between authentication and the write): the beat's UPDATE refuses, and the
    // re-issue never starts. Moving ensureCurrent before the UPDATE makes the spy below fail.
    it('heartbeat of an installation revoked after authentication: 403, nothing recorded, no re-issue attempted', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, inst.installationId));
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, inst.installationId));
      const service = app.get(InstallationApiService);
      const ensure = jest.spyOn(service as any, 'ensureCurrent');

      await expect(service.heartbeat(row, { version: '1.0.0' })).rejects.toMatchObject({ code: 'installation_revoked' });

      expect(ensure).not.toHaveBeenCalled();
      expect(await revisionsOf(inst.installationId)).toEqual([1]);
      expect(await db.select().from(schema.heartbeat).where(eq(schema.heartbeat.installationId, inst.installationId))).toHaveLength(0);
      const [after] = await db.select().from(schema.installation).where(eq(schema.installation.id, inst.installationId));
      expect(after.lastHeartbeatAt).toEqual(row.lastHeartbeatAt);
      expect(after.version).toEqual(row.version);
    });

    it('an unexpected error while re-issuing: heartbeat still answers 200 (logged by name only), GET stays a 500', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');
      const logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest.spyOn(keys, 'currentSigner').mockRejectedValue(new Error('decrypt failed: SECRET-VALUE'));

      const beat = await heartbeatOf(inst).expect(200);
      expect(beat.body.latestRevision).toBe(1);
      expect(beat.headers['x-license-refresh-error']).toBeUndefined();
      expect(await db.select().from(schema.heartbeat).where(eq(schema.heartbeat.installationId, inst.installationId))).toHaveLength(1);
      expect(logged).toHaveBeenCalledTimes(1);
      expect(String(logged.mock.calls[0][0])).toContain('Error');
      expect(String(logged.mock.calls[0][0])).not.toContain('SECRET-VALUE');

      expect((await signedCall(inst, { path: '/v1/license' })).status).toBe(500);
      expect(await revisionsOf(inst.installationId)).toEqual([1]);
    });

    it('GET, heartbeat and GET in parallel after a status change create exactly one new revision (repeated)', async () => {
      for (let round = 0; round < 3; round++) {
        await resetDb(db);
        await keys.rotate(SYSTEM_ACTOR);
        const sd = await seed({ status: 'active', endInDays: 30 });
        const inst = await activatedInstallation(db, keys, { seed: sd });
        await setStatus(sd.subscriptionId, 'suspended');
        const before = (await licensesOf(inst.installationId)).length;
        const [g1, hb, g2] = await Promise.all([
          signedCall(inst, { path: '/v1/license' }),
          heartbeatOf(inst),
          signedCall(inst, { path: '/v1/license' }),
        ]);
        expect([g1.status, hb.status, g2.status]).toEqual([200, 200, 200]);
        expect((await licensesOf(inst.installationId)).length).toBe(before + 1);
        expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
      }
    });

    // A product that keeps working in safe_mode keeps its modules on a lapsed licence: the status change
    // is re-issued once, and since the licence copies the status, nothing is due again.
    it('safe_mode product, status changed on a live licence: one re-issue that keeps its modules, repeats issue nothing', async () => {
      const sd = await seed({ status: 'active', endInDays: 30 });
      await db.update(schema.product).set({ defaultExpiryMode: 'safe_mode' }).where(eq(schema.product.id, sd.productId));
      const inst = await activatedInstallation(db, keys, { seed: sd });
      await setStatus(sd.subscriptionId, 'suspended');

      const first = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(first.body.payload).toMatchObject({ revision: 2, subscription_status: 'suspended', modules: MODULES });
      for (let n = 0; n < 3; n++) expect((await signedCall(inst, { path: '/v1/license' }).expect(200)).body.payload.revision).toBe(2);
      expect((await heartbeatOf(inst).expect(200)).body.latestRevision).toBe(2);
      expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
    });

    it('a lapsed subscription that is paid again gets a fresh licence on the next fetch, and is VALID', async () => {
      const sd = await seed({ status: 'past_due', endInDays: -10 });
      const inst = await activatedInstallation(db, keys, { seed: sd });
      const before = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect((await rate(before.body, inst.installationId)).state).toBe('EXPIRED');

      await db
        .update(schema.subscription)
        .set({ status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * DAY) })
        .where(eq(schema.subscription.id, sd.subscriptionId));

      const after = await signedCall(inst, { path: '/v1/license' }).expect(200);
      expect(after.body.payload).toMatchObject({ revision: 2, subscription_status: 'active' });
      expect((await rate(after.body, inst.installationId)).state).toBe('VALID');
    });
  });

  describe('(c) installation request and activation', () => {
    // F2, closed: creation and activation refuse a subscription whose period has
    // ended even while its status is still "active" (the worker's expiry sweep has
    // not moved it to past_due yet). No grace for NEW installations, inside grace
    // or past it. The licence of an installation that already exists is unchanged
    // (rows (a) and (b) above).
    it.each([
      ['inside grace', -3],
      ['past grace', -10],
    ] as const)(
      'a status=active subscription whose period ended (%s) gets no installation and no activation: 409 subscription_not_live, the code is not spent',
      async (_label, endInDays) => {
        const sd = await seed({ status: 'active', endInDays });
        const created = await http()
          .post(`/v1/products/${sd.productKey}/installations`)
          .set(await hostedToken(sd.productId))
          .send({ clientId: sd.clientId, name: 'Gateway' });
        expect([created.status, created.body.code]).toEqual([409, 'subscription_not_live']);
        expect(await db.select().from(schema.installation)).toHaveLength(0);

        // A pending installation with a live code, as issued before the period ran out.
        const [inst] = await db.insert(schema.installation).values({ subscriptionId: sd.subscriptionId, kind: 'on_prem', name: 'Lokal', status: 'pending' }).returning();
        const code = newActivationCode();
        await db.insert(schema.activationCode).values({ installationId: inst.id, codeHash: hashCode(code), expiresAt: new Date(Date.now() + DAY) });

        const res = await http().post('/v1/installations/activate').send({ code, publicKey: generateSigningKeyPair().publicKey });
        expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
        const [codeRow] = await db.select().from(schema.activationCode).where(eq(schema.activationCode.installationId, inst.id));
        expect(codeRow.usedAt).toBeNull();
        const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, inst.id));
        expect(row).toMatchObject({ status: 'pending', publicKey: null });
        expect(await licensesOf(inst.id)).toHaveLength(0);

        // Renewed: the SAME code now activates, and the licence is VALID.
        await db
          .update(schema.subscription)
          .set({ currentPeriodEnd: new Date(Date.now() + 30 * DAY) })
          .where(eq(schema.subscription.id, sd.subscriptionId));
        const ok = await http().post('/v1/installations/activate').send({ code, publicKey: generateSigningKeyPair().publicKey });
        expect(ok.status).toBe(200);
        const set = ok.body.keySet as SignedKeySet;
        const trusted: KeySet = { issued_at: set.payload.issued_at, keys: set.payload.keys };
        const ev = evaluateLicense({ envelope: ok.body.license, installationId: ok.body.installationId, keySet: trusted, memory: EMPTY_MEMORY, now: new Date() });
        expect(ev.state).toBe('VALID');
        expect(ok.body.license.payload).toMatchObject({ subscription_status: 'active', modules: MODULES });
      },
    );

    it('a running period still gets an installation and activates (boundary: only an ended period is refused)', async () => {
      const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 1 / 24 });
      const created = await http()
        .post(`/v1/products/${sd.productKey}/installations`)
        .set(await hostedToken(sd.productId))
        .send({ clientId: sd.clientId, name: 'Gateway' });
      expect(created.status).toBe(201);
      const res = await http().post('/v1/installations/activate').send({ code: created.body.activationCode, publicKey: generateSigningKeyPair().publicKey });
      expect(res.status).toBe(200);
    });

    it('order of checks: the code is judged before the subscription, so an expired code on a lapsed active subscription is activation_code_used, not subscription_not_live', async () => {
      const sd = await seed({ status: 'active', endInDays: -3 });
      const [inst] = await db.insert(schema.installation).values({ subscriptionId: sd.subscriptionId, kind: 'on_prem', name: 'Lokal', status: 'pending' }).returning();
      const code = newActivationCode();
      await db.insert(schema.activationCode).values({ installationId: inst.id, codeHash: hashCode(code), expiresAt: new Date(Date.now() - 1000) });

      const res = await http().post('/v1/installations/activate').send({ code, publicKey: generateSigningKeyPair().publicKey });

      expect([res.status, res.body.code]).toEqual([409, 'activation_code_used']);
    });

    it('order of checks: the code is judged before the subscription, so an expired code on a suspended subscription is activation_code_used, not subscription_not_live', async () => {
      const sd = await seed({ status: 'suspended', endInDays: 30 });
      const [inst] = await db.insert(schema.installation).values({ subscriptionId: sd.subscriptionId, kind: 'on_prem', name: 'Lokal', status: 'pending' }).returning();
      const code = newActivationCode();
      await db.insert(schema.activationCode).values({ installationId: inst.id, codeHash: hashCode(code), expiresAt: new Date(Date.now() - 1000) });

      const res = await http().post('/v1/installations/activate').send({ code, publicKey: generateSigningKeyPair().publicKey });

      expect([res.status, res.body.code]).toEqual([409, 'activation_code_used']);
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, inst.id));
      expect(row).toMatchObject({ status: 'pending', publicKey: null });
    });
  });
});
