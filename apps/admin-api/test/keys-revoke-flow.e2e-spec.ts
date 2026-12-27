import { INestApplication } from '@nestjs/common';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import {
  acceptKeySet,
  EMPTY_MEMORY,
  evaluateLicense,
  generateSigningKeyPair,
  signKeySet,
  type KeySet,
  type LicenseEnvelope,
  type SignedKeySet,
  type VerifierMemory,
} from '@platform/licensing';
import { Db, Tx } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { issueLicense } from '../src/licenses/license-issuer';
import { KeysService } from '../src/keys/keys.service';
import { activatedInstallation, signedRequest, type ActivatedInstallation } from './installation-fixtures';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';

// The worker is another package whose tsconfig root is wider than this one (TS6059), so it is
// required by a computed path, as payments.e2e-spec.ts does.
const { processOutboxBatch } = require(join(__dirname, '..', '..', 'admin-worker', 'src', 'process-outbox')) as {
  processOutboxBatch: (db: Db, issue: (tx: Tx, id: string) => Promise<unknown>, limit?: number) => Promise<{ processed: number; failed: number }>;
};

// Whole key-compromise flow with the vendored client playing the gateway: bootstrap, rotation,
// revocation of the old key, the worker's re-issue, and the negative controls. The steps share
// state on purpose (they are one story), so they run in order.
// Pin cases (2b, 3b) show what a NEW gateway can safely pin: the published signed envelope fails
// the self-check right after a rotation (its signer is listed as retiring), the bare
// { issued_at, keys } form is accepted as root, walks ?since to the current set and validates B,
// and a bare pin taken after the revoke rejects licences signed by A with unknown_key.
describe('key rotation and revocation, seen by a gateway (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  let owner: { op: { totpSecret: string }; token: string };
  let keyA: string;
  let keyB: string;
  let instA: ActivatedInstallation; // activated while A was current
  let instB: ActivatedInstallation; // activated after the rotation, so signed by B
  const sets: SignedKeySet[] = [];
  let pinAfterRotation: KeySet;
  let licABeforeRevoke: LicenseEnvelope;

  // The gateway: a trusted key set and per-installation verifier memory, nothing else.
  let trusted: KeySet;
  const memory = new Map<string, VerifierMemory>();
  const rootOf = (s: SignedKeySet): KeySet => ({ issued_at: s.payload.issued_at, keys: s.payload.keys });
  const verify = (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: trusted, memory: memory.get(installationId) ?? EMPTY_MEMORY, now: new Date() });
  const remember = (installationId: string, ev: ReturnType<typeof verify>) => {
    if (ev.state !== 'INVALID') memory.set(installationId, ev.memory);
  };
  async function pull(): Promise<SignedKeySet[]> {
    const res = await http().get('/v1/keys').query({ since: trusted.issued_at }).expect(200);
    for (const s of res.body.keySets as SignedKeySet[]) {
      const accepted = acceptKeySet(s, trusted);
      if (!accepted.ok) throw new Error(`gateway refused a published key set: ${accepted.reason}`);
      trusted = accepted.keySet;
    }
    return res.body.keySets as SignedKeySet[];
  }
  async function fetchLicense(i: ActivatedInstallation): Promise<LicenseEnvelope> {
    const r = signedRequest(i, { path: '/v1/license' });
    return (await http().get(r.path).set(r.headers).expect(200)).body as LicenseEnvelope;
  }
  async function owner_(path: string) {
    return http().post(path).set({ Authorization: `Bearer ${owner.token}` }).set('X-TOTP', await totpFor(owner.op.totpSecret));
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'keys-revoke-flow-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
    keys = app.get(KeysService);
    await resetDb(db);
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    owner = { op, token: await loginToken(app, op) };
  });
  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
    for (const [name, v] of [['SIGNING_KEYS_DIR', saved.dir], ['DATABASE_URL', saved.url]] as const) {
      if (v === undefined) delete process.env[name];
      else process.env[name] = v;
    }
  });

  it('1. bootstrap: the gateway pins the root key set and verifies a licence signed by key A', async () => {
    keyA = (await owner_('/admin/v1/keys/rotate')).body.newKeyId as string;
    const root = (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
    expect(root.key_id).toBe(keyA);
    sets.push(root);
    trusted = rootOf(root);

    instA = await activatedInstallation(db, keys);
    const lic = await fetchLicense(instA);
    expect(lic.key_id).toBe(keyA);
    const ev = verify(lic, instA.installationId);
    expect(ev.state).toBe('VALID');
    remember(instA.installationId, ev);
  });

  it('2. rotation: the gateway walks ?since, accepts the new set, keeps trusting the old licence and trusts a licence signed by B', async () => {
    const res = await owner_('/admin/v1/keys/rotate');
    expect(res.status).toBe(201);
    keyB = res.body.newKeyId as string;

    const before = trusted.issued_at;
    const fresh = await pull();
    expect(fresh).toHaveLength(1);
    sets.push(fresh[0]);
    expect(fresh[0].key_id).toBe(keyA); // the old open-ended key signs its successor
    expect(Date.parse(trusted.issued_at)).toBeGreaterThan(Date.parse(before));
    expect(trusted.keys.map((k) => k.key_id)).toEqual([keyA, keyB]);
    expect(trusted.keys.find((k) => k.key_id === keyA)!.active_until).not.toBeNull(); // retiring, still trusted

    expect(verify(await fetchLicense(instA), instA.installationId).state).toBe('VALID');

    instB = await activatedInstallation(db, keys);
    const licB = await fetchLicense(instB);
    expect(licB.key_id).toBe(keyB);
    expect(verify(licB, instB.installationId).state).toBe('VALID');

    // Nothing newer to fetch: an up-to-date gateway gets an empty list.
    expect(await pull()).toEqual([]);
  });

  it('2b. pin after rotation: the signed envelope is not a usable pin (documented defect); the bare form is', async () => {
    const env = (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
    expect(env.key_id).toBe(keyA);
    expect(env.payload.keys.find((k) => k.key_id === keyA)!.active_until).not.toBeNull();

    // DOCUMENTED DEFECT, passes today by asserting the failure: after a rotation the latest set is
    // signed by the previous key A, which that same set lists as retiring, so a gateway that
    // self-checks a pasted envelope (acceptKeySet against its own keys) gets unknown_key. The
    // gateways (POS licence-manager.ts parseRootKeySet, hotel licensing.config.ts) must accept the
    // bare { issued_at, keys } form instead. This flips loudly when the SDK or the gateways change.
    expect(acceptKeySet(env, { issued_at: '2000-01-01T00:00:00.000Z', keys: env.payload.keys })).toEqual({ ok: false, reason: 'unknown_key' });

    pinAfterRotation = rootOf(env);
    const pinned = (e: unknown, i: string) => evaluateLicense({ envelope: e, installationId: i, keySet: pinAfterRotation, memory: EMPTY_MEMORY, now: new Date() }).state;
    expect(pinned(await fetchLicense(instB), instB.installationId)).toBe('VALID');
    expect(pinned(await fetchLicense(instA), instA.installationId)).toBe('VALID');
  });

  it('3. revocation: A leaves the set; the gateway refuses the licence A signed (unknown_key) and still accepts B', async () => {
    const licA = await fetchLicense(instA);
    licABeforeRevoke = licA;
    expect(verify(licA, instA.installationId).state).toBe('VALID'); // before the pull

    const res = await owner_(`/admin/v1/keys/${keyA}/revoke`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ keyId: keyA, status: 'retired', alreadyRetired: false });

    const fresh = await pull();
    expect(fresh).toHaveLength(1);
    sets.push(fresh[0]);
    expect(fresh[0].key_id).toBe(keyB); // signed by the only open-ended key
    expect(trusted.keys.map((k) => k.key_id)).toEqual([keyB]);

    // Fresh memory, so the verdict comes from the key set and not from stored state.
    expect(evaluateLicense({ envelope: licA, installationId: instA.installationId, keySet: trusted, memory: EMPTY_MEMORY, now: new Date() })).toEqual({
      state: 'INVALID',
      reason: 'unknown_key',
    });
    expect(verify(await fetchLicense(instB), instB.installationId).state).toBe('VALID');
  });

  it('3b. a gateway pinned (bare) after the rotation walks ?since to the current set; a bare pin after the revoke works too', async () => {
    const walked = await http().get('/v1/keys').query({ since: pinAfterRotation.issued_at }).expect(200);
    let t = pinAfterRotation;
    for (const s of walked.body.keySets as SignedKeySet[]) {
      const a = acceptKeySet(s, t);
      if (!a.ok) throw new Error(`walk refused: ${a.reason}`);
      t = a.keySet;
    }
    expect(t).toEqual(trusted);
    const licB = await fetchLicense(instB);
    // The licence A signed, kept from before the revoke: a GET after it would already be re-signed under B
    // (license-revoked-key.e2e-spec.ts), and this step is about what a gateway does with the old one.
    const licA = licABeforeRevoke;
    const state = (k: KeySet, e: LicenseEnvelope, i: string) => evaluateLicense({ envelope: e, installationId: i, keySet: k, memory: EMPTY_MEMORY, now: new Date() });
    expect(state(t, licB, instB.installationId).state).toBe('VALID');

    // (c) a bare pin taken from the latest set after A was revoked.
    const latest = (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
    expect(latest.payload.keys.map((k) => k.key_id)).toEqual([keyB]);
    const pinAfterRevoke = rootOf(latest);
    expect(state(pinAfterRevoke, licB, instB.installationId).state).toBe('VALID');
    expect(state(pinAfterRevoke, licA, instA.installationId)).toEqual({ state: 'INVALID', reason: 'unknown_key' });
  });

  it('4. re-issue: the worker drains the outbox, the installation gets revision 2 under B and the gateway accepts it', async () => {
    const events = await db.select().from(schema.outboxEvent);
    expect(events.map((e) => [e.kind, e.payload])).toEqual([['subscription.changed', { subscriptionId: instA.subscriptionId }]]);

    expect(await processOutboxBatch(db, (tx, id) => issueLicense(tx, id, keys))).toEqual({ processed: 1, failed: 0 });

    const rows = await db.select().from(schema.license).where(eq(schema.license.installationId, instA.installationId)).orderBy(schema.license.revision);
    expect(rows.map((r) => [r.revision, r.keyId])).toEqual([[1, keyA], [2, keyB]]);
    // The installation that was never on A is left alone.
    expect(await db.select().from(schema.license).where(eq(schema.license.installationId, instB.installationId))).toHaveLength(1);

    const lic = await fetchLicense(instA);
    expect(lic.key_id).toBe(keyB);
    expect(lic.payload.revision).toBe(2);
    const ev = verify(lic, instA.installationId); // memory still holds revision 1, so this is a normal renewal
    expect(ev.state).toBe('VALID');
  });

  it('5a. negative: a key set signed by a key the gateway does not trust is refused (unknown_key)', () => {
    const rogue = generateSigningKeyPair();
    const keyId = 'sig-20300101000000-AAAAAA';
    const issuedAt = new Date(Date.parse(trusted.issued_at) + 86_400_000).toISOString();
    const forged = signKeySet(
      { type: 'keyset', issued_at: issuedAt, keys: [{ key_id: keyId, public_key: rogue.publicKey, active_from: issuedAt, active_until: null }] },
      { keyId, privateKeyPem: rogue.privateKeyPem },
    );
    const before = trusted;
    expect(acceptKeySet(forged, trusted)).toEqual({ ok: false, reason: 'unknown_key' });
    expect(trusted).toBe(before);
  });

  it('5b. negative: a replayed set (same issued_at) is stale_keyset, and the revoked key can no longer sign one', () => {
    const [, second, third] = sets;
    expect(acceptKeySet(third, trusted)).toEqual({ ok: false, reason: 'stale_keyset' });
    // The older set was signed by A, which the trusted set no longer lists.
    expect(acceptKeySet(second, trusted)).toEqual({ ok: false, reason: 'unknown_key' });
  });
});
