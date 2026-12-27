import { INestApplication, Logger } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, walkKeyChain, type KeySet, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// A key is revoked: it leaves the published key set at once, so a gateway refuses every licence it signed
// (unknown_key). The outbox event that re-signs them is drained by the worker; when the worker is down or the event
// is lost, the installation itself must get the new licence on its next GET /v1/license or heartbeat, without any
// worker. Mutant: refreshDue ignores the status of the key the stored licence was signed with (the licence stays
// revision 1 under the revoked key and the gateway locks).

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('licence signed by a revoked key (e2e, no worker)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-revoked-key-e2e-'));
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
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const licensesOf = (id: string) => db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision);
  const getLicense = (i: ActivatedInstallation) => {
    const r = signedRequest(i, { path: '/v1/license' });
    return http().get(r.path).set(r.headers as Record<string, string>);
  };
  const beat = (i: ActivatedInstallation) => {
    const r = signedRequest(i, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify({ version: '1.0.0' }) });
    return http().post(r.path).set(r.headers as Record<string, string>).set('Content-Type', 'application/json').send(r.body);
  };
  const rootKeySet = async (): Promise<KeySet> => {
    const [first] = await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt).limit(1);
    const p = (first.envelope as SignedKeySet).payload;
    return { issued_at: p.issued_at, keys: p.keys };
  };
  const walkChain = async () =>
    walkKeyChain({ start: await rootKeySet(), fetchSince: async (since) => (await http().get('/v1/keys').query({ since }).expect(200)).body });

  // Installation signed by key A, then A is rotated out and revoked. Nothing drains the outbox.
  async function revokedSetup() {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const [first] = await licensesOf(inst.installationId);
    await keys.rotate(SYSTEM_ACTOR);
    await keys.revoke(SYSTEM_ACTOR, first.keyId);
    const [current] = await db.select().from(schema.signingKey).where(eq(schema.signingKey.status, 'active'));
    return { inst, oldKeyId: first.keyId, newKeyId: current.keyId };
  }

  const expectValidUnderChain = async (envelope: unknown, installationId: string) => {
    const chain = await walkChain();
    expect(chain.stopped).toBe('complete');
    const ev = evaluateLicense({ envelope, installationId, keySet: chain.trusted, memory: EMPTY_MEMORY, now: new Date() });
    expect(ev.state).toBe('VALID');
  };

  it('GET /v1/license re-signs under the current key at once, and only once', async () => {
    const { inst, oldKeyId, newKeyId } = await revokedSetup();
    const res = await getLicense(inst).expect(200);
    expect(res.headers['x-license-refresh-error']).toBeUndefined();
    expect({ key: res.body.key_id, revision: res.body.payload.revision }).toEqual({ key: newKeyId, revision: 2 });
    expect(res.body.key_id).not.toBe(oldKeyId);
    await expectValidUnderChain(res.body, inst.installationId);

    // No loop: the new licence is signed by the active key, so the next calls find nothing due.
    await getLicense(inst).expect(200);
    await beat(inst).expect(200);
    expect((await licensesOf(inst.installationId)).map((r) => r.revision)).toEqual([1, 2]);
  });

  it('the heartbeat re-signs it too, and says so in latestRevision', async () => {
    const { inst, newKeyId } = await revokedSetup();
    const res = await beat(inst).expect(200);
    expect(res.body.latestRevision).toBe(2);
    const rows = await licensesOf(inst.installationId);
    expect(rows.map((r) => [r.revision, r.keyId])).toEqual([[1, expect.any(String)], [2, newKeyId]]);
    await expectValidUnderChain(rows[1].envelope, inst.installationId);
  });

  // Mutant: "not active" instead of "retired" in refreshDue. A key that was only rotated out (retiring) is still in
  // the published set and still verifies, so its licences must not be replaced.
  it('a key that is only retiring (rotated out, not revoked) is not replaced on GET or heartbeat', async () => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const [first] = await licensesOf(inst.installationId);
    await keys.rotate(SYSTEM_ACTOR);
    const [old] = await db.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, first.keyId));
    expect(old.status).toBe('retiring');

    const res = await getLicense(inst).expect(200);
    expect({ key: res.body.key_id, revision: res.body.payload.revision }).toEqual({ key: first.keyId, revision: 1 });
    expect((await beat(inst).expect(200)).body.latestRevision).toBe(1);
    expect((await licensesOf(inst.installationId)).map((r) => r.revision)).toEqual([1]);
  });

  // Mutant: the revoked-key check placed after the suspended/cancelled branch of refreshDue, which returns "nothing due"
  // for a lapsed licence that already lists no modules.
  it('a suspended licence signed by a revoked key is re-signed too: still suspended, no modules, EXPIRED under the new chain', async () => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, sd.subscriptionId));
    const suspended = await getLicense(inst).expect(200);
    expect(suspended.body.payload).toMatchObject({ revision: 2, subscription_status: 'suspended', modules: [] });

    await keys.rotate(SYSTEM_ACTOR);
    await keys.revoke(SYSTEM_ACTOR, suspended.body.key_id);
    const [current] = await db.select().from(schema.signingKey).where(eq(schema.signingKey.status, 'active'));

    const res = await getLicense(inst).expect(200);
    expect({ key: res.body.key_id, revision: res.body.payload.revision, status: res.body.payload.subscription_status, modules: res.body.payload.modules }).toEqual({
      key: current.keyId,
      revision: 3,
      status: 'suspended',
      modules: [],
    });
    const chain = await walkChain();
    expect(evaluateLicense({ envelope: res.body, installationId: inst.installationId, keySet: chain.trusted, memory: EMPTY_MEMORY, now: new Date() }).state).toBe('EXPIRED');
  });

  // Mutant: the re-sign is decided before the installation row is locked, so two beats at the same moment each sign one.
  it('two heartbeats at the same moment make one new revision, not two', async () => {
    const { inst, newKeyId } = await revokedSetup();
    const [a, b] = await Promise.all([beat(inst), beat(inst)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const rows = await licensesOf(inst.installationId);
    expect(rows.map((r) => [r.revision, r.keyId])).toEqual([[1, expect.any(String)], [2, newKeyId]]);
    expect([a.body.latestRevision, b.body.latestRevision].every((n) => n === 2)).toBe(true);
  });

  // A control, not a mutant test: with no active key nothing can be signed, so nothing is attempted (no failed
  // refresh on every call, no revision, no 500) and the stored licence is served as it is.
  it('with no active signing key it keeps the stored licence and makes no revision on any call', async () => {
    const { inst } = await revokedSetup();
    await db.update(schema.signingKey).set({ status: 'retired' }).where(eq(schema.signingKey.status, 'active'));
    for (let i = 0; i < 3; i++) {
      const res = await getLicense(inst).expect(200);
      expect(res.body.payload.revision).toBe(1);
      expect(res.headers['x-license-refresh-error']).toBeUndefined();
      await beat(inst).expect(200);
    }
    expect((await licensesOf(inst.installationId)).map((r) => r.revision)).toEqual([1]);
  });
});
