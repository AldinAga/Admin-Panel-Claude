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
  walkKeyChain,
  type KeySet,
  type LicenseEnvelope,
  type SignedKeySet,
  type VerifierMemory,
} from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// The cells docs/license-state-matrix.md used to list under "Not covered": clock_rollback on the
// installation side, signing-key rotation per subscription state, several installations on one
// subscription across states, and If-None-Match / 304 after a suspension or cancellation.
// (The sweep -> API chain lives in apps/admin-worker/src/jobs/subscription-expiry-api.spec.ts, because
// the worker is a different package.) Every licence here comes out of the real GET /v1/license; the
// verifier is the vendored evaluateLicense. Each test names the mutant that must turn it red.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MINUTE = 60_000;
const HOUR = 3_600_000;
const MODULES = ['kds', 'pos'];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const resolver = createAccessResolver({ safeModeAllowed: new Set<string>() });

describe('licence state matrix, remaining cells (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-gaps-keys-e2e-'));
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
  const setStatus = (subscriptionId: string, status: string) =>
    db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, subscriptionId));
  const licensesOf = (id: string) => db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision);
  const revisionsOf = async (i: ActivatedInstallation) => (await licensesOf(i.installationId)).map((r) => r.revision);
  const getLicense = (i: ActivatedInstallation, extra: Record<string, string> = {}) => {
    const r = signedRequest(i, { path: '/v1/license' });
    return http().get(r.path).set({ ...r.headers, ...extra } as Record<string, string>);
  };
  // The key set an installation pinned at activation: the first one published.
  const rootKeySet = async (): Promise<KeySet> => {
    const [first] = await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt).limit(1);
    const p = (first.envelope as SignedKeySet).payload;
    return { issued_at: p.issued_at, keys: p.keys };
  };
  // activatedInstallation({ remainingDays }) issues "in the past" and moves the signing key's start back in the
  // database only; the published set still says the key started at the rotation. For such a licence the root is
  // widened to the epoch (the kit does not check the signature of the set it is handed, only the licence's).
  const widenedRoot = async (): Promise<KeySet> => {
    const root = await rootKeySet();
    return { ...root, keys: root.keys.map((k) => ({ ...k, active_from: new Date(0).toISOString() })) };
  };
  const walkChain = async () =>
    walkKeyChain({ start: await rootKeySet(), fetchSince: async (since) => (await http().get('/v1/keys').query({ since }).expect(200)).body });
  const evalAt = async (env: unknown, installationId: string, now: Date, memory: VerifierMemory = EMPTY_MEMORY, keySet?: KeySet) =>
    evaluateLicense({ envelope: env, installationId, keySet: keySet ?? (await rootKeySet()), memory, now });

  describe('(1) clock_rollback on the installation side', () => {
    // The verifier (evaluateLicense, kit 0.9.2) refuses a licence with INVALID clock_rollback when
    // now < max(issued_at, memory.maxIssuedAt, memory.lastServerTime, memory.highestNow) - 10 min.
    // The comparison is inclusive: exactly 10 minutes behind is still accepted.
    const STATES = [
      ['active', 'VALID'],
      ['suspended', 'EXPIRED'],
      ['cancelled', 'EXPIRED'],
    ] as const;

    // Mutant: tolerance 10 min -> 0, or `>=` -> `>` in the kit comparison; or a lapsed (EXPIRED) state
    // checked before the clock, which would answer EXPIRED / module_not_licensed instead.
    it.each(STATES)('a licence of a %s subscription, fetched from the API: now 10 min before issued_at is still %s, 1 ms more is INVALID clock_rollback', async (status, expected) => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd });
      if (status !== 'active') await setStatus(sd.subscriptionId, status);
      const env = (await getLicense(inst).expect(200)).body as LicenseEnvelope;
      expect(env.payload.subscription_status).toBe(status);
      const issued = Date.parse(env.payload.issued_at);

      expect((await evalAt(env, inst.installationId, new Date(issued - 10 * MINUTE))).state).toBe(expected);
      const back = await evalAt(env, inst.installationId, new Date(issued - 10 * MINUTE - 1));
      expect(back).toEqual({ state: 'INVALID', reason: 'clock_rollback' });
      // A tampered clock locks even a state that would be EXPIRED anyway, with its own reason.
      expect(resolver(back, { module: 'pos', action: 'checkout' })).toEqual({ allowed: false, reason: 'invalid_license' });
    });

    // Mutant: the heartbeat answer stops carrying serverTime, or the kit ignores memory.lastServerTime.
    // The licence is 10 days old on purpose, so only the remembered server time can cause the refusal.
    it('now behind the serverTime of the last heartbeat is clock_rollback (10 min tolerance), although the licence is old', async () => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd, remainingDays: 20 });
      const [row] = await licensesOf(inst.installationId);
      const env = row.envelope as LicenseEnvelope;
      expect(Date.now() - Date.parse(env.payload.issued_at)).toBeGreaterThan(9 * 24 * HOUR);

      const r = signedRequest(inst, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
      const beat = await http().post(r.path).set(r.headers as Record<string, string>).set('Content-Type', 'application/json').send(r.body).expect(200);
      const server = Date.parse(beat.body.serverTime);
      expect(Number.isNaN(server)).toBe(false);
      const memory: VerifierMemory = { ...EMPTY_MEMORY, lastServerTime: beat.body.serverTime };

      const root = await widenedRoot();
      expect((await evalAt(env, inst.installationId, new Date(server - 10 * MINUTE), memory, root)).state).toBe('VALID');
      expect(await evalAt(env, inst.installationId, new Date(server - 10 * MINUTE - 1), memory, root)).toEqual({ state: 'INVALID', reason: 'clock_rollback' });
      // Control: the same instant without the remembered server time is fine, so the memory is what refused it.
      expect((await evalAt(env, inst.installationId, new Date(server - 10 * MINUTE - 1), EMPTY_MEMORY, root)).state).toBe('VALID');
    });

    // Mutant: the kit stops returning memory.highestNow, or the API stops re-signing an old licence on GET
    // (then the recovery below stays INVALID).
    it('a clock that ran ahead leaves a watermark; going back is clock_rollback until the server re-signs the licence', async () => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd, remainingDays: 20 });
      const env1 = (await licensesOf(inst.installationId))[0].envelope as LicenseEnvelope;
      const now = new Date();
      const ahead = new Date(now.getTime() + 2 * HOUR);

      const root = await widenedRoot();
      const first = await evalAt(env1, inst.installationId, ahead, EMPTY_MEMORY, root);
      if (first.state === 'INVALID') throw new Error(first.reason);
      expect(first.state).toBe('VALID');
      expect(first.memory.highestNow).toBe(ahead.toISOString());

      expect((await evalAt(env1, inst.installationId, new Date(ahead.getTime() - 10 * MINUTE), first.memory, root)).state).toBe('VALID');
      expect(await evalAt(env1, inst.installationId, now, first.memory, root)).toEqual({ state: 'INVALID', reason: 'clock_rollback' });

      // Recovery path: the licence is older than an hour, so GET re-signs it (new issued_at, same term) and a
      // newer issued_at than the remembered one supersedes the watermark.
      const resigned = await getLicense(inst).expect(200);
      expect(resigned.body.payload.revision).toBe(2);
      expect((await evalAt(resigned.body, inst.installationId, now, first.memory, root)).state).toBe('VALID');
    });
  });

  describe('(2) signing-key rotation per subscription state', () => {
    // Mutant: the issuer keeps signing with the key it read before the rotation (key_id stays the old one),
    // or the rotation publishes the new key without chaining it from the previous set (walkKeyChain refuses).
    // The first licence is issued 20 days back (remainingDays 10) so that an `active` subscription is also
    // due for a new revision on the next GET (lease half used); the other states are due by their status.
    it.each([
      ['active', 'VALID'],
      ['past_due', 'VALID'],
      ['suspended', 'EXPIRED'],
      ['cancelled', 'EXPIRED'],
    ] as const)('%s: the licence issued after a rotation carries the new key and verifies through the key chain, not through the pinned root', async (status, expected) => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd, remainingDays: 10 });
      const [first] = await licensesOf(inst.installationId);
      const oldKeyId = (first.envelope as LicenseEnvelope).key_id;
      await wait(5); // the old key must have signed strictly before it is retired
      const { newKeyId } = await keys.rotate(SYSTEM_ACTOR);
      expect(newKeyId).not.toBe(oldKeyId);
      if (status !== 'active') await setStatus(sd.subscriptionId, status);

      const res = await getLicense(inst).expect(200);
      expect(res.headers['x-license-refresh-error']).toBeUndefined();
      expect(res.body.key_id).toBe(newKeyId);
      expect(res.body.payload).toMatchObject({ revision: 2, subscription_status: status });
      expect((await licensesOf(inst.installationId)).map((r) => (r.envelope as LicenseEnvelope).key_id)).toEqual([oldKeyId, newKeyId]);

      // The key set pinned at activation does not know the new key.
      expect(await evalAt(res.body, inst.installationId, new Date())).toEqual({ state: 'INVALID', reason: 'unknown_key' });

      // Walking GET /v1/keys?since= from that root accepts exactly one new set, which lists both keys.
      const chain = await walkChain();
      expect(chain.stopped).toBe('complete');
      expect(chain.accepted).toHaveLength(1);
      expect(chain.trusted.keys.map((k) => k.key_id).sort()).toEqual([newKeyId, oldKeyId].sort());
      expect(chain.trusted.keys.find((k) => k.key_id === oldKeyId)?.active_until).not.toBeNull();
      expect(chain.trusted.keys.find((k) => k.key_id === newKeyId)?.active_until).toBeNull();

      // The licence the retiring key signed still verifies under the chain, and the new one follows it.
      const ev1 = await evalAt(first.envelope, inst.installationId, new Date(), EMPTY_MEMORY, chain.trusted);
      if (ev1.state === 'INVALID') throw new Error(ev1.reason);
      expect(ev1.state).toBe('VALID');
      const ev2 = await evalAt(res.body, inst.installationId, new Date(), ev1.memory, chain.trusted);
      expect(ev2.state).toBe(expected);
      if (ev2.state === 'INVALID') throw new Error(ev2.reason);
      expect(resolver(ev2, { module: 'pos', action: 'checkout' }).allowed).toBe(expected === 'VALID');
    });

    // Mutant: the past-grace branch of the issuer picks the key before the rotation, or drops the key id when it
    // empties modules and limits. The period ended 10 days ago (grace 7), so the new licence is signed already
    // lapsed: no modules, no limits, EXPIRED under the chained key set, locked.
    // Only past_due: a re-issue needs a reason. past_due differs from the stored status, so the GET re-signs at once.
    // An `active` row moved past its grace in the database alone has no such reason (refreshDue skips a licence that
    // locks), so its GET keeps serving the stored revision 1 under the old key until a status change or the sweep.
    it.each(['past_due'] as const)('%s, period ended past grace: the licence issued after a rotation carries the new key, lists no modules and is EXPIRED', async (status) => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd, remainingDays: 10 });
      const [first] = await licensesOf(inst.installationId);
      await wait(5);
      const { newKeyId } = await keys.rotate(SYSTEM_ACTOR);
      const DAY = 24 * HOUR;
      await db
        .update(schema.subscription)
        .set({ status, currentPeriodStart: new Date(Date.now() - 40 * DAY), currentPeriodEnd: new Date(Date.now() - 10 * DAY) })
        .where(eq(schema.subscription.id, sd.subscriptionId));

      const res = await getLicense(inst).expect(200);
      expect(res.headers['x-license-refresh-error']).toBeUndefined();
      expect(res.body.key_id).toBe(newKeyId);
      expect(res.body.payload).toMatchObject({ revision: 2, modules: [] });
      expect(res.body.payload.limits).toEqual({});

      const chain = await walkChain();
      expect(chain.stopped).toBe('complete');
      const ev1 = await evalAt(first.envelope, inst.installationId, new Date(), EMPTY_MEMORY, chain.trusted);
      if (ev1.state === 'INVALID') throw new Error(ev1.reason);
      const ev2 = await evalAt(res.body, inst.installationId, new Date(), ev1.memory, chain.trusted);
      expect(ev2.state).toBe('EXPIRED');
      expect(resolver(ev2, { module: 'pos', action: 'checkout' }).allowed).toBe(false);
    });
  });

  describe('(3) several installations on one subscription', () => {
    // Mutant: a status change re-issues (or fails to re-issue) for the wrong installation: A's GET issuing
    // for B too (B would already have [1, 2]), a shared revision counter, a revoked installation getting a
    // licence back when the subscription is paid again, or a 403 that stops short of the revoked one.
    it('active, suspended, reactivated: each live installation moves on its own GET and revision; the revoked one stays 403 and untouched', async () => {
      const sd = await seed();
      const a = await activatedInstallation(db, keys, { seed: sd });
      const b = await activatedInstallation(db, keys, { seed: sd });
      const c = await activatedInstallation(db, keys, { seed: sd });
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, c.installationId));
      const revoked = async () => {
        const res = await getLicense(c).expect(403);
        expect(res.body.code).toBe('installation_revoked');
        expect(res.body.payload).toBeUndefined();
        expect(await revisionsOf(c)).toEqual([1]);
      };

      // active
      for (const i of [a, b]) {
        const res = await getLicense(i).expect(200);
        expect(res.body.payload).toMatchObject({ revision: 1, installation_id: i.installationId, subscription_status: 'active', modules: MODULES });
        expect(res.headers.etag).toBe('"1"');
      }
      await revoked();

      // suspended: A moves, B does not until it asks
      await setStatus(sd.subscriptionId, 'suspended');
      const sa = await getLicense(a, { 'If-None-Match': '"1"' }).expect(200);
      expect(sa.body.payload).toMatchObject({ revision: 2, installation_id: a.installationId, subscription_status: 'suspended', modules: [], limits: {} });
      expect(sa.headers.etag).toBe('"2"');
      expect(await revisionsOf(b)).toEqual([1]);
      const sb = await getLicense(b, { 'If-None-Match': '"1"' }).expect(200);
      expect(sb.body.payload).toMatchObject({ revision: 2, installation_id: b.installationId, subscription_status: 'suspended', modules: [] });
      expect((await evalAt(sa.body, a.installationId, new Date())).state).toBe('EXPIRED');
      expect((await evalAt(sb.body, b.installationId, new Date())).state).toBe('EXPIRED');
      // A licence belongs to its installation: A's envelope is not B's.
      expect(await evalAt(sa.body, b.installationId, new Date())).toEqual({ state: 'INVALID', reason: 'wrong_installation' });
      await revoked();

      // reactivated: both get revision 3 with their modules back; the revoked one is not revived
      await setStatus(sd.subscriptionId, 'active');
      for (const i of [a, b]) {
        const res = await getLicense(i).expect(200);
        expect(res.body.payload).toMatchObject({ revision: 3, installation_id: i.installationId, subscription_status: 'active', modules: MODULES });
        expect((await evalAt(res.body, i.installationId, new Date())).state).toBe('VALID');
      }
      await revoked();
      expect([await revisionsOf(a), await revisionsOf(b), await revisionsOf(c)]).toEqual([[1, 2, 3], [1, 2, 3], [1]]);
    });
  });

  describe('(5) If-None-Match after a status change', () => {
    // Mutant: the 304 comparison runs before the refresh (the old tag would get a 304 for a licence that
    // says active), the refresh does not bump the ETag, or the new tag stops matching (200 instead of 304).
    it.each(['suspended', 'cancelled'] as const)('%s: the old tag gets the new revision, the new tag is 304, the old tag never gets a 304 again', async (status) => {
      const sd = await seed();
      const inst = await activatedInstallation(db, keys, { seed: sd });
      const before = await getLicense(inst, { 'If-None-Match': '"1"' });
      expect(before.status).toBe(304);
      expect(before.headers.etag).toBe('"1"');

      await setStatus(sd.subscriptionId, status);
      const changed = await getLicense(inst, { 'If-None-Match': '"1"' });
      expect(changed.status).toBe(200);
      expect(changed.headers.etag).toBe('"2"');
      expect(changed.body.payload).toMatchObject({ revision: 2, subscription_status: status, modules: [], limits: {} });

      for (const tag of ['"2"', 'W/"2"', '"1", "2"', '*']) {
        const same = await getLicense(inst, { 'If-None-Match': tag });
        expect([tag, same.status]).toEqual([tag, 304]);
        expect(same.text).toBe('');
        expect(same.headers.etag).toBe('"2"');
        expect(same.headers['cache-control']).toBe('private, no-cache');
      }
      const stale = await getLicense(inst, { 'If-None-Match': '"1"' });
      expect(stale.status).toBe(200);
      expect(stale.body.payload.revision).toBe(2);
      // None of these requests issued anything more.
      expect(await revisionsOf(inst)).toEqual([1, 2]);
    });
  });
});
