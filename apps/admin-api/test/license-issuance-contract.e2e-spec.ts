import { Pool } from 'pg';
import {
  EMPTY_MEMORY,
  createAccessResolver,
  evaluateLicense,
  generateSigningKeyPair,
  signLicense,
  type KeySet,
  type LicenseEnvelope,
} from '@platform/licensing';
import type { Db } from '../src/db/database.module';
import { withTransaction } from '../src/db/database.module';
import { KeysService } from '../src/keys/keys.service';
import { issueLicense } from '../src/licenses/license-issuer';
import { resetDb, setupTestDb } from './db-harness';
import { DAY, makeKeys, publishedKeySet, seedInstallation, seedSubscription } from './license-fixtures';

// What a verifier in the field sees: a licence issued by the real issuer (database, key
// service, signer), checked with the Platform Kit's own verifier against the published key
// set. Expected values are written out by hand, not read back from the issuer.
const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('licence as issued by the Admin Panel, verified by @platform/licensing', () => {
  let pool: Pool;
  let db: Db;
  let keys: KeysService;
  let cleanup: () => Promise<void>;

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
    await keys.rotate(actor);
  });
  afterEach(async () => {
    await cleanup();
  });

  async function issued(expiryMode: 'hard_lock' | 'safe_mode' = 'hard_lock') {
    const now = new Date();
    const seed = await seedSubscription(db, { now, periodEndInDays: 365, leaseDays: 30, graceDays: 7, expiryMode });
    const installationId = await seedInstallation(db, seed.subscriptionId);
    const { envelope } = await withTransaction(db, (tx) => issueLicense(tx, installationId, keys, now));
    const keySet = await publishedKeySet(db);
    return { now, seed, installationId, envelope, keySet };
  }
  const evaluate = (envelope: unknown, installationId: string, keySet: KeySet, now: Date) =>
    evaluateLicense({ envelope, installationId, keySet, memory: EMPTY_MEMORY, now });

  it('is VALID inside valid_until and carries exactly the paid modules and limits', async () => {
    const { now, seed, installationId, envelope, keySet } = await issued();

    const ev = evaluate(envelope, installationId, keySet, now);
    expect(ev.state).toBe('VALID');
    const inside = evaluate(envelope, installationId, keySet, new Date(now.getTime() + 30 * DAY - 1000));
    expect(inside.state).toBe('VALID');
    if (ev.state !== 'VALID') throw new Error('unreachable');

    // Paid: plan module kds + the core module pos; sms 100 from the plan, one installation.
    expect(ev.payload.modules).toEqual(['kds', 'pos']);
    expect(ev.payload.limits).toEqual({ installations: 1, sms: 100 });
    // The shape the fleet verifies: a new, renamed or dropped field must be a conscious change.
    expect(Object.keys(ev.payload).sort()).toEqual([
      'claims',
      'client_id',
      'expiry_mode',
      'grace_until',
      'installation_id',
      'issued_at',
      'license_id',
      'limits',
      'modules',
      'product',
      'revision',
      'subscription_status',
      'type',
      'valid_until',
    ]);
    expect(ev.payload).toMatchObject({
      type: 'license',
      revision: 1,
      client_id: seed.clientId,
      product: seed.productKey,
      installation_id: installationId,
      subscription_status: 'active',
      issued_at: now.toISOString(),
      valid_until: new Date(now.getTime() + 30 * DAY).toISOString(),
      grace_until: new Date(now.getTime() + 37 * DAY).toISOString(),
    });
    // The signing key is one the published, trusted set contains.
    expect(keySet.keys.map((k) => k.key_id)).toContain(envelope.key_id);
  });

  it('is GRACE after valid_until and EXPIRED after grace_until', async () => {
    const { now, installationId, envelope, keySet } = await issued();

    expect(evaluate(envelope, installationId, keySet, new Date(now.getTime() + 30 * DAY + 1000)).state).toBe('GRACE');
    expect(evaluate(envelope, installationId, keySet, new Date(now.getTime() + 37 * DAY + 1000)).state).toBe('EXPIRED');
  });

  it.each([
    ['hard_lock', 'expired_hard_lock', 'expired_hard_lock'],
    ['safe_mode', 'safe_mode_allowed', 'safe_mode_blocked'],
  ] as const)('after expiry a %s licence resolves to %s / %s', async (expiryMode, allowedReason, blockedReason) => {
    const { now, installationId, envelope, keySet } = await issued(expiryMode);
    expect(envelope.payload.expiry_mode).toBe(expiryMode);
    const expired = evaluate(envelope, installationId, keySet, new Date(now.getTime() + 37 * DAY + 1000));
    expect(expired.state).toBe('EXPIRED');
    const resolve = createAccessResolver({ safeModeAllowed: new Set(['checkout']) });

    const kept = resolve(expired, { module: 'pos', action: 'checkout' });
    const other = resolve(expired, { module: 'pos', action: 'reports' });

    expect(kept.reason).toBe(allowedReason);
    expect(kept.allowed).toBe(expiryMode === 'safe_mode');
    expect(other.reason).toBe(blockedReason);
    expect(other.allowed).toBe(false);
  });

  it('accepts a licence with empty modules and limits (a lapsed hard_lock licence) as well-formed, never bad_format', async () => {
    const { now, installationId, envelope } = await issued();
    const pair = generateSigningKeyPair();
    const keySet: KeySet = {
      issued_at: now.toISOString(),
      keys: [{ key_id: 'empty-rights', public_key: pair.publicKey, active_from: new Date(now.getTime() - DAY).toISOString(), active_until: null }],
    };
    const empty: LicenseEnvelope = signLicense({ ...envelope.payload, modules: [], limits: {} }, { keyId: 'empty-rights', privateKeyPem: pair.privateKeyPem });

    expect(evaluate(empty, installationId, keySet, now).state).toBe('VALID');
  });

  it('is INVALID wrong_installation for the same envelope on another installation', async () => {
    const { now, envelope, keySet } = await issued();

    expect(evaluate(envelope, '00000000-0000-4000-8000-0000000000bb', keySet, now)).toEqual({
      state: 'INVALID',
      reason: 'wrong_installation',
    });
  });

  it('is INVALID when the same payload is signed by a key the trusted set does not know', async () => {
    const { now, installationId, envelope, keySet } = await issued();
    const stranger = generateSigningKeyPair();

    const sameId: LicenseEnvelope = signLicense(envelope.payload, { keyId: envelope.key_id, privateKeyPem: stranger.privateKeyPem });
    const otherId: LicenseEnvelope = signLicense(envelope.payload, { keyId: 'not-in-the-set', privateKeyPem: stranger.privateKeyPem });

    expect(evaluate(sameId, installationId, keySet, now)).toEqual({ state: 'INVALID', reason: 'bad_signature' });
    expect(evaluate(otherId, installationId, keySet, now)).toEqual({ state: 'INVALID', reason: 'unknown_key' });
  });

  it('is INVALID when a signed field is changed after signing', async () => {
    const { now, installationId, envelope, keySet } = await issued();
    const tampered = { ...envelope, payload: { ...envelope.payload, modules: [...envelope.payload.modules, 'admin'] } };

    expect(evaluate(tampered, installationId, keySet, now)).toEqual({ state: 'INVALID', reason: 'bad_signature' });
  });
});
