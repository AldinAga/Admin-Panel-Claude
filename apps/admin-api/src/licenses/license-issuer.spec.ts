import { Logger } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { EMPTY_MEMORY, evaluateLicense, type KeySet } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { KeyStore } from '../keys/key-store';
import { KeysService } from '../keys/keys.service';
import { resetDb, setupTestDb } from '../../test/db-harness';
import { DAY, makeKeys, publishedKeySet, seedInstallation, seedSubscription } from '../../test/license-fixtures';
import { issueLicense } from './license-issuer';

const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('issueLicense', () => {
  let pool: Pool;
  let db: Db;
  let keys: KeysService;
  let cleanup: () => Promise<void>;
  let store: KeyStore;

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
    const made = await makeKeys(db);
    keys = made.keys;
    cleanup = made.cleanup;
    store = (keys as unknown as { store: KeyStore }).store;
    await keys.rotate(actor);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanup();
  });

  const issue = (installationId: string, now?: Date) =>
    withTransaction(db, (tx) => issueLicense(tx, installationId, keys, now));
  const verify = async (envelope: unknown, installationId: string, now: Date, keySet?: KeySet) =>
    evaluateLicense({
      envelope,
      installationId,
      keySet: keySet ?? (await publishedKeySet(db)),
      memory: EMPTY_MEMORY,
      now,
    });
  const failure = async (p: Promise<unknown>): Promise<DomainError> => {
    try {
      await p;
    } catch (e) {
      expect(e).toBeInstanceOf(DomainError);
      return e as DomainError;
    }
    throw new Error('expected a DomainError');
  };

  it('ends at the period end when the period is shorter than the lease, and verifies as VALID', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now, periodEndInDays: 10, leaseDays: 30, graceDays: 7 });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const { revision, envelope } = await issue(inst, now);

    expect(revision).toBe(1);
    expect(envelope.payload.valid_until).toBe(new Date(now.getTime() + 10 * DAY).toISOString());
    const ev = await verify(envelope, inst, now);
    expect(ev.state).toBe('VALID');
  });

  it('ends at now + lease when the period is longer, with grace_until seven days later', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now, periodEndInDays: 200, leaseDays: 30, graceDays: 7 });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const { envelope } = await issue(inst, now);

    const p = envelope.payload;
    expect(p.valid_until).toBe(new Date(now.getTime() + 30 * DAY).toISOString());
    expect(Date.parse(p.grace_until) - Date.parse(p.valid_until)).toBe(7 * DAY);
    expect(p.issued_at).toBe(now.toISOString());
    expect((await verify(envelope, inst, now)).state).toBe('VALID');
  });

  it('puts the product, client, effective modules and limits into the signed payload and stores the row', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now, expiryMode: 'safe_mode' });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const { envelope } = await issue(inst, now);

    expect(envelope.payload).toMatchObject({
      type: 'license',
      revision: 1,
      client_id: seed.clientId,
      product: seed.productKey,
      installation_id: inst,
      subscription_status: 'active',
      modules: ['kds', 'pos'],
      limits: { installations: 1, sms: 100 },
      expiry_mode: 'safe_mode',
      claims: {},
    });
    const [row] = await db.select().from(schema.license);
    expect(row).toMatchObject({ installationId: inst, revision: 1, keyId: envelope.key_id });
    expect(row.envelope).toEqual(envelope);
    expect(row.id).toBe(envelope.payload.license_id);
    expect(row.validUntil.toISOString()).toBe(envelope.payload.valid_until);
  });

  it('numbers consecutive licences 1 and 2', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const a = await issue(inst, now);
    const b = await issue(inst, now);

    expect([a.revision, b.revision]).toEqual([1, 2]);
    expect(b.envelope.payload.license_id).not.toBe(a.envelope.payload.license_id);
  });

  it.each(['pending', 'revoked'])('refuses a %s installation with 409 and writes nothing', async (status) => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId, status);

    const err = await failure(issue(inst, now));

    expect(err).toMatchObject({ code: 'installation_not_active', status: 409 });
    expect(await db.select().from(schema.license)).toHaveLength(0);
  });

  it('answers 404 for an installation that does not exist', async () => {
    const err = await failure(issue('00000000-0000-4000-8000-0000000000aa'));
    expect(err).toMatchObject({ code: 'installation_not_found', status: 404 });
  });

  it('clamps valid_until so lease + grace fit the 90-day span, and warns', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const now = new Date();
    const seed = await seedSubscription(db, { now, periodEndInDays: 1000, leaseDays: 365, graceDays: 7 });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const { envelope } = await issue(inst, now);

    const p = envelope.payload;
    expect(Date.parse(p.grace_until) - Date.parse(p.issued_at)).toBe(90 * DAY);
    expect(Date.parse(p.valid_until) - now.getTime()).toBe(83 * DAY);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('clamped'));
    // The default verifier span limit accepts it.
    expect((await verify(envelope, inst, now)).state).toBe('VALID');
  });

  it('does not warn when lease + grace already fit', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    await issue(await seedInstallation(db, seed.subscriptionId), now);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['suspended', 'cancelled'])('copies a %s subscription status, which the verifier reads as EXPIRED', async (status) => {
    const now = new Date();
    const seed = await seedSubscription(db, { now, status });
    const inst = await seedInstallation(db, seed.subscriptionId);

    const { envelope } = await issue(inst, now);

    expect(envelope.payload.subscription_status).toBe(status);
    expect((await verify(envelope, inst, now)).state).toBe('EXPIRED');
  });

  it.each(['trial', 'past_due'])('copies a %s status as-is and still follows the dates', async (status) => {
    const now = new Date();
    const seed = await seedSubscription(db, { now, status });
    const inst = await seedInstallation(db, seed.subscriptionId);
    const { envelope } = await issue(inst, now);
    expect(envelope.payload.subscription_status).toBe(status);
    expect((await verify(envelope, inst, now)).state).toBe('VALID');
  });

  it('keeps issuing for a module the manifest has since retired (previous = stored effective set)', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId);
    await db.update(schema.productModule).set({ deprecated: true }).where(eq(schema.productModule.key, 'kds'));

    const { envelope } = await issue(inst, now);

    expect(envelope.payload.modules).toEqual(['kds', 'pos']);
  });

  it('throws the entitlement error (422) when the stored grant no longer computes, and issues nothing', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId);
    await issue(inst, now);
    await db.update(schema.productModule).set({ dependsOn: ['audit'] }).where(eq(schema.productModule.key, 'kds'));

    const err = await failure(issue(inst, now));

    expect(err).toMatchObject({ code: 'module_dependency', status: 422 });
    expect(await db.select().from(schema.license)).toHaveLength(1);
  });

  it('a rotation and an issuance started concurrently both succeed, and the licence verifies against the key set published after both', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId);

    // Hold the rotation open after it has chosen its timestamp and written the
    // new PEM, i.e. exactly where an unlocked issuer would still read the old key.
    let entered!: () => void;
    const rotationInFlight = new Promise<void>((r) => (entered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const save = store.save.bind(store);
    jest.spyOn(store, 'save').mockImplementation(async (keyId, pem) => {
      await save(keyId, pem);
      entered();
      await gate;
    });

    const rotating = keys.rotate(actor);
    await rotationInFlight;
    // Later than the rotation's own clock reading.
    await new Promise((r) => setTimeout(r, 15));
    const issuing = issue(inst);
    // Issuance must be parked on the rotation lock, not running past it.
    for (let i = 0; i < 40; i++) {
      const { rows } = await db.execute<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`,
      );
      if (rows[0].n !== '0') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    const [{ newKeyId }, { envelope }] = await Promise.all([rotating, issuing]);

    expect(envelope.key_id).toBe(newKeyId);
    const after = await publishedKeySet(db);
    expect((await verify(envelope, inst, new Date(), after)).state).toBe('VALID');
  });

  it('two issuances for one installation racing for a revision both commit, as 1 and 2 (retry on conflict)', async () => {
    const now = new Date();
    const seed = await seedSubscription(db, { now });
    const inst = await seedInstallation(db, seed.subscriptionId);

    let firstDone!: () => void;
    const firstIssued = new Promise<void>((r) => (firstDone = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = withTransaction(db, async (tx) => {
      const r = await issueLicense(tx, inst, keys, now);
      firstDone();
      await gate; // keep revision 1 uncommitted while the second one picks the same number
      return r;
    });
    await firstIssued;
    const second = issue(inst, now);
    // Wait until the second is blocked on the first's unique index entry.
    for (let i = 0; i < 40; i++) {
      const { rows } = await db.execute<{ n: string }>(
        sql`SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted`,
      );
      if (rows[0].n !== '0') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    release();
    const results = await Promise.all([first, second]);

    expect(results.map((r) => r.revision).sort()).toEqual([1, 2]);
    expect(await db.select().from(schema.license)).toHaveLength(2);
    for (const r of results) expect((await verify(r.envelope, inst, now)).state).toBe('VALID');
  });
});
