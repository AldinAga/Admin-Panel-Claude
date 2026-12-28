import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { createAccessResolver, EMPTY_MEMORY, evaluateLicense, findKey, verifyPayloadSignature, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { issueLicense } from '../src/licenses/license-issuer';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { DAY, publishedKeySet, seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, SignedOptions, ActivatedInstallation } from './installation-fixtures';

// Expiry AFTER the grace period, end to end (go-live checklist, B3): a subscription whose
// current_period_end + the product's grace_days is in the past stops getting working answers,
// inside the grace window everything still works. Time is moved with jest's fake Date only (no
// timers are faked, nothing sleeps): the licence is issued while the period runs, then the clock
// jumps to the instant under test, so the app, the verifier and the signed requests all read the
// same pinned instant. The hosted check, GET /v1/license and POST /v1/heartbeat are asked at
// each instant.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MODULES = ['kds', 'pos'];
const LIMITS = { installations: 1, sms: 100 };
const PERIOD_DAYS = 20;

type Verdict = 'VALID' | 'GRACE' | 'EXPIRED';

describe('expiry after the grace period (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'grace-expiry-keys-e2e-'));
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
    // Only Date is faked: timers, nextTick and friends stay real, so the pool and supertest behave.
    jest.useFakeTimers({
      now: Date.now(),
      doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
    });
    await resetDb(db);
    await keys.rotate(SYSTEM_ACTOR);
    // The issuer warns on every licence it issues for an already lapsed period.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function hostedToken(productId: string) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'grace', tokenHash: hashServiceToken(token) });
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
  const getLicense = (i: ActivatedInstallation) => signedCall(i, { path: '/v1/license' });
  const heartbeat = (i: ActivatedInstallation) => signedCall(i, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
  const revisionsOf = async (id: string) =>
    (await db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision)).map((r) => r.revision);
  const rate = async (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
  const resolvePos = (ev: Awaited<ReturnType<typeof rate>>) =>
    createAccessResolver({ safeModeAllowed: new Set<string>() })(ev, { module: 'pos', action: 'checkout' });

  // An active subscription with a running period and an installation holding its first
  // licence, issued now; the clock is moved afterwards. periodEnd is exact to the millisecond.
  async function liveSubscription(graceDays: number) {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: PERIOD_DAYS, graceDays });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const [sub] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, sd.subscriptionId));
    const periodEnd = sub.currentPeriodEnd.getTime();
    return { sd, inst, periodEnd, graceUntil: periodEnd + graceDays * DAY, auth: await hostedToken(sd.productId) };
  }
  const hostedCheck = (live: Awaited<ReturnType<typeof liveSubscription>>) =>
    check(live.auth, { clientId: live.sd.clientId, installationId: live.inst.installationId });

  // What the hosted check and the installation's own licence say at the pinned instant.
  async function expectAt(live: Awaited<ReturnType<typeof liveSubscription>>, at: number, hosted: 'active' | 'expired', verdict: Verdict) {
    jest.setSystemTime(at);
    const res = await hostedCheck(live);
    expect(res.status).toBe(200);
    const rights = hosted === 'active';
    expect(res.body.status).toBe(hosted);
    expect(res.body.modules).toEqual(rights ? MODULES : []);
    expect(res.body.limits).toEqual(rights ? LIMITS : {});
    expect(res.body.signed.payload).toMatchObject({
      result: hosted,
      subscription_status: rights ? 'active' : null,
      modules: rights ? MODULES : [],
      limits: rights ? LIMITS : {},
      current_period_end: new Date(live.periodEnd).toISOString(),
      grace_until: new Date(live.graceUntil).toISOString(),
    });
    expect(verifies(res.body.signed, await keySetOf())).toBe(true);

    const lic = await getLicense(live.inst).expect(200);
    const ev = await rate(lic.body, live.inst.installationId);
    expect(ev.state).toBe(verdict);
    const access = resolvePos(ev);
    expect(access.allowed).toBe(verdict !== 'EXPIRED');
    return lic;
  }

  describe('seven days of grace', () => {
    // Offsets from current_period_end. The licence was issued while the period ran; nobody
    // renews, the sweeper has not run, so the subscription still says "active".
    // `revision` is what the installation holds after one GET. While the licence still grants
    // access, a licence older than an hour is re-signed (same term, revision 2). Past grace it
    // locks by the clock alone: nothing is issued, the stored revision 1 is simply expired.
    const POSITIONS: Array<[string, number, 'active' | 'expired', Verdict, number]> = [
      ['a day before the period end', -DAY, 'active', 'VALID', 2],
      ['exactly at the period end', 0, 'active', 'VALID', 2],
      ['1 ms after the period end', 1, 'active', 'GRACE', 2],
      ['inside grace, 3 days after the period end', 3 * DAY, 'active', 'GRACE', 2],
      ['exactly at grace_until', 7 * DAY, 'active', 'GRACE', 2],
      ['1 ms after grace_until', 7 * DAY + 1, 'expired', 'EXPIRED', 1],
      ['a month after grace_until', 37 * DAY, 'expired', 'EXPIRED', 1],
    ];

    it.each(POSITIONS)('%s', async (_name, offset, hosted, verdict, revision) => {
      const live = await liveSubscription(7);
      const lic = await expectAt(live, live.periodEnd + offset, hosted, verdict);

      // Whichever revision is served carries the same dates the hosted check reports, to the millisecond.
      expect(Date.parse(lic.body.payload.valid_until)).toBe(live.periodEnd);
      expect(Date.parse(lic.body.payload.grace_until)).toBe(live.graceUntil);
      expect(lic.body.payload.revision).toBe(revision);
      expect((await heartbeat(live.inst).expect(200)).body.latestRevision).toBe(revision);
      expect(await revisionsOf(live.inst.installationId)).toEqual(revision === 1 ? [1] : [1, 2]);
    });

    // The sweeper moved the lapsed subscription to past_due: the next fetch is the re-issue that
    // takes the rights away (a hard_lock product lists no modules past its grace).
    it('past_due after grace: the next GET issues revision 2 with no modules, EXPIRED, and a repeat issues nothing', async () => {
      const live = await liveSubscription(7);
      jest.setSystemTime(live.graceUntil + 1);
      await db.update(schema.subscription).set({ status: 'past_due' }).where(eq(schema.subscription.id, live.sd.subscriptionId));

      const hosted = await hostedCheck(live).expect(200);
      expect(hosted.body).toMatchObject({ status: 'expired', modules: [], limits: {} });

      const fresh = await getLicense(live.inst).expect(200);
      expect(fresh.body.payload).toMatchObject({ revision: 2, subscription_status: 'past_due', modules: [], limits: {} });
      const ev = await rate(fresh.body, live.inst.installationId);
      expect(ev.state).toBe('EXPIRED');
      expect(resolvePos(ev)).toMatchObject({ allowed: false, reason: 'module_not_licensed' });
      expect((await getLicense(live.inst).expect(200)).body.payload.revision).toBe(2);
      expect((await heartbeat(live.inst).expect(200)).body.latestRevision).toBe(2);
      expect(await revisionsOf(live.inst.installationId)).toEqual([1, 2]);
    });

    // If-None-Match when the clock alone lapses the licence (refreshDue, installation-api.service.ts: `locks`
    // is true past grace, so neither the lease nor the hourly re-sign is due and the status has not changed).
    // The old tag therefore stays a 304 past grace; the client holds revision 1 and its verifier says EXPIRED.
    // At grace_until itself the licence still grants access, the hourly re-sign is due, and the same tag is a 200.
    // Mutant: the `!locks` guard on the hourly re-sign dropped (the 1 ms row would answer 200 with revision 2),
    // or `locks` using `<=` (the grace_until row would stay 304).
    it('past grace by the clock only: the old tag is still 304 and nothing is issued; at grace_until the same tag is a 200', async () => {
      const live = await liveSubscription(7);
      const late = await liveSubscription(7);
      const withTag = (tag: string) => getLicense(live.inst).set('If-None-Match', tag);

      jest.setSystemTime(live.graceUntil);
      const inside = await withTag('"1"');
      expect(inside.status).toBe(200);
      expect(inside.headers.etag).toBe('"2"');
      expect(inside.body.payload).toMatchObject({ revision: 2, modules: MODULES });

      // The second installation never fetched inside grace.
      for (const at of [late.graceUntil + 1, late.graceUntil + 37 * DAY]) {
        jest.setSystemTime(at);
        const res = await getLicense(late.inst).set('If-None-Match', '"1"');
        expect([at - late.graceUntil, res.status]).toEqual([at - late.graceUntil, 304]);
        expect(res.text).toBe('');
        expect(res.headers.etag).toBe('"1"');
        // No tag: the stored licence comes back as it is, rated EXPIRED by the clock.
        const plain = await getLicense(late.inst).expect(200);
        expect(plain.body.payload.revision).toBe(1);
        expect((await rate(plain.body, late.inst.installationId)).state).toBe('EXPIRED');
      }
      expect(await revisionsOf(late.inst.installationId)).toEqual([1]);
    });

    // The status path still wins over the tag: once the sweep writes past_due, tag "1" gets the new, empty licence.
    // Mutant: the 304 comparison before the refresh (old tag 304 for a licence that now says past_due), or the
    // refresh not bumping the ETag.
    it('past grace, then the sweep marks it past_due: the old tag gets revision 2 with no modules; the new tag is 304', async () => {
      const live = await liveSubscription(7);
      jest.setSystemTime(live.graceUntil + 1);
      expect((await getLicense(live.inst).set('If-None-Match', '"1"')).status).toBe(304);

      await db.update(schema.subscription).set({ status: 'past_due' }).where(eq(schema.subscription.id, live.sd.subscriptionId));
      const changed = await getLicense(live.inst).set('If-None-Match', '"1"');
      expect(changed.status).toBe(200);
      expect(changed.headers.etag).toBe('"2"');
      expect(changed.body.payload).toMatchObject({ revision: 2, subscription_status: 'past_due', modules: [], limits: {} });
      expect((await getLicense(live.inst).set('If-None-Match', '"2"')).status).toBe(304);
      expect((await getLicense(live.inst).set('If-None-Match', '"1"')).status).toBe(200);
      expect(await revisionsOf(live.inst.installationId)).toEqual([1, 2]);
    });

    // A licence issued exactly at grace_until still lists its rights; one millisecond later it lists none.
    it('a licence issued by the outbox path: at grace_until it keeps the rights, 1 ms later it has none', async () => {
      const live = await liveSubscription(7);
      const issueAt = async (at: number) => {
        jest.setSystemTime(at);
        const issued = await db.transaction((tx) => issueLicense(tx, live.inst.installationId, keys));
        return issued.envelope.payload;
      };
      expect(await issueAt(live.graceUntil)).toMatchObject({ revision: 2, modules: MODULES, limits: LIMITS });
      expect(await issueAt(live.graceUntil + 1)).toMatchObject({ revision: 3, modules: [], limits: {} });
      // Fetching it changes nothing further.
      expect((await getLicense(live.inst).expect(200)).body.payload).toMatchObject({ revision: 3, modules: [] });
      expect(await revisionsOf(live.inst.installationId)).toEqual([1, 2, 3]);
    });

    it.each(['active', 'past_due'] as const)('renewal after expiry (%s before payment) restores access on every path', async (before) => {
      const live = await liveSubscription(7);
      const expiredAt = live.graceUntil + 2 * DAY;
      await expectAt(live, expiredAt, 'expired', 'EXPIRED');
      if (before === 'past_due') {
        await db.update(schema.subscription).set({ status: 'past_due' }).where(eq(schema.subscription.id, live.sd.subscriptionId));
        expect((await getLicense(live.inst).expect(200)).body.payload).toMatchObject({ revision: 2, modules: [] });
      }
      const lapsedRevisions = await revisionsOf(live.inst.installationId);

      // Payment: a new period and status active.
      const newEnd = expiredAt + 30 * DAY;
      await db.update(schema.subscription).set({ status: 'active', currentPeriodEnd: new Date(newEnd) }).where(eq(schema.subscription.id, live.sd.subscriptionId));

      const hosted = await hostedCheck(live).expect(200);
      expect(hosted.body).toMatchObject({ status: 'active', subscriptionStatus: 'active', modules: MODULES, limits: LIMITS });
      expect(hosted.body.signed.payload).toMatchObject({ result: 'active', current_period_end: new Date(newEnd).toISOString() });

      const lic = await getLicense(live.inst).expect(200);
      expect(lic.body.payload).toMatchObject({ revision: lapsedRevisions.length + 1, subscription_status: 'active', modules: MODULES, limits: LIMITS });
      expect(Date.parse(lic.body.payload.valid_until)).toBe(newEnd);
      const ev = await rate(lic.body, live.inst.installationId);
      expect(ev.state).toBe('VALID');
      expect(resolvePos(ev)).toMatchObject({ allowed: true, reason: 'ok' });
      expect((await getLicense(live.inst).expect(200)).body.payload.revision).toBe(lapsedRevisions.length + 1);
      expect(await revisionsOf(live.inst.installationId)).toEqual([...lapsedRevisions, lapsedRevisions.length + 1]);
    });
  });

  describe('grace_days = 0', () => {
    const POSITIONS: Array<[string, number, 'active' | 'expired', Verdict, number]> = [
      ['a day before the period end', -DAY, 'active', 'VALID', 2],
      ['exactly at the period end', 0, 'active', 'VALID', 2],
      ['1 ms after the period end: no grace at all', 1, 'expired', 'EXPIRED', 1],
    ];

    it.each(POSITIONS)('%s', async (_name, offset, hosted, verdict, revision) => {
      const live = await liveSubscription(0);
      const lic = await expectAt(live, live.periodEnd + offset, hosted, verdict);

      // The grace window is empty: the licence ends where the paid period ends.
      expect(lic.body.payload.grace_until).toBe(lic.body.payload.valid_until);
      expect(Date.parse(lic.body.payload.grace_until)).toBe(live.periodEnd);
      expect(lic.body.payload.revision).toBe(revision);
      expect(await revisionsOf(live.inst.installationId)).toEqual(revision === 1 ? [1] : [1, 2]);
    });

    it('renewal restores access', async () => {
      const live = await liveSubscription(0);
      const at = live.periodEnd + 1;
      await expectAt(live, at, 'expired', 'EXPIRED');
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(at + 30 * DAY) }).where(eq(schema.subscription.id, live.sd.subscriptionId));

      expect((await hostedCheck(live).expect(200)).body).toMatchObject({ status: 'active', modules: MODULES });
      const lic = await getLicense(live.inst).expect(200);
      expect(lic.body.payload).toMatchObject({ revision: 2, modules: MODULES });
      expect((await rate(lic.body, live.inst.installationId)).state).toBe('VALID');
    });
  });
});
