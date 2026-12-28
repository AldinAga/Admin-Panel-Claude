import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { createAccessResolver, EMPTY_MEMORY, evaluateLicense } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { DAY, publishedKeySet, seedSubscription, type Seed } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// Two cells docs/license-state-matrix.md listed under "Not covered":
//  (1) a safe_mode product in every subscription state (modules and limits, who re-signs and when);
//  (2) a lease shorter than the paid period, asked after the grace has run out.
// What the code does (read first, then pinned here):
//  - issueLicense (license-issuer.ts): `lapsed` = suspended, cancelled, or issue time after grace_until, where
//    grace_until follows min(period end, lease). Lapsed and not safe_mode: no modules or limits. safe_mode: the
//    rights are always computed, so the licence keeps them in every state.
//  - refreshDue (installation-api.service.ts): `locks` is false for safe_mode unless suspended/cancelled. Order:
//    status differs from the stored licence -> re-issue; suspended/cancelled with a matching licence -> nothing for
//    safe_mode (a hard_lock one that still lists modules is re-issued); heartbeat (statusOnly) stops here; a
//    trial/active/past_due row then gets the LEASE branch (stored valid_until before the period end and less than
//    half of the lease left, `locks` does not matter) and then the hourly re-sign (keepTerm, only when not `locks`).
//  - hosted check: grace comes from the period end and the product's grace only; the expiry mode is not read.
// Time moves with jest's fake Date only. Every licence comes out of the real GET /v1/license.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MODULES = ['kds', 'pos'];
const LIMITS = { installations: 1, sms: 100 };
const MINUTE = 60_000;
const HOUR = 3_600_000;
const PERIOD_DAYS = 20;
const resolver = createAccessResolver({ safeModeAllowed: new Set(['checkout']) });

interface Live {
  sd: Seed;
  inst: ActivatedInstallation;
  periodEnd: number;
  graceUntil: number;
  auth: Record<string, string>;
}

describe('licence state matrix: safe_mode per state, lease shorter than the period (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-safe-lease-keys-e2e-'));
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
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  async function hostedToken(productId: string) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'safe-lease', tokenHash: hashServiceToken(token) });
    return { Authorization: `Bearer ${token}` };
  }
  const liveOf = async ({ expiryMode, leaseDays, graceDays = 7 }: { expiryMode: 'hard_lock' | 'safe_mode'; leaseDays?: number; graceDays?: number }): Promise<Live> => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: PERIOD_DAYS, graceDays, leaseDays, expiryMode });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const [sub] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, sd.subscriptionId));
    const periodEnd = sub.currentPeriodEnd.getTime();
    return { sd, inst, periodEnd, graceUntil: periodEnd + graceDays * DAY, auth: await hostedToken(sd.productId) };
  };
  const hostedCheck = (l: Live) => http().post('/v1/licenses/check').set(l.auth).send({ clientId: l.sd.clientId, installationId: l.inst.installationId });
  const setStatus = (l: Live, status: string) => db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, l.sd.subscriptionId));
  const signedCall = (i: ActivatedInstallation, o: { method?: 'GET' | 'POST'; path: string; body?: string }) => {
    const r = signedRequest(i, o);
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers as Record<string, string>);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  };
  const getLicense = (l: Live) => signedCall(l.inst, { path: '/v1/license' });
  const heartbeat = (l: Live) => signedCall(l.inst, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
  const revisionsOf = async (l: Live) =>
    (await db.select().from(schema.license).where(eq(schema.license.installationId, l.inst.installationId)).orderBy(schema.license.revision)).map((r) => r.revision);
  const rate = async (envelope: unknown, l: Live) =>
    evaluateLicense({ envelope, installationId: l.inst.installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
  const at = (l: Live, offset: number) => jest.setSystemTime(l.periodEnd + offset);

  describe('(1) safe_mode product, per subscription state (grace 7 d, lease 30 d, period 20 d, so the licence is period-bound)', () => {
    type Verdict = 'VALID' | 'GRACE' | 'EXPIRED';
    // offset: the instant of the first GET, relative to the period end. resigns: whether the clock alone re-signs
    // the licence an hour later (trial/active/past_due and not `locks`; never suspended or cancelled).
    const ROWS: Array<{ name: string; status: string; offset: number; hosted: 'active' | 'expired' | 'suspended' | 'none'; verdict: Verdict; checkout: string; reports: string; resigns: boolean }> = [
      { name: 'active, period running', status: 'active', offset: -DAY, hosted: 'active', verdict: 'VALID', checkout: 'ok', reports: 'ok', resigns: true },
      { name: 'past_due inside grace', status: 'past_due', offset: 3 * DAY, hosted: 'active', verdict: 'GRACE', checkout: 'grace', reports: 'grace', resigns: true },
      { name: 'active past grace (sweep has not run)', status: 'active', offset: 10 * DAY, hosted: 'expired', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: true },
      { name: 'past_due past grace', status: 'past_due', offset: 10 * DAY, hosted: 'expired', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: true },
      { name: 'suspended, period running', status: 'suspended', offset: -DAY, hosted: 'suspended', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: false },
      { name: 'suspended past grace', status: 'suspended', offset: 10 * DAY, hosted: 'suspended', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: false },
      { name: 'cancelled, period running', status: 'cancelled', offset: -DAY, hosted: 'none', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: false },
      { name: 'cancelled past grace', status: 'cancelled', offset: 10 * DAY, hosted: 'none', verdict: 'EXPIRED', checkout: 'safe_mode_allowed', reports: 'safe_mode_blocked', resigns: false },
    ];

    // Mutants that turn it red: the issuer's `prod.defaultExpiryMode !== 'safe_mode'` test dropped (every lapsed
    // row would list no modules, rows 3 to 8); `locks` ignoring the safe_mode exception (rows 3 and 4 would stop
    // re-signing); suspended and cancelled getting the hourly re-sign (rows 5 to 8 would reach revision 3);
    // the hosted check starting to read the expiry mode (`hosted` column of rows 3 and 4).
    it.each(ROWS)('$name: first GET issues revision 2 with the rights kept, resolver and hosted check as listed, then the clock re-signs only where `resigns`', async (row) => {
      const l = await liveOf({ expiryMode: 'safe_mode' });
      at(l, row.offset);
      await setStatus(l, row.status);

      // The hosted answer ignores the expiry mode: no modules past grace or when suspended, whatever the product does on prem.
      const hosted = await hostedCheck(l).expect(200);
      expect(hosted.body.status).toBe(row.hosted);
      expect(hosted.body.modules).toEqual(row.hosted === 'active' ? MODULES : []);
      expect(hosted.body.limits).toEqual(row.hosted === 'active' ? LIMITS : {});

      const first = await getLicense(l).expect(200);
      expect(first.body.payload).toMatchObject({ revision: 2, subscription_status: row.status, expiry_mode: 'safe_mode', modules: MODULES, limits: LIMITS });
      const ev = await rate(first.body, l);
      expect(ev.state).toBe(row.verdict);
      expect(resolver(ev, { module: 'pos', action: 'checkout' })).toMatchObject({ allowed: true, reason: row.checkout });
      expect(resolver(ev, { module: 'pos', action: 'reports' }).reason).toBe(row.reports);
      expect(resolver(ev, { module: 'pos', action: 'reports' }).allowed).toBe(row.verdict !== 'EXPIRED');
      expect(resolver(ev, { module: 'sms', action: 'checkout' })).toMatchObject({ allowed: false, reason: 'module_not_licensed' });

      // Half an hour later nothing is due for any row; the heartbeat only reports the revision.
      jest.setSystemTime(Date.now() + 30 * MINUTE);
      expect((await getLicense(l).expect(200)).body.payload.revision).toBe(2);
      expect((await heartbeat(l).expect(200)).body.latestRevision).toBe(2);

      // More than an hour after the issue: the hourly re-sign (same term, new issued_at) on GET, never on the heartbeat.
      jest.setSystemTime(Date.parse(first.body.payload.issued_at) + HOUR + MINUTE);
      expect((await heartbeat(l).expect(200)).body.latestRevision).toBe(2);
      const later = await getLicense(l).expect(200);
      expect(later.body.payload.revision).toBe(row.resigns ? 3 : 2);
      expect(later.body.payload).toMatchObject({ modules: MODULES, limits: LIMITS, subscription_status: row.status });
      if (row.resigns) {
        expect(later.body.payload.valid_until).toBe(first.body.payload.valid_until);
        expect(later.body.payload.grace_until).toBe(first.body.payload.grace_until);
      }
      expect(await revisionsOf(l)).toEqual(row.resigns ? [1, 2, 3] : [1, 2]);
      expect((await heartbeat(l).expect(200)).body.latestRevision).toBe(row.resigns ? 3 : 2);
    });

    // A suspended safe_mode licence is final until the status changes: weeks later the clock still issues nothing,
    // and payment brings the next revision. Mutant: refreshDue's suspended/cancelled line re-issuing a safe_mode
    // licence that lists modules (the hard_lock backfill rule applied to every mode) makes a revision per GET.
    it('suspended: weeks later nothing is issued; paid again, the next GET issues an active licence that is VALID', async () => {
      const l = await liveOf({ expiryMode: 'safe_mode' });
      at(l, -DAY);
      await setStatus(l, 'suspended');
      expect((await getLicense(l).expect(200)).body.payload.revision).toBe(2);
      for (const days of [3, 20, 60]) {
        at(l, days * DAY);
        expect((await getLicense(l).expect(200)).body.payload).toMatchObject({ revision: 2, subscription_status: 'suspended', modules: MODULES });
      }
      expect(await revisionsOf(l)).toEqual([1, 2]);

      at(l, 61 * DAY);
      await db.update(schema.subscription).set({ status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * DAY) }).where(eq(schema.subscription.id, l.sd.subscriptionId));
      const paid = await getLicense(l).expect(200);
      expect(paid.body.payload).toMatchObject({ revision: 3, subscription_status: 'active', modules: MODULES, limits: LIMITS });
      expect((await rate(paid.body, l)).state).toBe('VALID');
      expect(await revisionsOf(l)).toEqual([1, 2, 3]);
    });

    // Same product, lease shorter than the period, past grace. locks is false for safe_mode, so the lease branch
    // issues a revision that keeps the rights (term = period end), and the hourly re-sign follows.
    // Mutant: the issuer or refreshDue treating safe_mode like hard_lock here (the revision would list no modules).
    it('lease 5 d, period 20 d, past grace: the lease check issues revision 2 with the rights kept, the term is the period end', async () => {
      const l = await liveOf({ expiryMode: 'safe_mode', leaseDays: 5 });
      at(l, 10 * DAY);
      const res = await getLicense(l).expect(200);
      expect(res.body.payload).toMatchObject({ revision: 2, modules: MODULES, limits: LIMITS, subscription_status: 'active' });
      expect(Date.parse(res.body.payload.valid_until)).toBe(l.periodEnd);
      const ev = await rate(res.body, l);
      expect(ev.state).toBe('EXPIRED');
      expect(resolver(ev, { module: 'pos', action: 'checkout' }).reason).toBe('safe_mode_allowed');
      expect((await getLicense(l).expect(200)).body.payload.revision).toBe(2);
      jest.setSystemTime(Date.now() + HOUR + MINUTE);
      expect((await getLicense(l).expect(200)).body.payload).toMatchObject({ revision: 3, modules: MODULES });
    });
  });

  describe('(2) lease shorter than the paid period, asked after the grace (hard_lock, lease 5 d, period 20 d, grace 7 d)', () => {
    // The licence issued while the period runs ends after the 5-day lease (valid_until before the period end), so
    // refreshDue's lease branch (valid_until before the period end and less than half a lease left) is due once the
    // clock is past it, and `locks` does not switch that branch off (it only skips the hourly re-sign and the pause).
    // The issuer sees at > period end + grace and lists nothing. One revision, then the term equals the period end,
    // so the branch is not due again.
    // Mutants: `!locks &&` added to the lease branch (no revision 2: the stored licence keeps its modules in the
    // payload and only the clock locks it); the issuer's `lapsed` measured against the lease end instead of the
    // period end (modules kept); the heartbeat running the lease check (heartbeat answers 2 before any GET).
    it('past grace: the first GET issues revision 2 without modules, valid_until at the period end, repeats and the heartbeat issue nothing', async () => {
      const l = await liveOf({ expiryMode: 'hard_lock', leaseDays: 5 });
      const [rev1] = await db.select().from(schema.license).where(eq(schema.license.installationId, l.inst.installationId));
      expect(rev1.validUntil.getTime()).toBeLessThan(l.periodEnd); // lease-bound, which is what makes the lease branch reachable
      at(l, 7 * DAY + 1);
      expect((await hostedCheck(l).expect(200)).body).toMatchObject({ status: 'expired', modules: [], limits: {} });

      // The heartbeat never runs the lease check: it still reports revision 1.
      expect((await heartbeat(l).expect(200)).body.latestRevision).toBe(1);
      expect(await revisionsOf(l)).toEqual([1]);

      const res = await getLicense(l).expect(200);
      expect(res.body.payload).toMatchObject({ revision: 2, subscription_status: 'active', modules: [], limits: {} });
      expect(Date.parse(res.body.payload.valid_until)).toBe(l.periodEnd);
      expect(Date.parse(res.body.payload.grace_until)).toBe(l.graceUntil);
      const ev = await rate(res.body, l);
      expect(ev.state).toBe('EXPIRED');
      expect(resolver(ev, { module: 'pos', action: 'checkout' })).toMatchObject({ allowed: false, reason: 'module_not_licensed' });

      for (const days of [0, 2, 30]) {
        jest.setSystemTime(Date.now() + days * DAY + HOUR + MINUTE);
        expect((await getLicense(l).expect(200)).body.payload.revision).toBe(2);
      }
      expect((await heartbeat(l).expect(200)).body.latestRevision).toBe(2);
      expect(await revisionsOf(l)).toEqual([1, 2]);
    });

    // The boundary of the same re-issue: at exactly period end + grace the revision still lists its rights (GRACE),
    // one millisecond later it lists none. Mutant: `>` to `>=` in the issuer's `lapsed` (the first row loses its modules).
    it.each([
      ['exactly at period end + grace', 7 * DAY, true],
      ['1 ms after it', 7 * DAY + 1, false],
    ] as const)('%s: the lease check issues revision 2 (modules kept only up to the boundary)', async (_name, offset, keeps) => {
      const l = await liveOf({ expiryMode: 'hard_lock', leaseDays: 5 });
      at(l, offset);
      const res = await getLicense(l).expect(200);
      expect(res.body.payload).toMatchObject({ revision: 2, modules: keeps ? MODULES : [], limits: keeps ? LIMITS : {} });
      expect(Date.parse(res.body.payload.valid_until)).toBe(l.periodEnd);
      const ev = await rate(res.body, l);
      expect(ev.state).toBe(keeps ? 'GRACE' : 'EXPIRED');
      expect(resolver(ev, { module: 'pos', action: 'checkout' }).allowed).toBe(keeps);
    });

    // Paid again after the lease check locked it: the next GET issues the active licence from the new period end.
    it('renewal after that revision: the next GET issues revision 3 with the rights back, VALID', async () => {
      const l = await liveOf({ expiryMode: 'hard_lock', leaseDays: 5 });
      at(l, 10 * DAY);
      expect((await getLicense(l).expect(200)).body.payload).toMatchObject({ revision: 2, modules: [] });
      const newEnd = Date.now() + 30 * DAY;
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(newEnd) }).where(eq(schema.subscription.id, l.sd.subscriptionId));
      const res = await getLicense(l).expect(200);
      expect(res.body.payload).toMatchObject({ revision: 3, modules: MODULES, limits: LIMITS });
      expect((await rate(res.body, l)).state).toBe('VALID');
    });
  });
});
