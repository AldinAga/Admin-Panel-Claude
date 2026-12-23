import { INestApplication, Logger } from '@nestjs/common';
import { EMPTY_MEMORY, evaluateLicense } from '@platform/licensing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashCode, newActivationCode } from '../src/installations/activation-code';
import { issueLicense } from '../src/licenses/license-issuer';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation } from './installation-fixtures';
import { publishedKeySet, seedSubscription } from './license-fixtures';
import { InstallationsReadService } from '../src/installations/installations-read.service';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const ROLES = ['owner', 'sales', 'support', 'finance', 'readonly'];

describe('GET /admin/v1/installations (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'inst-read-keys-e2e-'));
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
    cache.clear();
    H = await auth();
  });

  // Resolved before a request is built: supertest binds its server on creation,
  // so awaiting between http().get() and .set() leaves it closed.
  const cache = new Map<string, { Authorization: string }>();
  let H: { Authorization: string };
  async function auth(role = 'readonly') {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }

  // Two clients, one installation each; A's is created first.
  async function twoClients() {
    const a = await activatedInstallation(db, keys);
    const b = await activatedInstallation(db, keys);
    return { a, b };
  }

  it('requires a session', async () => {
    await http().get('/admin/v1/installations').expect(401);
  });

  it.each(ROLES)('role %s may read the list and the detail (installation.read is seeded for all five)', async (role) => {
    const { a } = await twoClients();
    const h = await auth(role);
    await http().get('/admin/v1/installations').set(h).expect(200);
    await http().get(`/admin/v1/installations/${a.installationId}`).set(h).expect(200);
  });

  it('lists newest first with client, product and latest licence, in one page shape', async () => {
    const { a, b } = await twoClients();
    const res = await http().get('/admin/v1/installations').set(H).expect(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([b.installationId, a.installationId]);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.items[1]).toMatchObject({
      id: a.installationId,
      subscriptionId: a.subscriptionId,
      clientId: a.seed.clientId,
      clientName: 'Klijent',
      productKey: a.seed.productKey,
      kind: 'on_prem',
      name: 'Lokal',
      status: 'active',
      version: null,
      releaseChannel: 'stable',
      lastHeartbeatAt: null,
      latestRevision: 1,
    });
    expect(typeof res.body.items[1].latestValidUntil).toBe('string');
    expect(res.body.items[1]).not.toHaveProperty('publicKey');
  });

  // Review I3: the list carries the server's verdict (D1), so the dashboard list never disagrees with the banner.
  it('flags silent with the shared rule: stale on-prem yes; hosted, just-activated and fresh no', async () => {
    const stale = await activatedInstallation(db, keys);
    await db.update(schema.installation).set({ lastHeartbeatAt: new Date(Date.now() - 31 * 60_000) }).where(eq(schema.installation.id, stale.installationId));
    const fresh = await activatedInstallation(db, keys);
    await db.update(schema.installation).set({ lastHeartbeatAt: new Date(Date.now() - 2 * 60_000) }).where(eq(schema.installation.id, fresh.installationId));
    // Created 3 days ago, activated (first licence) just now, no heartbeat yet.
    const justActivated = await activatedInstallation(db, keys);
    await db.update(schema.installation).set({ createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(schema.installation.id, justActivated.installationId));
    const hosted = await activatedInstallation(db, keys, { withLicense: false });
    await db.update(schema.installation).set({ kind: 'hosted', lastHeartbeatAt: null, createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(schema.installation.id, hosted.installationId));
    const res = await http().get('/admin/v1/installations').set(H).expect(200);
    const silent = Object.fromEntries(res.body.items.map((i: { id: string; silent: boolean }) => [i.id, i.silent]));
    expect(silent).toEqual({ [stale.installationId]: true, [fresh.installationId]: false, [justActivated.installationId]: false, [hosted.installationId]: false });
  });

  it('latestRevision follows the newest licence and is null when there is none', async () => {
    const a = await activatedInstallation(db, keys);
    await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date()));
    const bare = await activatedInstallation(db, keys, { withLicense: false });
    const res = await http().get('/admin/v1/installations').set(H).expect(200);
    const byId = Object.fromEntries(res.body.items.map((i: { id: string }) => [i.id, i]));
    expect(byId[a.installationId].latestRevision).toBe(2);
    expect(byId[bare.installationId]).toMatchObject({ latestRevision: null, latestValidUntil: null });
  });

  it('filters by clientId: only that client\'s installations', async () => {
    const { a, b } = await twoClients();
    const res = await http().get(`/admin/v1/installations?clientId=${a.seed.clientId}`).set(H).expect(200);
    expect(res.body.items.map((i: { id: string }) => i.id)).toEqual([a.installationId]);
    const other = await http().get(`/admin/v1/installations?clientId=${b.seed.clientId}`).set(H).expect(200);
    expect(other.body.items.map((i: { id: string }) => i.id)).toEqual([b.installationId]);
  });

  it('clientId A + subscriptionId of client B is an AND: empty list, not B\'s installation', async () => {
    const { a, b } = await twoClients();
    const res = await http()
      .get(`/admin/v1/installations?clientId=${a.seed.clientId}&subscriptionId=${b.subscriptionId}`)
      .set(H)
      .expect(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.nextCursor).toBeNull();
  });

  it('filters by subscriptionId, productId and status', async () => {
    const { a, b } = await twoClients();
    const h = await auth();
    const bySub = await http().get(`/admin/v1/installations?subscriptionId=${b.subscriptionId}`).set(h).expect(200);
    expect(bySub.body.items.map((i: { id: string }) => i.id)).toEqual([b.installationId]);
    const byProduct = await http().get(`/admin/v1/installations?productId=${a.seed.productId}`).set(h).expect(200);
    expect(byProduct.body.items.map((i: { id: string }) => i.id)).toEqual([a.installationId]);
    const pending = await seedSubscription(db, { now: new Date() });
    const [p] = await db
      .insert(schema.installation)
      .values({ subscriptionId: pending.subscriptionId, kind: 'hosted', name: 'Nova', status: 'pending' })
      .returning();
    const byStatus = await http().get('/admin/v1/installations?status=pending').set(h).expect(200);
    expect(byStatus.body.items.map((i: { id: string }) => i.id)).toEqual([p.id]);
  });

  it.each(['clientId', 'subscriptionId', 'productId'])('%s that is not a uuid is 400 validation_error', async (name) => {
    const res = await http().get(`/admin/v1/installations?${name}=nije-uuid`).set(H).expect(400);
    expect(res.body.code).toBe('validation_error');
  });

  it('status accepts only pending|active|revoked', async () => {
    const h = await auth();
    for (const ok of ['pending', 'active', 'revoked']) {
      await http().get(`/admin/v1/installations?status=${ok}`).set(h).expect(200);
    }
    for (const bad of ['suspended', 'ACTIVE', 'archived']) {
      const res = await http().get(`/admin/v1/installations?status=${bad}`).set(h).expect(400);
      expect(res.body.code).toBe('validation_error');
    }
  });

  it('pages with the keyset cursor without repeating or skipping rows', async () => {
    const made = [];
    for (let n = 0; n < 3; n++) made.push(await activatedInstallation(db, keys, { withLicense: false }));
    const h = await auth();
    const first = await http().get('/admin/v1/installations?limit=2').set(h).expect(200);
    expect(first.body.items).toHaveLength(2);
    expect(first.body.nextCursor).not.toBeNull();
    const second = await http()
      .get(`/admin/v1/installations?limit=2&cursor=${first.body.nextCursor}`)
      .set(h)
      .expect(200);
    const ids = [...first.body.items, ...second.body.items].map((i: { id: string }) => i.id);
    expect(ids).toEqual(made.map((m) => m.installationId).reverse());
    expect(second.body.nextCursor).toBeNull();
  });

  describe('detail', () => {
    it('returns licences newest revision first, from the stored payload, with camelCase fields', async () => {
      const a = await activatedInstallation(db, keys);
      await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date()));
      const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
      expect(res.body.id).toBe(a.installationId);
      expect(res.body.publicKey).toBe(a.publicKey);
      expect(res.body.licenses.map((l: { revision: number }) => l.revision)).toEqual([2, 1]);
      expect(res.body.latestRevision).toBe(2);
      const [newest] = res.body.licenses;
      expect(newest).toEqual({
        revision: 2,
        issuedAt: expect.any(String),
        validUntil: expect.any(String),
        keyId: expect.any(String),
        resigned: 0,
        lastSignedAt: expect.any(String),
        subscriptionStatus: 'active',
        modules: expect.arrayContaining(['pos', 'kds']),
        limits: expect.objectContaining({ sms: expect.anything() }),
        expiryMode: 'hard_lock',
      });
      const [row] = await db.select().from(schema.license).where(
        and(
          eq(schema.license.installationId, a.installationId),
          eq(schema.license.revision, 2),
        ),
      );
      expect(newest.keyId).toBe(row.keyId);
    });

    it('caps the licence list at 50', async () => {
      const a = await activatedInstallation(db, keys);
      for (let n = 0; n < 51; n++) await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date()));
      const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
      expect(res.body.licenses).toHaveLength(50);
      expect(res.body.licenses[0].revision).toBe(52);
    });

    // Hourly re-signs (same rights and term, new issued_at) are counted, not listed: 55 of them between two real
    // changes must not push the older change out of the 50-entry list.
    it('lists rights changes only; hourly re-signs are folded into a counter', async () => {
      const a = await activatedInstallation(db, keys); // revision 1
      const [first] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
      for (let n = 0; n < 55; n++) await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date(), false, first.validUntil));
      await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date())); // a real renewal: longer valid_until
      const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
      expect(res.body.latestRevision).toBe(57);
      expect(res.body.licenses.map((l: { revision: number }) => l.revision)).toEqual([57, 1]);
      expect(res.body.licenses.map((l: { resigned: number }) => l.resigned)).toEqual([0, 55]);
      const rows = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId)).orderBy(schema.license.revision);
      expect(res.body.licenses[1].issuedAt).toBe(rows[0].issuedAt.toISOString());
      expect(res.body.licenses[1].lastSignedAt).toBe(rows[55].issuedAt.toISOString());
    });

    it('a changed status or module list is a change even without a new valid_until', async () => {
      const a = await activatedInstallation(db, keys);
      const [first] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
      await db.update(schema.subscription).set({ status: 'past_due' }).where(eq(schema.subscription.id, a.subscriptionId));
      await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date(), false, first.validUntil));
      const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
      expect(res.body.licenses.map((l: { revision: number }) => l.revision)).toEqual([2, 1]);
    });

    // One case per compared field: revision 2 differs from revision 1 in that field ALONE (it is a copy of
    // revision 1 with a later issued_at), so each must count as a change by itself. Mutation: dropping the field
    // from the comparison in installations-read.service.ts folds revision 2 into a re-sign and its case fails.
    describe('each field alone is a rights change; only issued_at is a re-sign', () => {
      type P = Record<string, unknown>;
      const second = async (mutate: (p: P) => void, keyId?: string) => {
        const a = await activatedInstallation(db, keys);
        const [first] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
        const payload = JSON.parse(JSON.stringify(first.payload)) as P;
        const issuedAt = new Date(first.issuedAt.getTime() + 3_600_000);
        payload.revision = 2;
        payload.issued_at = issuedAt.toISOString();
        mutate(payload);
        await db.insert(schema.license).values({
          id: randomUUID(), installationId: a.installationId, revision: 2, payload, envelope: first.envelope,
          keyId: keyId ?? first.keyId, issuedAt, validUntil: new Date(payload.valid_until as string),
        });
        const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
        return { res, first, payload };
      };
      const revisions = (res: request.Response) => res.body.licenses.map((l: { revision: number }) => l.revision);
      const day = (iso: unknown, n: number) => new Date(Date.parse(iso as string) + n * 86_400_000).toISOString();

      it.each<[string, (p: P) => void]>([
        ['modules', (p) => { p.modules = [...(p.modules as string[]), 'extra']; }],
        ['limits', (p) => { p.limits = { ...(p.limits as object), sms: 999_999 }; }],
        ['subscription_status', (p) => { p.subscription_status = 'past_due'; }],
        ['valid_until', (p) => { p.valid_until = day(p.valid_until, 1); }],
        ['grace_until', (p) => { p.grace_until = day(p.grace_until, 1); }],
        ['expiry_mode', (p) => { p.expiry_mode = p.expiry_mode === 'safe_mode' ? 'hard_lock' : 'safe_mode'; }],
      ])('%s', async (_name, mutate) => {
        const { res, payload } = await second(mutate);
        expect(revisions(res)).toEqual([2, 1]);
        expect(res.body.licenses.map((l: { resigned: number }) => l.resigned)).toEqual([0, 0]);
        expect(res.body.licenses[0].expiryMode).toBe(payload.expiry_mode);
      });

      it('key_id (a rotation) is a change, and the new key is shown', async () => {
        const a = await activatedInstallation(db, keys);
        const [first] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
        await keys.rotate(SYSTEM_ACTOR);
        await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date(), false, first.validUntil));
        const [, again] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId)).orderBy(schema.license.revision);
        expect(again.keyId).not.toBe(first.keyId);
        const res = await http().get(`/admin/v1/installations/${a.installationId}`).set(H).expect(200);
        expect(revisions(res)).toEqual([2, 1]);
        expect(res.body.licenses[0].keyId).toBe(again.keyId);
      });

      it('negative: only issued_at differs, so it is a re-sign (one entry, resigned 1)', async () => {
        const { res } = await second(() => undefined);
        expect(revisions(res)).toEqual([1]);
        expect(res.body.licenses[0].resigned).toBe(1);
      });
    });

    it('activationCodeActive is true only for an unused, unexpired code, and the code itself is never returned', async () => {
      const a = await activatedInstallation(db, keys);
      const h = await auth();
      const get = async () => (await http().get(`/admin/v1/installations/${a.installationId}`).set(h).expect(200)).body;
      expect((await get()).activationCodeActive).toBe(false);

      const code = newActivationCode();
      const hash = hashCode(code);
      const [row] = await db
        .insert(schema.activationCode)
        .values({ installationId: a.installationId, codeHash: hash, expiresAt: new Date(Date.now() + 3_600_000) })
        .returning();
      const live = await get();
      expect(live.activationCodeActive).toBe(true);
      const text = JSON.stringify(live);
      expect(text).not.toContain(code);
      expect(text).not.toContain(hash.toString('hex'));
      expect(text).not.toContain(hash.toString('base64'));

      await db.update(schema.activationCode).set({ usedAt: new Date() }).where(eq(schema.activationCode.id, row.id));
      expect((await get()).activationCodeActive).toBe(false);

      await db.insert(schema.activationCode).values({
        installationId: a.installationId,
        codeHash: hashCode(newActivationCode()),
        expiresAt: new Date(Date.now() - 1000),
      });
      expect((await get()).activationCodeActive).toBe(false);
    });

    it('unknown id is 404 installation_not_found (and so is a malformed one)', async () => {
      const h = await auth();
      for (const id of [randomUUID(), 'nije-uuid']) {
        const res = await http().get(`/admin/v1/installations/${id}`).set(h).expect(404);
        expect(res.body.code).toBe('installation_not_found');
      }
    });
  });

  it('exposes no hash, envelope or private key anywhere in list or detail', async () => {
    const a = await activatedInstallation(db, keys);
    await db.insert(schema.activationCode).values({
      installationId: a.installationId,
      codeHash: hashCode(newActivationCode()),
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    const h = await auth();
    const list = JSON.stringify((await http().get('/admin/v1/installations').set(h).expect(200)).body);
    const detail = JSON.stringify((await http().get(`/admin/v1/installations/${a.installationId}`).set(h).expect(200)).body);
    for (const text of [list, detail]) {
      for (const forbidden of ['code_hash', 'codeHash', 'envelope', 'signature', 'PRIVATE KEY', 'private']) {
        expect(text).not.toContain(forbidden);
      }
      expect(text).not.toContain(a.privateKeyPem.slice(30, 60));
    }
    expect(list).not.toContain('publicKey');
  });

  // The licence verdict is the verifier's rule applied to the newest stored licence (licence-state.ts). Time is moved
  // through the subscription period like the state matrix does; the boundary test fixes the clock itself.
  // Mutations (each makes the named case fail): drop the revoked branch -> "revoked"; drop the subscription_status
  // branches -> both "suspended" cases; `<` for `<=` on valid_until or grace_until -> "boundaries"; drop the
  // expiry_mode branch -> "expired (safe_mode)" or "locked (hard_lock)"; read the oldest instead of the newest
  // revision -> "uses the newest revision"; skip the filter -> "filters by licenceState".
  describe('licence state', () => {
    type Case = { name: string; status: string; endInDays: number; expiryMode?: string; installationStatus?: string; state: string; verdict: string };
    const CASES: Case[] = [
      { name: 'valid', status: 'active', endInDays: 30, state: 'valid', verdict: 'VALID' },
      { name: 'grace', status: 'active', endInDays: -3, state: 'grace', verdict: 'GRACE' },
      { name: 'expired (safe_mode, past grace)', status: 'past_due', endInDays: -10, expiryMode: 'safe_mode', state: 'expired', verdict: 'EXPIRED' },
      { name: 'locked (hard_lock, past grace)', status: 'past_due', endInDays: -10, state: 'locked', verdict: 'EXPIRED' },
      { name: 'locked (suspended)', status: 'suspended', endInDays: 30, state: 'locked', verdict: 'EXPIRED' },
      { name: 'locked (cancelled)', status: 'cancelled', endInDays: 30, state: 'locked', verdict: 'EXPIRED' },
      { name: 'locked (installation revoked)', status: 'active', endInDays: 30, installationStatus: 'revoked', state: 'locked', verdict: 'VALID' },
    ];
    const make = (c: Case) =>
      seedSubscription(db, { now: new Date(), status: c.status, periodEndInDays: c.endInDays, expiryMode: c.expiryMode }).then((seed) =>
        activatedInstallation(db, keys, { seed, installationStatus: c.installationStatus }),
      );
    const detail = async (id: string) => (await http().get(`/admin/v1/installations/${id}`).set(H).expect(200)).body;
    beforeEach(() => {
      // The issuer warns on every licence it issues for an already lapsed period.
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it.each(CASES)('$name: detail says $state, with one cause sentence, and equals evaluateLicense', async (c) => {
      const a = await make(c);
      const body = await detail(a.installationId);
      expect(body.licenceState).toBe(c.state);
      expect(body.licenceCause).toEqual(expect.stringMatching(/\.$/));
      // The consumer's own verdict on the same stored envelope: VALID/GRACE map one to one, EXPIRED is expired or locked.
      const [row] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
      const ev = evaluateLicense({ envelope: row.envelope, installationId: a.installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
      expect(ev.state).toBe(c.verdict);
      // A revoked installation is the one case the verifier cannot see (the gateway gets 403 instead of a licence).
      if (c.installationStatus === undefined) {
        expect(ev.state === 'VALID' ? ['valid'] : ev.state === 'GRACE' ? ['grace'] : ['expired', 'locked']).toContain(body.licenceState);
      }
    });

    it('carries the dates and the newest revision: valid_until, grace_until, issued_at, revision', async () => {
      const a = await make(CASES[1]);
      await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date()));
      const body = await detail(a.installationId);
      const rows = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId)).orderBy(schema.license.revision);
      const newest = rows[rows.length - 1];
      expect(body.latestRevision).toBe(newest.revision);
      expect(body.latestIssuedAt).toBe(newest.issuedAt.toISOString());
      expect(body.latestValidUntil).toBe(newest.validUntil.toISOString());
      expect(body.latestGraceUntil).toBe(new Date((newest.payload as { grace_until: string }).grace_until).toISOString());
    });

    it('uses the newest revision: a lapsed first licence followed by a paid renewal is valid', async () => {
      const a = await make(CASES[3]);
      expect((await detail(a.installationId)).licenceState).toBe('locked');
      await db.update(schema.subscription).set({ status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000) }).where(eq(schema.subscription.id, a.subscriptionId));
      await db.transaction((tx) => issueLicense(tx, a.installationId, keys, new Date()));
      expect((await detail(a.installationId)).licenceState).toBe('valid');
    });

    it('a subscription suspended AFTER the licence was issued is locked at once, with the subscription as the cause', async () => {
      const a = await make(CASES[0]);
      expect((await detail(a.installationId)).licenceState).toBe('valid');
      await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, a.subscriptionId));
      const body = await detail(a.installationId);
      expect(body.licenceState).toBe('locked');
      expect(body.licenceCause).toContain('suspendovana');
    });

    // Mutation: deleting the stored-licence branch in licenceReasonSql (the `->>'subscription_status'` WHEN) turns this
    // into "valid" and fails exactly these two cases.
    it.each([
      ['suspended', 'suspendovana'],
      ['cancelled', 'otkazana'],
    ])('a licence issued as %s with the subscription active again stays locked, and says so', async (status, word) => {
      const a = await make({ ...CASES[0], status });
      const [row] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
      expect((row.payload as { subscription_status: string }).subscription_status).toBe(status);
      // Live row active again; no new revision issued yet, so the gateway still holds the lapsed licence.
      await db.update(schema.subscription).set({ status: 'active' }).where(eq(schema.subscription.id, a.subscriptionId));
      const body = await detail(a.installationId);
      expect(body.licenceState).toBe('locked');
      expect(body.licenceCause).toMatch(new RegExp(`^Izdata licenca je označena kao ${word}, a pretplata`));
      expect(body.licenceCause).not.toMatch(/^Pretplata je/);
      const ev = evaluateLicense({ envelope: row.envelope, installationId: a.installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
      expect(ev.state).toBe('EXPIRED');
      // The list agrees and the locked filter finds it.
      const ids = (await http().get('/admin/v1/installations?licenceState=locked').set(H).expect(200)).body.items.map((i: { id: string }) => i.id);
      expect(ids).toContain(a.installationId);
    });

    it('an installation without a licence has no state', async () => {
      const bare = await activatedInstallation(db, keys, { withLicense: false });
      const body = await detail(bare.installationId);
      expect(body).toMatchObject({ licenceState: null, licenceCause: null, latestRevision: null });
    });

    it('boundaries on a fixed clock: valid_until and grace_until themselves are still inside, one ms later is not', async () => {
      const a = await make(CASES[3]);
      const reads = app.get(InstallationsReadService);
      const [row] = await db.select().from(schema.license).where(eq(schema.license.installationId, a.installationId));
      const v = row.validUntil.getTime();
      const g = Date.parse((row.payload as { grace_until: string }).grace_until);
      const at = async (ms: number) => (await reads.get(a.installationId, new Date(ms))).licenceState;
      expect([await at(v), await at(v + 1), await at(g), await at(g + 1)]).toEqual(['valid', 'grace', 'grace', 'locked']);
    });

    it('filters by licenceState (list), and rejects an unknown value', async () => {
      const made = new Map<string, string>();
      for (const c of CASES) made.set(c.name, (await make(c)).installationId);
      const bare = await activatedInstallation(db, keys, { withLicense: false });
      const ids = async (q: string) => (await http().get(`/admin/v1/installations?licenceState=${q}`).set(H).expect(200)).body.items.map((i: { id: string }) => i.id).sort();
      const of = (...names: string[]) => names.map((n) => made.get(n)!).sort();
      expect(await ids('valid')).toEqual(of('valid'));
      expect(await ids('grace')).toEqual(of('grace'));
      expect(await ids('expired')).toEqual(of('expired (safe_mode, past grace)'));
      expect(await ids('locked')).toEqual(of('locked (hard_lock, past grace)', 'locked (suspended)', 'locked (cancelled)', 'locked (installation revoked)'));
      expect(await ids('none')).toEqual([bare.installationId]);
      const bad = await http().get('/admin/v1/installations?licenceState=zakljucana').set(H).expect(400);
      expect(bad.body.code).toBe('validation_error');
      // The list rows carry the same verdict as the detail.
      const all = (await http().get('/admin/v1/installations').set(H).expect(200)).body.items as { id: string; licenceState: string | null }[];
      expect(all.find((i) => i.id === made.get('grace'))?.licenceState).toBe('grace');
    });

    it('licenceState combines with the other filters and with the cursor without skipping rows', async () => {
      const lockedIds: string[] = [];
      for (let n = 0; n < 3; n++) lockedIds.push((await make(CASES[4])).installationId);
      await make(CASES[0]);
      const first = await http().get('/admin/v1/installations?licenceState=locked&status=active&limit=2').set(H).expect(200);
      const second = await http().get(`/admin/v1/installations?licenceState=locked&status=active&limit=2&cursor=${first.body.nextCursor}`).set(H).expect(200);
      expect([...first.body.items, ...second.body.items].map((i: { id: string }) => i.id)).toEqual([...lockedIds].reverse());
      expect(second.body.nextCursor).toBeNull();
    });
  });

  it('does not clash with POST /:id/revoke (same prefix, different verb)', async () => {
    const a = await activatedInstallation(db, keys);
    const h = await auth('owner');
    await http().get(`/admin/v1/installations/${a.installationId}`).set(h).expect(200);
    const res = await http().post(`/admin/v1/installations/${a.installationId}/revoke`).set(h).send({ reason: 'x' });
    // Without a fresh TOTP the revoke route refuses; the point is it is reached at all.
    expect(res.status).not.toBe(404);
  });
});
