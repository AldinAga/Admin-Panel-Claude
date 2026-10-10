import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import {
  acceptKeySet,
  derivePublicKey,
  findKey,
  generateSigningKeyPair,
  signKeySet,
  type KeySet,
  type SignedKeySet,
} from '@platform/licensing';
import { AuditService } from '../audit/audit.service';
import { Db } from '../db/database.module';
import * as schema from '../db/schema';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { KeyStore } from './key-store';
import { KeysService } from './keys.service';

const DAY = 86_400_000;

describe('KeysService', () => {
  let pool: Pool;
  let db: Db;
  let dir: string;
  let store: KeyStore;
  let service: KeysService;
  const actor = { id: randomUUID(), ip: '10.0.0.1' };

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    dir = await mkdtemp(join(tmpdir(), 'signing-keys-'));
    store = new KeyStore(() => dir);
    service = new KeysService(db, new AuditService(), store);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const keySets = () => db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt);
  const envelopes = async () => (await keySets()).map((r) => r.envelope as SignedKeySet);
  const keyRow = async (keyId: string) =>
    (await db.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, keyId)))[0];

  // What an installation does with a published set: accept it against the
  // set it already trusts and keep the result.
  function accept(envelope: SignedKeySet, trusted: KeySet): KeySet {
    const r = acceptKeySet(envelope, trusted);
    if (!r.ok) throw new Error(`rejected: ${r.reason}`);
    return r.keySet;
  }
  // The root a product pins: the first set's own key, dated before the set.
  const rootOf = (first: SignedKeySet): KeySet => ({
    issued_at: '2000-01-01T00:00:00.000Z',
    keys: first.payload.keys,
  });

  it('the first rotation creates an active, open-ended key and a self-signed set a verifier accepts with that key as trusted', async () => {
    const { newKeyId } = await service.rotate(actor);

    const row = await keyRow(newKeyId);
    expect(row).toMatchObject({ status: 'active', activeUntil: null });
    expect(newKeyId).toMatch(/^sig-\d{14}-[A-Z2-7]{6}$/);

    const [env] = await envelopes();
    expect(env.key_id).toBe(newKeyId);
    expect(env.payload.type).toBe('keyset');
    expect(env.payload.keys).toEqual([
      {
        key_id: newKeyId,
        public_key: row.publicKey,
        active_from: row.activeFrom.toISOString(),
        active_until: null,
      },
    ]);
    // Trusted set = the key itself, dated before the set so the replay rule passes.
    const accepted = acceptKeySet(env, rootOf(env));
    expect(accepted.ok).toBe(true);
  });

  it('the stored private key matches the published public key and the file is written once', async () => {
    const { newKeyId } = await service.rotate(actor);
    const pem = await store.load(newKeyId);
    expect(derivePublicKey(pem)).toBe((await keyRow(newKeyId)).publicKey);
    await expect(store.save(newKeyId, 'other')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await store.load(newKeyId)).toBe(pem);
    if (process.platform !== 'win32') {
      expect((await stat(join(dir, `${newKeyId}.pem`))).mode & 0o777).toBe(0o600);
    }
  });

  it('creates the keys directory when it is missing', async () => {
    const nested = join(dir, 'a', 'b');
    await new KeyStore(() => nested).save('sig-x', 'pem');
    expect(await readdir(nested)).toEqual(['sig-x.pem']);
  });

  it('refuses a key id that would escape the directory', async () => {
    await expect(store.save('../evil', 'x')).rejects.toThrow('Unsafe signing key id');
    await expect(store.load('a/b')).rejects.toThrow('Unsafe signing key id');
  });

  it('each later set is accepted from the previous trusted set (chain of trust) and the old key gets an end date', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    const b = (await service.rotate(actor)).newKeyId;
    const c = (await service.rotate(actor)).newKeyId;
    const [e1, e2, e3] = await envelopes();

    const t1 = accept(e1, rootOf(e1));
    // Second set is signed by the OLD (still open-ended in t1) key.
    expect(e2.key_id).toBe(a);
    const t2 = accept(e2, t1);
    expect(e3.key_id).toBe(b);
    const t3 = accept(e3, t2);
    expect(t3.keys.map((k) => k.key_id)).toEqual([a, b, c]);

    const ra = await keyRow(a);
    expect(ra.status).toBe('retiring');
    // active_until is the last instant the key may sign = the new set's issued_at.
    expect(ra.activeUntil!.toISOString()).toBe(e2.payload.issued_at);
    expect(ra.retireAfter!.getTime()).toBeGreaterThan(ra.activeUntil!.getTime());
    expect((await keyRow(b)).status).toBe('retiring');
    expect(await keyRow(c)).toMatchObject({ status: 'active', activeUntil: null });
    // The published entry carries the same end date as the row.
    expect(e2.payload.keys.find((k) => k.key_id === a)!.active_until).toBe(ra.activeUntil!.toISOString());
  });

  it('a set signed by the retiring key is rejected by rule R8 (only an open-ended key may sign a set)', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    await service.rotate(actor);
    const [e1, e2] = await envelopes();
    const t2 = accept(e2, accept(e1, rootOf(e1)));
    const aEntry = t2.keys.find((k) => k.key_id === a)!;
    expect(aEntry.active_until).not.toBeNull();

    // Built directly: a rotation never signs with a retiring key, which is the point.
    const issued = new Date(Date.parse(t2.issued_at) + 1000).toISOString();
    const forged = signKeySet(
      { type: 'keyset', issued_at: issued, keys: t2.keys },
      { keyId: a, privateKeyPem: await store.load(a) },
    );
    expect(acceptKeySet(forged, t2)).toEqual({ ok: false, reason: 'unknown_key' });
  });

  it('retire_after = now + max(lease_days + grace_days) over products, 37 days with no products', async () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    service.clock = () => now;
    const a = (await service.rotate(actor)).newKeyId;
    await db.insert(schema.product).values([
      { key: 'p1', name: 'P1', leaseDays: 30, graceDays: 7 },
      { key: 'p2', name: 'P2', leaseDays: 60, graceDays: 10 },
    ]);
    await service.rotate(actor);
    expect((await keyRow(a)).retireAfter!.getTime()).toBe(now.getTime() + 1 + 70 * DAY);

    // Separate database state: no products at all.
    await resetDb(db);
    await rm(dir, { recursive: true, force: true });
    const x = (await service.rotate(actor)).newKeyId;
    await service.rotate(actor);
    expect((await keyRow(x)).retireAfter!.getTime()).toBe(now.getTime() + 1 + 37 * DAY);
  });

  // The issuer never signs a licence that lives longer than 90 days from its
  // issued_at, so a legacy product with lease 365 must not keep a retired key
  // trusted for a year.
  it('retire_after is capped at 90 days even when a (legacy) product has lease + grace of 372 days', async () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    service.clock = () => now;
    const a = (await service.rotate(actor)).newKeyId;
    await db.insert(schema.product).values({ key: 'legacy', name: 'Legacy', leaseDays: 365, graceDays: 7 });
    await service.rotate(actor);
    expect((await keyRow(a)).retireAfter!.getTime()).toBe(now.getTime() + 1 + 90 * DAY);
  });

  it('exactly 90 days of lease + grace is not shortened', async () => {
    const now = new Date('2030-01-01T00:00:00.000Z');
    service.clock = () => now;
    const a = (await service.rotate(actor)).newKeyId;
    await db.insert(schema.product).values({ key: 'edge', name: 'Edge', leaseDays: 80, graceDays: 10 });
    await service.rotate(actor);
    expect((await keyRow(a)).retireAfter!.getTime()).toBe(now.getTime() + 1 + 90 * DAY);
  });

  it('a retiring key whose end has passed is dropped from the next set and marked retired', async () => {
    const t0 = new Date('2030-01-01T00:00:00.000Z');
    service.clock = () => t0;
    const a = (await service.rotate(actor)).newKeyId; // a active
    const b = (await service.rotate(actor)).newKeyId; // a retiring until ~t0+37d
    service.clock = () => new Date(t0.getTime() + 10 * DAY);
    const c = (await service.rotate(actor)).newKeyId; // a still inside its window
    let sets = await envelopes();
    expect(sets[2].payload.keys.map((k) => k.key_id)).toEqual([a, b, c]);
    expect((await keyRow(a)).status).toBe('retiring');

    service.clock = () => new Date(t0.getTime() + 40 * DAY);
    const d = (await service.rotate(actor)).newKeyId; // a's window closed
    sets = await envelopes();
    expect(sets[3].payload.keys.map((k) => k.key_id)).toEqual([b, c, d]);
    expect((await keyRow(a)).status).toBe('retired');
    expect((await keyRow(b)).status).toBe('retiring');

    // The whole chain still verifies, including the set that revokes a.
    let trusted = rootOf(sets[0]);
    for (const s of sets) trusted = accept(s, trusted);
    expect(trusted.keys.map((k) => k.key_id)).toEqual([b, c, d]);
  });

  it('issued_at is strictly increasing even when the clock stands still or runs backwards', async () => {
    const t = new Date('2030-06-01T12:00:00.000Z');
    service.clock = () => t;
    await service.rotate(actor);
    await service.rotate(actor);
    service.clock = () => new Date(t.getTime() - 5 * DAY);
    await service.rotate(actor);
    const sets = await envelopes();
    const times = sets.map((s) => Date.parse(s.payload.issued_at));
    expect(times).toEqual([t.getTime(), t.getTime() + 1, t.getTime() + 2]);
    let trusted = rootOf(sets[0]);
    for (const s of sets) trusted = accept(s, trusted);
  });

  it('simultaneous rotations serialise: all succeed with distinct keys and the chain verifies', async () => {
    await service.rotate(actor);
    const results = await Promise.all(Array.from({ length: 5 }, () => service.rotate(actor)));
    expect(new Set(results.map((r) => r.newKeyId)).size).toBe(5);
    const sets = await envelopes();
    expect(sets).toHaveLength(6);
    let trusted = rootOf(sets[0]);
    for (const s of sets) trusted = accept(s, trusted);
    const rows = await db.select().from(schema.signingKey);
    expect(rows.filter((r) => r.status === 'active')).toHaveLength(1);
  });

  it('currentSigner: 503 no_signing_key before any rotation, then the active key with its PEM', async () => {
    await expect(service.currentSigner()).rejects.toMatchObject({ status: 503, code: 'no_signing_key' });
    const a = (await service.rotate(actor)).newKeyId;
    expect(await service.currentSigner()).toEqual({ keyId: a, privateKeyPem: await store.load(a), activeFrom: expect.any(Date) });
    const b = (await service.rotate(actor)).newKeyId;
    expect((await service.currentSigner()).keyId).toBe(b);
  });

  it('currentSigner fails loudly (503) when the active key file is gone, never signing with something else', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    await rm(join(dir, `${a}.pem`));
    await expect(service.currentSigner()).rejects.toMatchObject({ status: 503, code: 'signing_key_unavailable' });
  });

  it('latestKeySet: 503 no_key_set when empty, else the newest envelope', async () => {
    await expect(service.latestKeySet()).rejects.toMatchObject({ status: 503, code: 'no_key_set' });
    await service.rotate(actor);
    await service.rotate(actor);
    const sets = await envelopes();
    expect(await service.latestKeySet()).toEqual(sets[1]);
  });

  it('audits key.rotate with identifiers only, never key material', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    const b = (await service.rotate(actor)).newKeyId;
    const rows = await db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);
    expect(rows.map((r) => r.action)).toEqual(['key.rotate', 'key.rotate']);
    expect(rows[0]).toMatchObject({ entityId: a, actorId: actor.id, ip: '10.0.0.1', after: { newKeyId: a, retiringKeyId: null } });
    expect(rows[0].before).toBeNull();
    expect(rows[1].before).toEqual({ keyId: a, status: 'active' });
    expect(rows[1].after).toEqual({ newKeyId: b, retiringKeyId: a });
    expect(JSON.stringify(rows)).not.toMatch(/BEGIN|PRIVATE/);
  });

  it('rolls everything back and deletes the orphan PEM when the transaction fails', async () => {
    const failing = new AuditService();
    jest.spyOn(failing, 'record').mockRejectedValue(new Error('audit down'));
    const svc = new KeysService(db, failing, store);
    await expect(svc.rotate(actor)).rejects.toThrow('audit down');
    expect(await readdir(dir)).toEqual([]);
    expect(await db.select().from(schema.signingKey)).toHaveLength(0);
    expect(await keySets()).toHaveLength(0);
  });

  it('a failed rotation leaves the previous key active and its file untouched', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    const failing = new AuditService();
    jest.spyOn(failing, 'record').mockRejectedValue(new Error('audit down'));
    await expect(new KeysService(db, failing, store).rotate(actor)).rejects.toThrow('audit down');
    expect(await readdir(dir)).toEqual([`${a}.pem`]);
    expect(await keyRow(a)).toMatchObject({ status: 'active', activeUntil: null });
    expect(await keySets()).toHaveLength(1);
  });

  it('does not delete a PEM it did not write when saving fails with EEXIST', async () => {
    const stub = new KeyStore(() => dir);
    jest.spyOn(stub, 'save').mockImplementation(async (id) => {
      await writeFile(join(dir, `${id}.pem`), 'pre-existing', { flag: 'wx' });
      throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    });
    const discard = jest.spyOn(stub, 'discard');
    await expect(new KeysService(db, new AuditService(), stub).rotate(actor)).rejects.toThrow('exists');
    // The orphan guard is only armed after a successful save.
    expect(discard).not.toHaveBeenCalled();
    expect(await readdir(dir)).toHaveLength(1);
  });

  it('a licence stamped by the old key before rotation still verifies; one stamped after its active_until does not (findKey)', async () => {
    const t0 = new Date('2030-01-01T00:00:00.000Z');
    service.clock = () => t0;
    const a = (await service.rotate(actor)).newKeyId;
    service.clock = () => new Date(t0.getTime() + 10 * DAY);
    await service.rotate(actor);
    const [e1, e2] = await envelopes();
    const t2 = accept(e2, accept(e1, rootOf(e1)));
    const end = Date.parse(t2.keys.find((k) => k.key_id === a)!.active_until!);
    expect(end).toBe(Date.parse(e2.payload.issued_at));
    expect(findKey(t2, a, new Date(end - DAY))?.key_id).toBe(a);
    expect(findKey(t2, a, new Date(end))?.key_id).toBe(a);
    expect(findKey(t2, a, new Date(end + 1))).toBeNull();
  });

  it('the database allows only one active key', async () => {
    await service.rotate(actor);
    await expect(
      db.insert(schema.signingKey).values({ keyId: 'dup', publicKey: 'x', activeFrom: new Date(), status: 'active' }),
    ).rejects.toThrow();
  });

  it('keeps the PEM when the commit is ambiguous (transaction committed, then the call rejected)', async () => {
    const flaky = Object.create(db) as Db;
    (flaky as unknown as { transaction: Db['transaction'] }).transaction = (async (fn: never) => {
      await db.transaction(fn);
      throw new Error('connection lost after commit');
    }) as Db['transaction'];
    await expect(new KeysService(flaky, new AuditService(), store).rotate(actor)).rejects.toThrow('connection lost');
    const [row] = await db.select().from(schema.signingKey);
    expect(row.status).toBe('active');
    expect(await readdir(dir)).toEqual([`${row.keyId}.pem`]);
    expect((await service.currentSigner()).keyId).toBe(row.keyId);
  });

  it('keeps the PEM when it cannot be determined whether the commit happened', async () => {
    const broken = Object.create(db) as Db;
    (broken as unknown as { transaction: Db['transaction'] }).transaction = (async () => {
      throw new Error('boom');
    }) as Db['transaction'];
    (broken as unknown as { select: Db['select'] }).select = (() => {
      throw new Error('db unreachable');
    }) as Db['select'];
    // The transaction never ran, so no PEM was written; drive the check directly.
    await store.save('sig-orphan', 'pem');
    const svc = new KeysService(broken, new AuditService(), store) as unknown as {
      certainlyNotCommitted(id: string): Promise<boolean>;
    };
    expect(await svc.certainlyNotCommitted('sig-orphan')).toBe(false);
  });

  it('refuses to sign with a PEM that does not match the stored public key (swapped file)', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    const other = generateSigningKeyPair();
    await writeFile(join(dir, `${a}.pem`), other.privateKeyPem);
    await expect(service.currentSigner()).rejects.toMatchObject({ status: 503, code: 'signing_key_unavailable' });
    // Rotation signs with the previous key too, so it refuses as well, and leaves no trace.
    await expect(service.rotate(actor)).rejects.toMatchObject({ status: 503, code: 'signing_key_unavailable' });
    expect(await readdir(dir)).toEqual([`${a}.pem`]);
    expect(await keySets()).toHaveLength(1);
    expect(await keyRow(a)).toMatchObject({ status: 'active' });
  });

  it('keySetsSince returns later sets ascending and the chain walks from the first', async () => {
    for (let i = 0; i < 3; i++) await service.rotate(actor);
    const sets = await envelopes();
    const since = new Date(sets[0].payload.issued_at);
    const { keySets: later } = await service.keySetsSince(since);
    expect(later).toEqual([sets[1], sets[2]]);
    let trusted = accept(sets[0], rootOf(sets[0]));
    for (const s of later) trusted = accept(s, trusted);
    expect((await service.keySetsSince(new Date(sets[2].payload.issued_at))).keySets).toEqual([]);
  });

  it('keySetsSince returns at most 50 sets', async () => {
    const base = new Date('2030-01-01T00:00:00.000Z').getTime();
    await db.insert(schema.keySet).values(
      Array.from({ length: 55 }, (_, i) => ({ issuedAt: new Date(base + i * 1000), envelope: { i } })),
    );
    const { keySets } = await service.keySetsSince(new Date(0));
    expect(keySets).toHaveLength(50);
    expect((keySets[0] as unknown as { i: number }).i).toBe(0);
  });

  it('a retiring key with NULL retire_after and a past active_until is dropped and marked retired', async () => {
    const a = (await service.rotate(actor)).newKeyId;
    const legacy = generateSigningKeyPair();
    await db.insert(schema.signingKey).values({
      keyId: 'sig-legacy',
      publicKey: legacy.publicKey,
      activeFrom: new Date('2020-01-01T00:00:00.000Z'),
      activeUntil: new Date('2020-02-01T00:00:00.000Z'),
      retireAfter: null,
      status: 'retiring',
    });
    const b = (await service.rotate(actor)).newKeyId;
    const sets = await envelopes();
    expect(sets[1].payload.keys.map((k) => k.key_id)).toEqual([a, b]);
    expect((await keyRow('sig-legacy')).status).toBe('retired');
  });

  it('creates the keys directory owner-only', async () => {
    if (process.platform === 'win32') return;
    const nested = join(dir, 'private');
    await new KeyStore(() => nested).save('sig-m', 'pem');
    expect((await stat(nested)).mode & 0o777).toBe(0o700);
  });
});
