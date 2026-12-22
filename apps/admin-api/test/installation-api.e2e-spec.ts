import { INestApplication } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, generateSigningKeyPair, type KeySet, type SignedKeySet } from '@platform/licensing';
import { DomainError } from '../src/common/errors';
import { DB, Db } from '../src/db/database.module';
import { InstallationApiService, LICENSE_FRESHNESS_MS } from '../src/installation-api/installation-api.service';
import { issueLicense } from '../src/licenses/license-issuer';
import type { InstallationRow } from '../src/installation-api/installation-auth.guard';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, newNonce, signedRequest, SignedOptions, unknownInstallationId, ActivatedInstallation } from './installation-fixtures';
import { DAY } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MINUTE = 60_000;

describe('installation API (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'installation-api-keys-e2e-'));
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
  afterEach(() => {
    jest.restoreAllMocks();
  });
  beforeEach(async () => {
    await resetDb(db);
    await keys.rotate(SYSTEM_ACTOR);
  });

  const inst = (opts: Parameters<typeof activatedInstallation>[2] = {}) => activatedInstallation(db, keys, opts);
  // Sends one signed request; `o` shapes the signature, `tweak` can still
  // change what goes over the wire after signing.
  function call(i: ActivatedInstallation, o: SignedOptions, headers: Record<string, string | undefined> = {}) {
    const r = signedRequest(i, o);
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set({ ...r.headers, ...headers } as Record<string, string>);
    for (const [k, v] of Object.entries(headers)) if (v === undefined) t = t.unset(k);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  }
  const getLicense = (i: ActivatedInstallation, o: Partial<SignedOptions> = {}, h: Record<string, string | undefined> = {}) =>
    call(i, { path: '/v1/license', ...o }, h);
  const heartbeat = (i: ActivatedInstallation, body: unknown, o: Partial<SignedOptions> = {}) =>
    call(i, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify(body), ...o });
  const licensesOf = (id: string) => db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision);
  const nonces = () => db.select().from(schema.requestNonce);
  const unauthenticated = (res: request.Response) => {
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('request_unauthenticated');
  };

  describe('authentication', () => {
    it('a correctly signed GET /v1/license is 200 with that installation\'s licence and an ETag', async () => {
      const i = await inst();
      const res = await getLicense(i).expect(200);
      expect(res.body.payload).toMatchObject({ installation_id: i.installationId, revision: 1 });
      expect(res.headers.etag).toBe('"1"');
      expect(res.headers['cache-control']).toBe('private, no-cache');
      expect(await nonces()).toHaveLength(1);
    });

    it('interop: an installation activated through the real endpoint can fetch its licence with the key it activated with', async () => {
      const seed = await (await import('./license-fixtures')).seedSubscription(db, { now: new Date() });
      const owner = await seedOperator(db, { email: 'o@example.com', roles: ['owner'] });
      const token = await loginToken(app, owner);
      const created = await http()
        .post(`/admin/v1/subscriptions/${seed.subscriptionId}/installations`)
        .set({ Authorization: `Bearer ${token}` })
        .send({ kind: 'on_prem', name: 'Lokal' })
        .expect(201);
      const pair = generateSigningKeyPair();
      const activated = await http().post('/v1/installations/activate').send({ code: created.body.activationCode, publicKey: pair.publicKey }).expect(200);

      const mine: ActivatedInstallation = { installationId: activated.body.installationId, subscriptionId: seed.subscriptionId, seed, privateKeyPem: pair.privateKeyPem, publicKey: pair.publicKey };
      const res = await getLicense(mine).expect(200);
      const keySet = activated.body.keySet as SignedKeySet;
      const trusted: KeySet = { issued_at: keySet.payload.issued_at, keys: keySet.payload.keys };
      expect(evaluateLicense({ envelope: res.body, installationId: mine.installationId, keySet: trusted, memory: EMPTY_MEMORY, now: new Date() }).state).toBe('VALID');
    });

    it('the same signed request replayed (same nonce) is 401; the first one had its effect', async () => {
      const i = await inst();
      const r = signedRequest(i, { path: '/v1/license' });
      const send = () => http().get(r.path).set(r.headers).then((x) => x);
      expect((await send()).status).toBe(200);
      unauthenticated(await send());
      expect(await nonces()).toHaveLength(1);
    });

    it('a replayed heartbeat has no second effect', async () => {
      const i = await inst();
      const r = signedRequest(i, { method: 'POST', path: '/v1/heartbeat', body: '{"version":"1.0.0"}' });
      const send = () => http().post(r.path).set(r.headers).set('Content-Type', 'application/json').send(r.body);
      expect((await send()).status).toBe(200);
      await db.update(schema.installation).set({ version: 'changed-by-test' }).where(eq(schema.installation.id, i.installationId));
      unauthenticated(await send());
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.version).toBe('changed-by-test');
    });

    it('the same nonce from two different installations is not a replay', async () => {
      const a = await inst();
      const b = await inst({ seed: undefined });
      const nonce = newNonce();
      await getLicense(a, { nonce }).expect(200);
      await getLicense(b, { nonce }).expect(200);
    });

    it('a timestamp 6 minutes in the past is 401 and stores no nonce', async () => {
      const i = await inst();
      unauthenticated(await getLicense(i, { timestamp: new Date(Date.now() - 6 * MINUTE).toISOString() }));
      expect(await nonces()).toHaveLength(0);
    });

    it('a clock 6 minutes ahead is 401 too; 4 minutes either way is accepted', async () => {
      const i = await inst();
      unauthenticated(await getLicense(i, { timestamp: new Date(Date.now() + 6 * MINUTE).toISOString() }));
      await getLicense(i, { timestamp: new Date(Date.now() - 4 * MINUTE).toISOString() }).expect(200);
      await getLicense(i, { timestamp: new Date(Date.now() + 4 * MINUTE).toISOString() }).expect(200);
    });

    it("a request signed with another installation's key but claiming the first's id is 401; no nonce stored", async () => {
      const victim = await inst();
      const attacker = await inst();
      unauthenticated(await getLicense(victim, { signWith: attacker.privateKeyPem }));
      expect(await nonces()).toHaveLength(0);
    });

    it("a request claiming another installation's id (signed with own key) is 401", async () => {
      const victim = await inst();
      const attacker = await inst();
      unauthenticated(await getLicense(attacker, { installationId: victim.installationId }));
    });

    it('the query string is part of the signature', async () => {
      const i = await inst();
      const r = signedRequest(i, { path: '/v1/license' });
      unauthenticated(await http().get('/v1/license?x=1').set(r.headers));
      await getLicense(i, { path: '/v1/license?x=1' }).expect(200);
    });

    it('the method is part of the signature', async () => {
      const i = await inst();
      const r = signedRequest(i, { method: 'GET', path: '/v1/heartbeat', body: '{"version":"1"}' });
      unauthenticated(await http().post('/v1/heartbeat').set(r.headers).set('Content-Type', 'application/json').send(r.body));
    });

    it.each([
      ['X-Installation-Id'],
      ['X-Timestamp'],
      ['X-Nonce'],
      ['X-Signature'],
    ])('a missing %s header is 401', async (header) => {
      const i = await inst();
      unauthenticated(await getLicense(i, {}, { [header]: undefined }));
      expect(await nonces()).toHaveLength(0);
    });

    it.each([
      ['installation id not a UUID', { 'X-Installation-Id': 'abc' }],
      ['timestamp with an offset', { 'X-Timestamp': '2026-10-10T10:00:00+02:00' }],
      ['timestamp not a date', { 'X-Timestamp': 'yesterday' }],
      ['nonce too short', { 'X-Nonce': 'abc' }],
      ['nonce with illegal characters', { 'X-Nonce': 'abcdefghijklmnop!!' }],
      ['nonce too long', { 'X-Nonce': 'a'.repeat(65) }],
      ['signature garbage', { 'X-Signature': '%%%' }],
      ['signature too short', { 'X-Signature': 'AAAA' }],
    ])('malformed header (%s) is 401', async (_label, headers) => {
      const i = await inst();
      unauthenticated(await getLicense(i, {}, headers));
    });

    it('all authentication failures return the same generic body (the response does not say which check failed)', async () => {
      const i = await inst();
      const other = await inst();
      const bodies = [
        (await getLicense(i, { timestamp: new Date(Date.now() - 6 * MINUTE).toISOString() })).body,
        (await getLicense(i, { signWith: other.privateKeyPem })).body,
        (await getLicense(i, {}, { 'X-Nonce': 'x' })).body,
        (await getLicense({ ...i, installationId: unknownInstallationId() })).body,
      ];
      for (const b of bodies) expect(b).toEqual(bodies[0]);
      expect(bodies[0].code).toBe('request_unauthenticated');
    });

    it('an unknown installation id is 401', async () => {
      const i = await inst();
      unauthenticated(await getLicense(i, { installationId: unknownInstallationId() }));
    });

    it('a pending installation is 401', async () => {
      const i = await inst({ installationStatus: 'pending', withLicense: false });
      unauthenticated(await getLicense(i));
    });

    it('a revoked installation with a valid signature is 403 installation_revoked', async () => {
      const i = await inst({ installationStatus: 'revoked' });
      const res = await getLicense(i);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('installation_revoked');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await nonces()).toHaveLength(0);
    });

    it('a revoked installation with a bad signature is 401, not 403 (status is not disclosed to a forger)', async () => {
      const i = await inst({ installationStatus: 'revoked' });
      const forger = generateSigningKeyPair();
      unauthenticated(await getLicense(i, { signWith: forger.privateKeyPem }));
    });

    it('a revoked installation cannot send a heartbeat', async () => {
      const i = await inst({ installationStatus: 'revoked' });
      expect((await heartbeat(i, { version: '1.0.0' })).status).toBe(403);
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.version).toBeNull();
    });

    it('error responses are not cacheable', async () => {
      const i = await inst();
      const res = await getLicense(i, { signWith: generateSigningKeyPair().privateKeyPem });
      expect(res.headers['cache-control']).toBe('no-store');
    });
  });

  describe('GET /v1/license', () => {
    it('404 license_not_found when the installation has no licence yet', async () => {
      const i = await inst({ withLicense: false });
      const res = await getLicense(i);
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('license_not_found');
    });

    it('with 20 of 30 lease days left the lease is not renewed: only the hourly re-sign runs, with the same term', async () => {
      const i = await inst({ remainingDays: 20 });
      const res = await getLicense(i).expect(200);
      expect(res.headers['x-license-refresh-error']).toBeUndefined();
      const rows = await licensesOf(i.installationId);
      expect(rows.map((r) => r.revision)).toEqual([1, 2]); // issued 10 days ago, so older than an hour
      expect(rows[1].validUntil.getTime()).toBe(rows[0].validUntil.getTime());
    });

    // Freshness: a licence older than LICENSE_FRESHNESS_MS is re-signed on GET with a new issued_at and the
    // SAME valid_until / grace_until, so a client with a fast clock can recover through acceptTrustedTime.
    describe('freshness re-sign (1 h)', () => {
      const { seedSubscription } = require('./license-fixtures') as typeof import('./license-fixtures');
      const grace = (r: { envelope: unknown }) => (r.envelope as { payload: { grace_until: string; issued_at: string } }).payload.grace_until;
      // Issues revision 1 `ageMs` in the past (the key is moved back first, as the fixture does for remainingDays).
      const aged = async (ageMs: number, seedOpts: Parameters<typeof seedSubscription>[1] = { now: new Date() }) => {
        const seed = await seedSubscription(db, seedOpts);
        const i = await inst({ seed, withLicense: false });
        const at = new Date(Date.now() - ageMs);
        await db.update(schema.signingKey).set({ activeFrom: new Date(at.getTime() - 3_600_000) });
        await db.transaction((tx) => issueLicense(tx, i.installationId, keys, at));
        return i;
      };

      it('a licence just under an hour old is returned as is; just over an hour it is re-signed (boundary)', async () => {
        const young = await aged(LICENSE_FRESHNESS_MS - 5 * MINUTE);
        expect((await getLicense(young).expect(200)).body.payload.revision).toBe(1);
        const old = await aged(LICENSE_FRESHNESS_MS + MINUTE);
        expect((await getLicense(old).expect(200)).body.payload.revision).toBe(2);
      });

      it('lease-bound: new issued_at, valid_until and grace_until exactly as before; the next GET issues nothing', async () => {
        const i = await aged(2 * 3_600_000);
        const res = await getLicense(i).expect(200);
        expect(res.body.payload.revision).toBe(2);
        const [a, b] = await licensesOf(i.installationId);
        expect(b.issuedAt.getTime()).toBeGreaterThan(a.issuedAt.getTime() + LICENSE_FRESHNESS_MS);
        expect(Date.now() - b.issuedAt.getTime()).toBeLessThan(MINUTE);
        // Mutation: letting the hourly path lease from now would move this 2 h later.
        expect(b.validUntil.getTime()).toBe(a.validUntil.getTime());
        expect(grace(b)).toBe(grace(a));
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
        expect(await licensesOf(i.installationId)).toHaveLength(2);
      });

      it('period-bound (licence ends with the paid period): re-signed with the same end', async () => {
        const i = await aged(2 * 3_600_000, { now: new Date(), periodEndInDays: 5 });
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
        const [a, b] = await licensesOf(i.installationId);
        expect(b.validUntil.getTime()).toBe(a.validUntil.getTime());
        expect(grace(b)).toBe(grace(a));
      });

      it('the lease renewal still comes from the product lease after hourly re-signs (not postponed by a shrunk span)', async () => {
        const i = await aged(20 * DAY); // rev 1: 10 of 30 days left
        const [a] = await licensesOf(i.installationId);
        // What an earlier hourly re-sign leaves: same valid_until, issued_at 2 h ago (a span of 10 d, not 30 d).
        await db.transaction((tx) => issueLicense(tx, i.installationId, keys, new Date(Date.now() - 2 * 3_600_000), false, a.validUntil));
        const res = await getLicense(i).expect(200);
        expect(res.body.payload.revision).toBe(3);
        expect((await licensesOf(i.installationId))[2].validUntil.getTime()).toBeGreaterThan(a.validUntil.getTime() + 15 * DAY);
      });

      it('after the period ended and the grace ran out nothing is re-signed, so the term cannot move later', async () => {
        const i = await aged(2 * 3_600_000);
        // The period start moves too: subscription_period_check wants start < end.
        await db.update(schema.subscription).set({ currentPeriodStart: new Date(Date.now() - 50 * DAY), currentPeriodEnd: new Date(Date.now() - 20 * DAY) }).where(eq(schema.subscription.id, i.subscriptionId));
        await getLicense(i).expect(200);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
      });

      // Past the grace the issuer's own value is the period end, which is never later than the stored term,
      // so the cap cannot matter here; the exact value pins that the re-sign really happened and follows the period.
      it('safe_mode past its grace: re-signed, and the term follows the period end (earlier, never later)', async () => {
        const i = await aged(2 * 3_600_000, { now: new Date(), expiryMode: 'safe_mode' });
        const [a] = await licensesOf(i.installationId);
        const periodEnd = new Date(Date.now() - 20 * DAY);
        await db.update(schema.subscription).set({ currentPeriodStart: new Date(Date.now() - 50 * DAY), currentPeriodEnd: periodEnd }).where(eq(schema.subscription.id, i.subscriptionId));
        await getLicense(i).expect(200);
        const rows = await licensesOf(i.installationId);
        expect(rows).toHaveLength(2);
        expect(rows[1].validUntil.getTime()).toBe(periodEnd.getTime());
        expect(rows[1].validUntil.getTime()).toBeLessThan(a.validUntil.getTime());
      });

      // The case where the cap decides: safe_mode, lease-bound, the issuer alone would lease 2 h further.
      // Mutation: dropping notLaterThan makes valid_until and grace_until 2 h later and this fails.
      it('safe_mode lease-bound: the re-sign keeps valid_until and grace_until exactly', async () => {
        const i = await aged(2 * 3_600_000, { now: new Date(), expiryMode: 'safe_mode' });
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
        const [a, b] = await licensesOf(i.installationId);
        expect(b.validUntil.getTime()).toBe(a.validUntil.getTime());
        expect(grace(b)).toBe(grace(a));
      });

      // A re-sign must not freeze the term: when the period is extended afterwards the licence follows it.
      // Mutation: pinning every re-issue (not only the hourly one) leaves valid_until at the old period end.
      it('a period extended after a re-sign: the next GET issues valid_until from the new period end', async () => {
        const i = await aged(2 * 3_600_000, { now: new Date(), periodEndInDays: 5 });
        await getLicense(i).expect(200); // re-sign, term = old period end (5 d)
        const [, resigned] = await licensesOf(i.installationId);
        const newEnd = new Date(Date.now() + 40 * DAY);
        await db.update(schema.subscription).set({ currentPeriodEnd: newEnd }).where(eq(schema.subscription.id, i.subscriptionId));
        const res = await getLicense(i).expect(200);
        expect(res.body.payload.revision).toBe(3);
        const [, , third] = await licensesOf(i.installationId);
        expect(third.validUntil.getTime()).toBeGreaterThan(resigned.validUntil.getTime() + 20 * DAY);
        expect(third.validUntil.getTime()).toBeLessThanOrEqual(newEnd.getTime());
      });

      it.each(['suspended', 'cancelled'])('a %s subscription whose licence already says so is not re-signed, however old it is', async (status) => {
        const i = await aged(2 * 3_600_000, { now: new Date(), status });
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(1);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
      });

      it('writes no audit event and no outbox event', async () => {
        const i = await aged(2 * 3_600_000);
        const counts = async () => [(await db.select().from(schema.auditEvent)).length, (await db.select().from(schema.outboxEvent)).length];
        const before = await counts();
        await getLicense(i).expect(200);
        expect(await licensesOf(i.installationId)).toHaveLength(2);
        expect(await counts()).toEqual(before);
      });

      it('6 parallel GETs of an old licence produce exactly one new revision and no error', async () => {
        const i = await aged(2 * 3_600_000);
        const res = await Promise.all(Array.from({ length: 6 }, () => getLicense(i)));
        for (const r of res) {
          expect(r.status).toBe(200);
          expect(r.body.payload.revision).toBe(2);
          expect(r.headers['x-license-refresh-error']).toBeUndefined();
        }
        expect((await licensesOf(i.installationId)).map((r) => r.revision)).toEqual([1, 2]);
      });

      it('a heartbeat does not re-sign by age (only a status change moves it)', async () => {
        const i = await aged(2 * 3_600_000);
        await heartbeat(i, { version: '1.0.0' }).expect(200);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
      });
    });

    it('with 10 of 30 lease days left a new revision is issued first and returned (Review Focus 2)', async () => {
      const i = await inst({ remainingDays: 10 });
      const res = await getLicense(i).expect(200);
      expect(res.body.payload.revision).toBe(2);
      expect(res.headers.etag).toBe('"2"');
      const rows = await licensesOf(i.installationId);
      expect(rows.map((r) => r.revision)).toEqual([1, 2]);
      expect(rows[1].validUntil.getTime()).toBeGreaterThan(Date.now() + 25 * DAY);
      // The next call finds a fresh lease and issues nothing more.
      const again = await getLicense(i).expect(200);
      expect(again.body.payload.revision).toBe(2);
      expect(await licensesOf(i.installationId)).toHaveLength(2);
    });

    it('an already expired lease is refreshed too', async () => {
      const i = await inst({ remainingDays: -2 });
      const res = await getLicense(i).expect(200);
      expect(res.body.payload.revision).toBe(2);
    });

    it.each(['trial', 'active', 'past_due'])('a %s subscription is refreshed', async (status) => {
      const i = await inst({ status, remainingDays: 10 });
      expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
    });

    // The lease clock does not apply to suspended/cancelled: a licence that already
    // says so (and, for hard_lock, lists no modules) is final. A licence that says
    // something else is replaced at once; that is the matrix spec (T33).
    it.each(['suspended', 'cancelled'])('a %s subscription whose licence already says so is not re-issued, however little lease is left', async (status) => {
      const i = await inst({ status, remainingDays: 10 });
      const res = await getLicense(i).expect(200);
      expect(res.body.payload.revision).toBe(1);
      expect(await licensesOf(i.installationId)).toHaveLength(1);
    });

    it('a licence already running to the end of the paid period is not re-issued on every call', async () => {
      const seed = await (await import('./license-fixtures')).seedSubscription(db, { now: new Date(), periodEndInDays: 5 });
      const i = await inst({ seed });
      expect((await licensesOf(i.installationId))[0].validUntil.getTime()).toBeLessThan(Date.now() + 6 * DAY);
      for (let n = 0; n < 3; n++) expect((await getLicense(i).expect(200)).body.payload.revision).toBe(1);
      expect(await licensesOf(i.installationId)).toHaveLength(1);
    });

    // The threshold is half of the issued licence's OWN span (valid_until -
    // issued_at), not half of the product's lease: when the issuer shortens a
    // lease to fit the 90-day span, lease_days/2 can exceed the whole licence and
    // every GET would mint a new revision (Ruling R16).
    describe('refresh threshold (Ruling R16)', () => {
      const { seedSubscription } = require('./license-fixtures') as typeof import('./license-fixtures');

      it('a product with lease 80 / grace 10 keeps its licence: repeated GETs mint no new revision', async () => {
        const seed = await seedSubscription(db, { now: new Date(), leaseDays: 80, graceDays: 10 });
        const i = await inst({ seed, leaseDays: 80 });
        for (let n = 0; n < 4; n++) expect((await getLicense(i).expect(200)).body.payload.revision).toBe(1);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
      });

      it('a legacy product whose lease (365) exceeds the 90-day span is not re-issued on every call', async () => {
        const seed = await seedSubscription(db, { now: new Date(), leaseDays: 365, graceDays: 7 });
        const i = await inst({ seed, leaseDays: 365 });
        const [first] = await licensesOf(i.installationId);
        // The issuer clamped valid_until: the licence is shorter than the lease.
        expect(first.validUntil.getTime() - first.issuedAt.getTime()).toBeLessThan(90 * DAY);
        for (let n = 0; n < 4; n++) expect((await getLicense(i).expect(200)).body.payload.revision).toBe(1);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
      });

      it('once less than half of the licence span is left (30 of 80 days) a new revision is issued', async () => {
        const seed = await seedSubscription(db, { now: new Date(), leaseDays: 80, graceDays: 10 });
        const i = await inst({ seed, leaseDays: 80, remainingDays: 30 });
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
        expect((await getLicense(i).expect(200)).body.payload.revision).toBe(2);
        expect(await licensesOf(i.installationId)).toHaveLength(2);
      });
    });

    it('if the refresh fails, the last licence is still returned with 200 and X-License-Refresh-Error', async () => {
      const i = await inst({ remainingDays: 10 });
      // No usable signing key: issuing throws a DomainError (503 no_signing_key).
      await db.update(schema.signingKey).set({ status: 'retired' });
      const res = await getLicense(i).expect(200);
      expect(res.body.payload.revision).toBe(1);
      expect(res.headers['x-license-refresh-error']).toBe('no_signing_key');
      expect(await licensesOf(i.installationId)).toHaveLength(1);
    });

    it('a failed refresh is not retried for that installation within a minute; after it, and after a success, it is', async () => {
      const i = await inst({ remainingDays: 10 });
      const other = await inst({ remainingDays: 10 });
      const service = app.get(InstallationApiService);
      const row = { id: i.installationId } as InstallationRow;
      const tx = jest.spyOn(app.get<Db>(DB), 'transaction');
      let t = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => t);
      try {
        await db.update(schema.signingKey).set({ status: 'retired' });
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(1);

        // One installation's failure does not hold back another's attempt.
        expect((await service.currentLicense({ id: other.installationId } as InstallationRow)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(2);
        tx.mockClear();

        t += 59_999;
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(0); // held back

        t += 1; // exactly 60 s: retried
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(1);

        // A status change is never held back by the lease backoff: the suspension is attempted at once.
        await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, i.subscriptionId));
        await keys.rotate(SYSTEM_ACTOR); // itself uses db.transaction
        const before = tx.mock.calls.length;
        const suspended = await service.currentLicense(row);
        expect(suspended.refreshError).toBeUndefined();
        expect(suspended.envelope.payload.subscription_status).toBe('suspended');
        expect(tx).toHaveBeenCalledTimes(before + 1);
        expect((service as unknown as { failedAt: Map<string, unknown> }).failedAt.has(i.installationId)).toBe(false);
      } finally {
        jest.restoreAllMocks();
      }
    });

    // Boundaries 0/1 for a status refresh that does NOT lock (past_due: the licence still says active): the
    // first failure is always retried, the second in a row opens the 60 s pause, a new status ends it.
    // Mutations this kills: pausing after one failure (call 2 would be held), never pausing (call 3 would
    // open a transaction), ignoring the status in the key (the suspend would be held).
    it('a non-locking status refresh that keeps failing is paused for a minute only after its second failure, and a new status ends the pause', async () => {
      const i = await inst({ remainingDays: 20 });
      const service = app.get(InstallationApiService);
      const row = { id: i.installationId } as InstallationRow;
      const tx = jest.spyOn(app.get<Db>(DB), 'transaction');
      let t = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => t);
      const setStatus = (status: string) => db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, i.subscriptionId));
      try {
        await db.update(schema.signingKey).set({ status: 'retired' });
        await setStatus('past_due');
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(1);

        t += 1; // the first failure is always retried
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(2);

        t += 1; // second failure in a row: held, same licence and code come back at once
        const held = await service.currentLicense(row);
        expect(held.refreshError).toBe('no_signing_key');
        expect(held.revision).toBe(1);
        expect(tx).toHaveBeenCalledTimes(2);
        t += 59_998; // 59 999 ms after the last attempt
        await service.currentLicense(row);
        expect(tx).toHaveBeenCalledTimes(2);

        t += 1; // exactly 60 s: retried
        await service.currentLicense(row);
        expect(tx).toHaveBeenCalledTimes(3);

        // A different subscription status is a new situation: attempted at once, inside the pause.
        await setStatus('cancelled');
        await service.currentLicense(row);
        expect(tx).toHaveBeenCalledTimes(4);

        // A success clears everything: with a key again, the lapsed licence is issued.
        await keys.rotate(SYSTEM_ACTOR);
        t += 1;
        const issued = await service.currentLicense(row);
        expect(issued.refreshError).toBeUndefined();
        expect(issued.envelope.payload.subscription_status).toBe('cancelled');
        expect((service as unknown as { failedAt: Map<string, unknown> }).failedAt.has(i.installationId)).toBe(false);
      } finally {
        jest.restoreAllMocks();
      }
    });

    // A refresh whose outcome is a lock is never paused. Entry 1: two failures, the key comes back inside
    // the minute, the next GET must lock at once. Entry 2: two failures, reactivation (nothing due, memory
    // cleared), a new suspend inside the minute is attempted, not held by the old entry.
    it('a suspend is never held back: not after repeated failures, not after a reactivation in between', async () => {
      // Freshly issued: an old licence would be due for the hourly re-sign after the reactivation, which is
      // not what this test is about (the suspend itself is never held back either way: reason 'status', locks).
      const i = await inst();
      const service = app.get(InstallationApiService);
      const row = { id: i.installationId } as InstallationRow;
      const tx = jest.spyOn(app.get<Db>(DB), 'transaction');
      let t = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => t);
      const setStatus = (status: string) => db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, i.subscriptionId));
      try {
        await db.update(schema.signingKey).set({ status: 'retired' });
        await setStatus('suspended');
        for (let n = 1; n <= 3; n++) {
          t += 1;
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(tx).toHaveBeenCalledTimes(n); // every call attempts, none is held
        }

        // Entry 2 first: reactivated while the old licence still says active, so nothing is due.
        await setStatus('active');
        t += 1;
        expect((await service.currentLicense(row)).refreshError).toBeUndefined();
        expect(tx).toHaveBeenCalledTimes(3);
        expect((service as unknown as { failedAt: Map<string, unknown> }).failedAt.has(i.installationId)).toBe(false);
        await setStatus('suspended');
        t += 1;
        expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
        expect(tx).toHaveBeenCalledTimes(4); // attempted inside the minute
        t += 1;
        await service.currentLicense(row);
        expect(tx).toHaveBeenCalledTimes(5);

        // Entry 1: the cause goes away inside the minute; the very next call locks.
        await keys.rotate(SYSTEM_ACTOR);
        t += 1;
        const locked = await service.currentLicense(row);
        expect(locked.refreshError).toBeUndefined();
        expect(locked.envelope.payload.subscription_status).toBe('suspended');
      } finally {
        jest.restoreAllMocks();
      }
    });

    describe('pause rules (review r2)', () => {
      type Memory = { failedAt: Map<string, { reason: string; repeats: number }> };
      const memoryOf = (service: InstallationApiService) => (service as unknown as Memory).failedAt;
      // Retires only the signing keys that are active now and gives them back (when no other key became active
      // meanwhile) in `restore`, so the test does not depend on the order of the files or on resetDb.
      const setup = async (remainingDays: number) => {
        const i = await inst({ remainingDays });
        const service = app.get(InstallationApiService);
        const row = { id: i.installationId } as InstallationRow;
        const tx = jest.spyOn(app.get<Db>(DB), 'transaction');
        let t = Date.now();
        jest.spyOn(Date, 'now').mockImplementation(() => t);
        const setStatus = (status: string) => db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, i.subscriptionId));
        const retired = (await db.select({ id: schema.signingKey.id }).from(schema.signingKey).where(eq(schema.signingKey.status, 'active'))).map((k) => k.id);
        if (retired.length > 0) await db.update(schema.signingKey).set({ status: 'retired' }).where(inArray(schema.signingKey.id, retired));
        const restore = async () => {
          const active = await db.select({ id: schema.signingKey.id }).from(schema.signingKey).where(eq(schema.signingKey.status, 'active'));
          if (active.length === 0 && retired.length > 0) await db.update(schema.signingKey).set({ status: 'active' }).where(inArray(schema.signingKey.id, retired));
        };
        restores.push(restore);
        return { i, service, row, tx, setStatus, restore, tick: (ms = 1) => { t += ms; } };
      };
      const restores: Array<() => Promise<void>> = [];
      afterEach(async () => {
        for (const r of restores.splice(0)) await r();
      });

      // These two go through the real route (POST /v1/heartbeat), so they fail if heartbeat() stops passing
      // statusOnly or stops calling ensureCurrent. Lease due (10 of 30 days left) and the keys healthy: the
      // heartbeat must NOT renew the lease (mutation: statusOnly false would mint revision 2) but MUST renew a
      // status change (mutation: no ensureCurrent call would leave revision 1).
      it('POST /v1/heartbeat renews a changed status but never a due lease', async () => {
        const i = await inst({ remainingDays: 10 });
        await db.update(schema.product).set({ defaultExpiryMode: 'hard_lock' }).where(eq(schema.product.id, i.seed.productId));
        await heartbeat(i, { version: '1.0.0' }).expect(200);
        expect(await licensesOf(i.installationId)).toHaveLength(1);
        await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, i.subscriptionId));
        const res = await heartbeat(i, { version: '1.0.1', seq: 5 }).expect(200);
        expect(res.body.latestRevision).toBe(2);
        const rows = await licensesOf(i.installationId);
        expect(rows).toHaveLength(2);
        // The new revision really locks: status copied, no rights.
        const payload = (rows[1].envelope as { payload: { subscription_status: string; modules: string[]; limits: object } }).payload;
        expect(payload.subscription_status).toBe('suspended');
        expect(payload.modules).toEqual([]);
        expect(payload.limits).toEqual({});
      });

      // The heartbeat never sees a due lease, so "nothing due" must not wipe the memory of a failed lease refresh.
      // Mutation: delete the entry whenever nothing is due: the entry would be gone after the beat.
      it('a heartbeat does not cancel the pause of a failed lease refresh', async () => {
        const { i, service, row, tx, tick, restore } = await setup(10);
        try {
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(memoryOf(service).get(i.installationId)?.reason).toBe('lease');
          tick();
          await heartbeat(i, { version: '1.0.0' }).expect(200);
          expect(memoryOf(service).get(i.installationId)?.reason).toBe('lease');
          const before = tx.mock.calls.length;
          tick();
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(tx.mock.calls.length).toBe(before); // still held
        } finally {
          jest.restoreAllMocks();
          await restore();
        }
      });

      // `!statusOnly || failed?.reason === 'status'`: the second half is what lets a heartbeat clear a failed STATUS
      // entry once nothing is due. Mutation: replace it with `!statusOnly` and the entry survives the heartbeat.
      it('a heartbeat clears a failed status refresh once nothing is due any more', async () => {
        const { i, service, row, setStatus, tick, restore } = await setup(20);
        try {
          await setStatus('past_due');
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(memoryOf(service).get(i.installationId)?.reason).toBe('status');
          await setStatus('active'); // the stored licence says active again: nothing due
          tick();
          await heartbeat(i, { version: '1.0.0' }).expect(200);
          expect(memoryOf(service).has(i.installationId)).toBe(false);
        } finally {
          jest.restoreAllMocks();
          await restore();
        }
      });

      // Grace boundary of `locks` (default grace 7 d, here 10 d). Mutations: deleting `graceDays * DAY_MS` makes
      // the in-grace row lock (3 attempts); deleting the safe_mode exception makes the safe_mode row lock.
      // locks: attempted on every call (3 transactions); not locks: paused after the second failure (2).
      it.each([
        ['period ended 5 days ago, grace 10: inside grace', 5, 'hard_lock', 2],
        // Between the default grace (7) and the configured one (10): only the product's own grace keeps it open.
        ['period ended 8 days ago, grace 10: inside grace (the default 7 would lock)', 8, 'hard_lock', 2],
        ['period ended 15 days ago, grace 10: past grace', 15, 'hard_lock', 3],
        ['period ended 100 days ago, safe_mode keeps its rights', 100, 'safe_mode', 2],
      ])('past_due, %s', async (_label, endedDaysAgo, mode, attempts) => {
        const { i, service, row, tx, setStatus, tick, restore } = await setup(20);
        try {
          await db.update(schema.product).set({ defaultExpiryMode: mode, graceDays: 10 }).where(eq(schema.product.id, i.seed.productId));
          await db.update(schema.subscription)
            .set({ currentPeriodStart: new Date(Date.now() - (endedDaysAgo + 30) * DAY), currentPeriodEnd: new Date(Date.now() - endedDaysAgo * DAY) })
            .where(eq(schema.subscription.id, i.subscriptionId));
          await setStatus('past_due');
          for (let n = 0; n < 3; n++) {
            expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
            tick();
          }
          expect(tx).toHaveBeenCalledTimes(attempts);
        } finally {
          jest.restoreAllMocks();
          await restore();
        }
      });

      // reason 'lease' AND locks: the licence was issued 60 days ago and ran out 30 days ago, the paid period ended
      // 20 days ago, grace is 7. The subscription is active like the stored licence, so the reason is the lease.
      // The renewal takes access away (past grace, not safe_mode), so it is attempted on every call: 3 calls, 3
      // transactions. Mutation: the old `reason === 'lease' || (!locks && ...)` pauses it after the first failure (1).
      it('a lease refresh that locks (past grace) is never paused either', async () => {
        const { i, service, row, tx, tick } = await setup(-30);
        await db.update(schema.product).set({ defaultExpiryMode: 'hard_lock', graceDays: 7 }).where(eq(schema.product.id, i.seed.productId));
        await db.update(schema.subscription)
          .set({ currentPeriodStart: new Date(Date.now() - 50 * DAY), currentPeriodEnd: new Date(Date.now() - 20 * DAY) })
          .where(eq(schema.subscription.id, i.subscriptionId));
        for (let n = 1; n <= 3; n++) {
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(tx).toHaveBeenCalledTimes(n);
          expect(memoryOf(service).get(i.installationId)?.reason).toBe('lease');
          tick();
        }
      });

      // The epoch is taken BEFORE the attempt. A rotation that lands while the attempt runs belongs to the next
      // call: the entry carries the old epoch, so the next call is not held and the count starts again. Mutation:
      // read the epoch when the failure is recorded (after the await): calls 2 and 3 would count as 1 and 2 and
      // call 3 would be held (2 attempts instead of 3).
      it('a rotation during a failing attempt does not make the next failures count as repeats', async () => {
        const { service, row, setStatus, tick } = await setup(20);
        await setStatus('past_due');
        let calls = 0;
        const refresh = jest.spyOn(service as unknown as { refresh: () => Promise<unknown> }, 'refresh').mockImplementation(async () => {
          calls++;
          if (calls === 1) await keys.rotate(SYSTEM_ACTOR);
          throw new DomainError('no_signing_key', 'no key', 503);
        });
        for (let n = 1; n <= 3; n++) {
          expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
          expect(refresh).toHaveBeenCalledTimes(n);
          tick();
        }
        await service.currentLicense(row);
        expect(refresh).toHaveBeenCalledTimes(3); // and now it is held
      });

      // The repeat count belongs to one key epoch: two failures, a rotation, then a failure with the new epoch counts
      // as the FIRST one (retried next call), not the third. Mutation: drop `prev.epoch === epoch` from markFailed.
      it('the repeat count restarts after a rotation', () => {
        const service = app.get(InstallationApiService) as unknown as { markFailed: (id: string, code: string, reason: 'status' | 'lease', subStatus: string, epoch?: number) => void; failedAt: Map<string, { repeats: number }> };
        service.failedAt.clear();
        service.markFailed('e', 'no_signing_key', 'status', 'past_due', 1);
        service.markFailed('e', 'no_signing_key', 'status', 'past_due', 1);
        expect(service.failedAt.get('e')?.repeats).toBe(2);
        service.markFailed('e', 'no_signing_key', 'status', 'past_due', 2);
        expect(service.failedAt.get('e')?.repeats).toBe(1);
      });

      // Mutations: dropping `failed.subStatus === subStatus` from the hold, or `prev.subStatus` from markFailed,
      // lets the trial call below be held, or the second trial call be held after one failure.
      it('past_due fails twice, then the status becomes trial inside the minute: the call attempts; trial gets its own first retry', async () => {
        const { service, row, tx, setStatus, tick } = await setup(20);
        try {
          await setStatus('past_due');
          await service.currentLicense(row); tick();
          await service.currentLicense(row); tick();
          expect(tx).toHaveBeenCalledTimes(2);
          await service.currentLicense(row);
          expect(tx).toHaveBeenCalledTimes(2); // past_due is paused now
          await setStatus('trial');
          tick();
          await service.currentLicense(row);
          expect(tx).toHaveBeenCalledTimes(3); // new status: attempted
          tick();
          await service.currentLicense(row);
          expect(tx).toHaveBeenCalledTimes(4); // first retry for trial, not held by past_due's count
          tick();
          await service.currentLicense(row);
          expect(tx).toHaveBeenCalledTimes(4); // and now held
        } finally {
          jest.restoreAllMocks();
        }
      });

      // A new signing key is what ends a no_signing_key failure. Mutation: drop `failed.epoch === epoch` and the
      // call after the rotation is held for up to a minute.
      it('a rotation ends the pause of a non-locking status refresh', async () => {
        const { service, row, tx, setStatus, tick } = await setup(20);
        try {
          await setStatus('past_due');
          await service.currentLicense(row); tick();
          await service.currentLicense(row); tick();
          await service.currentLicense(row);
          expect(tx).toHaveBeenCalledTimes(2);
          await keys.rotate(SYSTEM_ACTOR);
          tick();
          const res = await service.currentLicense(row);
          expect(res.refreshError).toBeUndefined();
          expect(res.envelope.payload.subscription_status).toBe('past_due');
        } finally {
          jest.restoreAllMocks();
        }
      });

      // issueLicense gives a subscription past its grace (non safe_mode) no modules, so even a "past_due" status
      // refresh can take access away; it must never be paused. The last assertion shows that it really does.
      it('a past_due subscription past its grace locks access and is never paused', async () => {
        const { i, service, row, tx, setStatus, tick } = await setup(20);
        try {
          await db.update(schema.product).set({ defaultExpiryMode: 'hard_lock' }).where(eq(schema.product.id, i.seed.productId));
          await db.update(schema.subscription).set({ currentPeriodStart: new Date(Date.now() - 130 * DAY), currentPeriodEnd: new Date(Date.now() - 100 * DAY) }).where(eq(schema.subscription.id, i.subscriptionId));
          await setStatus('past_due');
          for (let n = 1; n <= 3; n++) {
            expect((await service.currentLicense(row)).refreshError).toBe('no_signing_key');
            expect(tx).toHaveBeenCalledTimes(n);
            tick();
          }
          await keys.rotate(SYSTEM_ACTOR);
          tick();
          const res = await service.currentLicense(row);
          expect(res.refreshError).toBeUndefined();
          expect(res.envelope.payload.modules).toEqual([]);
        } finally {
          jest.restoreAllMocks();
        }
      });
    });

    describe('failure memory', () => {
      type Memory = { failedAt: Map<string, { repeats: number }>; markFailed: (id: string, code: string, reason: 'status' | 'lease', subStatus: string) => void };
      // The app is shared by the whole file: start from an empty map, whatever earlier tests left in it.
      const memory = () => {
        const service = app.get(InstallationApiService) as unknown as Memory;
        service.failedAt.clear();
        return service;
      };

      it('a failure counts as "in a row" only within five minutes of the previous one', () => {
        const service = memory();
        let t = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => t);
        try {
          service.markFailed('a', 'no_signing_key', 'status', 'past_due');
          t += 299_999;
          service.markFailed('a', 'no_signing_key', 'status', 'past_due');
          expect(service.failedAt.get('a')?.repeats).toBe(2);
          t += 300_000;
          service.markFailed('a', 'no_signing_key', 'status', 'past_due');
          expect(service.failedAt.get('a')?.repeats).toBe(1);
        } finally {
          jest.restoreAllMocks();
        }
      });

      it('a different error code does not count as a repeat', () => {
        const service = memory();
        service.markFailed('c', 'no_signing_key', 'status', 'past_due');
        service.markFailed('c', 'other_code', 'status', 'past_due');
        expect(service.failedAt.get('c')?.repeats).toBe(1);
      });

      // Kills removing the sweep of expired entries: without it a full map is cleared whole and the 5 000
      // fresh entries below would be lost with the old ones.
      it('stays bounded, and a full map drops only the expired entries', () => {
        const service = memory();
        let t = 1_000_000;
        jest.spyOn(Date, 'now').mockImplementation(() => t);
        try {
          for (let n = 0; n < 5_000; n++) service.markFailed(`old-${n}`, 'no_signing_key', 'lease', 'active');
          t += 60_000;
          for (let n = 0; n < 5_000; n++) service.markFailed(`new-${n}`, 'no_signing_key', 'lease', 'active');
          expect(service.failedAt.size).toBe(10_000);
          service.markFailed('one-more', 'no_signing_key', 'lease', 'active');
          expect(service.failedAt.size).toBe(5_001);
          expect(service.failedAt.has('old-0')).toBe(false);
          expect(service.failedAt.has('new-0')).toBe(true);
        } finally {
          jest.restoreAllMocks();
        }
      });
    });

    it.each([
      ['a revision conflict', new DomainError('license_revision_conflict', 'conflict', 409), 'license_revision_conflict'],
      ['an unexpected error', new Error('db down'), undefined],
    ] as const)('%s is not remembered: the next call tries again', async (_label, failure, header) => {
      const i = await inst({ remainingDays: 10 });
      const service = app.get(InstallationApiService);
      const row = { id: i.installationId } as InstallationRow;
      const refresh = jest.spyOn(service as unknown as { refresh: () => Promise<unknown> }, 'refresh').mockRejectedValue(failure);
      for (let n = 1; n <= 2; n++) {
        if (header) expect((await service.currentLicense(row)).refreshError).toBe(header);
        else await expect(service.currentLicense(row)).rejects.toThrow('db down');
        expect(refresh).toHaveBeenCalledTimes(n);
      }
      expect((service as unknown as { failedAt: Map<string, unknown> }).failedAt.has(i.installationId)).toBe(false);
    });

    it('if the stored rights no longer compute, the refresh error carries that code', async () => {
      const i = await inst({ remainingDays: 10 });
      await db.update(schema.plan).set({ modules: ['ghost_module'] }).where(eq(schema.plan.id, i.seed.planId));
      const res = await getLicense(i).expect(200);
      expect(res.body.payload.revision).toBe(1);
      expect(res.headers['x-license-refresh-error']).toMatch(/^[a-z_]+$/);
    });

    it('two parallel requests at the refresh threshold produce exactly one new revision (repeated)', async () => {
      for (let round = 0; round < 4; round++) {
        await resetDb(db);
        await keys.rotate(SYSTEM_ACTOR);
        const i = await inst({ remainingDays: 10 });
        const results = await Promise.all([getLicense(i), getLicense(i), getLicense(i)]);
        expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
        expect(results.map((r) => r.body.payload.revision)).toEqual([2, 2, 2]);
        expect((await licensesOf(i.installationId)).map((r) => r.revision)).toEqual([1, 2]);
      }
    });

    it("never returns another installation's licence", async () => {
      const a = await inst();
      const b = await inst({ remainingDays: 3 });
      const res = await getLicense(a).expect(200);
      expect(res.body.payload.installation_id).toBe(a.installationId);
    });

    describe('If-None-Match', () => {
      it('the current revision is 304 with no body and the ETag', async () => {
        const i = await inst();
        const res = await getLicense(i, {}, { 'If-None-Match': '"1"' });
        expect(res.status).toBe(304);
        expect(res.text).toBe('');
        expect(res.headers.etag).toBe('"1"');
      });

      it('another revision is a full 200', async () => {
        const i = await inst();
        const res = await getLicense(i, {}, { 'If-None-Match': '"0"' });
        expect(res.status).toBe(200);
        expect(res.body.payload.revision).toBe(1);
      });

      it('the comparison happens AFTER a refresh: the old revision gets the new licence, not a 304', async () => {
        const i = await inst({ remainingDays: 10 });
        const res = await getLicense(i, {}, { 'If-None-Match': '"1"' });
        expect(res.status).toBe(200);
        expect(res.body.payload.revision).toBe(2);
        expect((await getLicense(i, {}, { 'If-None-Match': '"2"' })).status).toBe(304);
      });

      it('accepts a weak validator and a list containing the current one', async () => {
        const i = await inst();
        expect((await getLicense(i, {}, { 'If-None-Match': 'W/"1"' })).status).toBe(304);
        expect((await getLicense(i, {}, { 'If-None-Match': '"7", "1"' })).status).toBe(304);
      });

      it('a 304 still needs a valid signature', async () => {
        const i = await inst();
        const res = await getLicense(i, { signWith: generateSigningKeyPair().privateKeyPem }, { 'If-None-Match': '"1"' });
        expect(res.status).toBe(401);
      });
    });
  });

  describe('POST /v1/heartbeat', () => {
    it('records the version and time, and answers with serverTime and the latest revision', async () => {
      const i = await inst();
      const before = Date.now();
      const res = await heartbeat(i, { version: '2.4.1' }).expect(200);
      expect(res.body.latestRevision).toBe(1);
      expect(Math.abs(Date.parse(res.body.serverTime) - Date.now())).toBeLessThan(10_000);
      expect(res.body.serverTime).toMatch(/Z$/);
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.version).toBe('2.4.1');
      expect(row.lastHeartbeatAt!.getTime()).toBeGreaterThanOrEqual(before - 2000);
    });

    it('latestRevision is null when there is no licence', async () => {
      const i = await inst({ withLicense: false });
      const res = await heartbeat(i, { version: '1' }).expect(200);
      expect(res.body.latestRevision).toBeNull();
    });

    it('a heartbeat touches only its own installation', async () => {
      const a = await inst();
      const b = await inst();
      await heartbeat(a, { version: '9.9.9' }).expect(200);
      const [rowB] = await db.select().from(schema.installation).where(eq(schema.installation.id, b.installationId));
      expect(rowB.version).toBeNull();
      expect(rowB.lastHeartbeatAt).toBeNull();
    });

    it('the signature covers the raw body: a body different from the signed one is 401 and writes nothing', async () => {
      const i = await inst();
      unauthenticated(await heartbeat(i, { version: 'evil' }, { signedBody: JSON.stringify({ version: 'good' }) }));
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.version).toBeNull();
    });

    it('the body is hashed as sent: extra whitespace is part of what is signed', async () => {
      const i = await inst();
      await call(i, { method: 'POST', path: '/v1/heartbeat', body: '{ "version" :  "1.0" }' }).expect(200);
    });

    it.each([
      ['unknown field', { version: '1', extra: 1 }, 'unknown_field'],
      ['missing version', {}, undefined],
      ['version not a string', { version: 3 }, undefined],
      ['empty version', { version: '  ' }, undefined],
      ['version over 64 chars', { version: 'v'.repeat(65) }, undefined],
    ])('validation: %s is 422 and nothing is written', async (_label, body, code) => {
      const i = await inst();
      const res = await heartbeat(i, body);
      expect(res.status).toBe(422);
      if (code) expect(res.body.code).toBe(code);
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.version).toBeNull();
    });

    it('a version of exactly 64 characters is accepted', async () => {
      const i = await inst();
      await heartbeat(i, { version: 'v'.repeat(64) }).expect(200);
    });
  });

  it('only revoked/pending installations are refused while an active one on the same subscription still works', async () => {
    const seed = await (await import('./license-fixtures')).seedSubscription(db, { now: new Date() });
    const live = await inst({ seed });
    const revoked = await inst({ seed, installationStatus: 'revoked' });
    await getLicense(live).expect(200);
    expect((await getLicense(revoked)).status).toBe(403);
    expect(await db.select().from(schema.installation).where(and(eq(schema.installation.subscriptionId, seed.subscriptionId)))).toHaveLength(2);
  });
});
