import { INestApplication, Logger } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, type KeySet, type LicenseEnvelope, type SignedKeySet, type VerifierMemory } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// The two cells docs/license-state-matrix.md listed under "Not covered" after the first gap round:
// (1) memory.maxIssuedAt as the only cause of clock_rollback, (2) the hosted check for a changed
// catalogue combined with a lapsed period. Every licence comes out of the real GET /v1/license, every
// check answer out of the real POST /v1/licenses/check. Each test names the mutant that must turn it red.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe('licence state matrix, maxIssuedAt and catalogue drift (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-clock-catalog-keys-e2e-'));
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
    // The issuer warns when it issues for an already lapsed period.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const seed = () => seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
  const getLicense = (i: ActivatedInstallation) => {
    const r = signedRequest(i, { path: '/v1/license' });
    return http().get(r.path).set(r.headers as Record<string, string>);
  };
  const rootKeySet = async (): Promise<KeySet> => {
    const [first] = await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt).limit(1);
    const p = (first.envelope as SignedKeySet).payload;
    return { issued_at: p.issued_at, keys: p.keys };
  };

  describe('(1) memory.maxIssuedAt as the only cause of clock_rollback', () => {
    // The verifier (evaluateLicense, kit 0.9.2, chunk-ZQDMCHRR.js lines 337-340) refuses with INVALID
    // clock_rollback when now < max(issued_at, memory.maxIssuedAt, memory.lastServerTime, highestNow) - 10 min.
    // memory.maxIssuedAt is the issued_at of the newest licence the installation ever accepted. A licence
    // that is older than that and still passes stale_revision (revision >= memory.highestRevision) is judged
    // against that remembered issued_at. The real flow reaches this only with an equal revision, so the
    // memory here is built by hand: highestRevision equals the licence's own, nothing else is raised.
    // Mutant: the kit leaves memoryIssuedMs out of the max(), or checkMemoryTimestamp stops reading
    // memory.maxIssuedAt (every "must be INVALID" below turns VALID); tolerance 10 min -> 0 or `>=` -> `>`
    // (the exact-boundary line turns INVALID / the 1 ms line stays as is).
    it.each([
      ['active', 'VALID'],
      ['suspended', 'EXPIRED'],
    ] as const)('a %s licence from the API, memory.maxIssuedAt 2 h ahead of it and the other three fields behind it: now 10 min short of maxIssuedAt is %s, 1 ms more is INVALID clock_rollback', async (status, expected) => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd });
      if (status !== 'active') await db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, sd.subscriptionId));
      const env = (await getLicense(inst).expect(200)).body as LicenseEnvelope;
      expect(env.payload.subscription_status).toBe(status);
      const issued = Date.parse(env.payload.issued_at);
      const maxIssued = issued + 2 * HOUR;
      const memory: VerifierMemory = {
        highestRevision: env.payload.revision,
        maxIssuedAt: new Date(maxIssued).toISOString(),
        lastServerTime: new Date(issued - HOUR).toISOString(),
        highestNow: new Date(issued - HOUR).toISOString(),
      };
      const root = await rootKeySet();
      const evalAt = (now: number, mem: VerifierMemory) =>
        evaluateLicense({ envelope: env, installationId: inst.installationId, keySet: root, memory: mem, now: new Date(now) });

      const boundary = maxIssued - 10 * MINUTE;
      // Both instants are later than the licence's own issued_at, so issued_at alone could never refuse them.
      expect(boundary).toBeGreaterThan(issued);
      expect((await evalAt(boundary, memory)).state).toBe(expected);
      expect(await evalAt(boundary - 1, memory)).toEqual({ state: 'INVALID', reason: 'clock_rollback' });

      // Control: the same clock with maxIssuedAt back at the licence's own issued_at is accepted, so the
      // remembered issued_at (and nothing else in the memory) is what refused it.
      const without = { ...memory, maxIssuedAt: env.payload.issued_at };
      expect((await evalAt(boundary - 1, without)).state).toBe(expected);
      expect((await evalAt(boundary - 1, { ...EMPTY_MEMORY, highestRevision: env.payload.revision })).state).toBe(expected);
    });
  });

  describe('(2) hosted check: changed catalogue combined with a lapsed period', () => {
    // Read from hosted-api.service.ts evaluate(): the lapsed test (`Date.now() > period end + product
    // grace`, line "status: 'expired'") runs BEFORE storedSubscriptionRights, so a catalogue the stored grant
    // no longer fits never reaches the entitlement check once the period (plus grace) is over: the answer is
    // `expired`, not `error`. Running period: the drift is `error` with the entitlement code, and a retired
    // (deprecated) module that the subscription already had stays granted. Seed grace is 7 days.
    // Mutant: evaluate() computes the rights before the lapsed test (the lapsed row answers `error` and the
    // hub holds its state instead of locking), or the lapsed branch is dropped (a lapsed row would grant).
    const check = async (token: string, clientId: string) => (await http().post('/v1/licenses/check').set({ Authorization: `Bearer ${token}` }).send({ clientId }).expect(200)).body;
    const tokenFor = async (productId: string) => {
      const token = newServiceToken();
      await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'test', tokenHash: hashServiceToken(token) });
      return token;
    };
    const setPeriodEnd = (subscriptionId: string, end: Date) =>
      db.update(schema.subscription).set({ currentPeriodStart: new Date(end.getTime() - 30 * DAY), currentPeriodEnd: end }).where(eq(schema.subscription.id, subscriptionId));

    const CASES = [
      ['module removed from the catalogue (the plan still names it)', 'unknown_module'],
      ['limit type removed from the catalogue (the plan still sets it)', 'unknown_limit'],
      ['module retired (deprecated) in the catalogue', null],
    ] as const;

    it.each(CASES)('%s: a running period shows the drift, 10 days past the end (grace 7) the answer is `expired` with no modules, renewed it shows the drift again', async (name, code) => {
      const sd = await seed();
      const token = await tokenFor(sd.productId);
      if (name.startsWith('module removed')) {
        await db.delete(schema.productModule).where(and(eq(schema.productModule.productId, sd.productId), eq(schema.productModule.key, 'kds')));
      } else if (name.startsWith('limit type removed')) {
        await db.delete(schema.productLimitType).where(and(eq(schema.productLimitType.productId, sd.productId), eq(schema.productLimitType.key, 'sms')));
      } else {
        await db.update(schema.productModule).set({ deprecated: true }).where(and(eq(schema.productModule.productId, sd.productId), eq(schema.productModule.key, 'kds')));
      }
      const running = async () => {
        const body = await check(token, sd.clientId);
        if (code === null) {
          // A retired module the subscription already had stays granted (computeEntitlements, `previous`).
          expect(body).toMatchObject({ status: 'active', subscriptionStatus: 'active', modules: ['kds', 'pos'], limits: { installations: 1, sms: 100 } });
        } else {
          expect(body).toMatchObject({ status: 'error', code });
          expect(body.modules).toBeUndefined();
          expect(body.signed.payload).toMatchObject({ result: 'error', error_code: code, modules: [], limits: {} });
        }
      };
      await running();

      const end = new Date(Date.now() - 10 * DAY);
      await setPeriodEnd(sd.subscriptionId, end);
      const lapsed = await check(token, sd.clientId);
      expect(lapsed).toMatchObject({ status: 'expired', modules: [], limits: {}, currentPeriodEnd: end.toISOString(), graceUntil: new Date(end.getTime() + 7 * DAY).toISOString() });
      expect(lapsed.code).toBeUndefined();
      expect(lapsed.signed.payload).toMatchObject({
        result: 'expired',
        subscription_status: null,
        modules: [],
        limits: {},
        current_period_end: end.toISOString(),
        grace_until: new Date(end.getTime() + 7 * DAY).toISOString(),
        error_code: null,
      });

      // Control: the period alone hid it. Renewed, the same catalogue gives the same answer as before.
      await setPeriodEnd(sd.subscriptionId, new Date(Date.now() + 30 * DAY));
      await running();
    });
  });
});
