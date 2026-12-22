import { INestApplication } from '@nestjs/common';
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
import { seedSubscription } from './license-fixtures';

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

  it('does not clash with POST /:id/revoke (same prefix, different verb)', async () => {
    const a = await activatedInstallation(db, keys);
    const h = await auth('owner');
    await http().get(`/admin/v1/installations/${a.installationId}`).set(h).expect(200);
    const res = await http().post(`/admin/v1/installations/${a.installationId}/revoke`).set(h).send({ reason: 'x' });
    // Without a fresh TOTP the revoke route refuses; the point is it is reached at all.
    expect(res.status).not.toBe(404);
  });
});
