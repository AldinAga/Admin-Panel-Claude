import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, generateSigningKeyPair, type KeySet, type SignedKeySet } from '@platform/licensing';
import type { Pool } from 'pg';
import { Db, PG_POOL, withTransaction } from '../src/db/database.module';
import { issueLicense } from '../src/licenses/license-issuer';
import * as schema from '../src/db/schema';
import { hashCode } from '../src/installations/activation-code';
import { KEY_ROTATION_LOCK, KeysService } from '../src/keys/keys.service';
import { activationLapsedExpr } from '../src/subscriptions/period-ended';
import { createTestApp, loginToken, nonLoginAudit, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription, type Seed } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const HOUR = 3_600_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('installations and activation (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
  // A fresh, valid-looking installation key each call.
  const newPublicKey = () => generateSigningKeyPair().publicKey;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'activation-keys-e2e-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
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
    tokens.clear();
  });

  const rotateKeys = () => app.get(KeysService).rotate(SYSTEM_ACTOR);
  // One operator per role per test (the table is emptied before each test).
  const tokens = new Map<string, string>();
  async function login(role: string) {
    const known = tokens.get(role);
    if (known) return known;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const token = await loginToken(app, op);
    tokens.set(role, token);
    return token;
  }
  async function seedSub(opts: { status?: string; installations?: number | null } = {}): Promise<Seed> {
    const seed = await seedSubscription(db, { now: new Date(), status: opts.status });
    if (opts.installations !== undefined) {
      await db
        .update(schema.subscription)
        .set({ limitOverrides: { installations: opts.installations } })
        .where(eq(schema.subscription.id, seed.subscriptionId));
    }
    return seed;
  }
  const createInstallation = (token: string, subscriptionId: string, body: unknown = { kind: 'on_prem', name: 'Lokal 1' }) =>
    http().post(`/admin/v1/subscriptions/${subscriptionId}/installations`).set(bearer(token)).send(body as object);
  const activate = (body: unknown) => http().post('/v1/installations/activate').send(body as object);
  const installations = () => db.select().from(schema.installation);
  const codes = () => db.select().from(schema.activationCode);
  const audits = () => nonLoginAudit(db);
  const licenses = () => db.select().from(schema.license);

  async function pendingInstallation(subscriptionId?: string) {
    const seed = subscriptionId ? { subscriptionId, clientId: null as string | null } : await seedSub();
    const token = await login('owner');
    const res = await createInstallation(token, seed.subscriptionId).expect(201);
    return { token, seed, id: res.body.id as string, code: res.body.activationCode as string };
  }

  describe('POST /admin/v1/subscriptions/:id/installations', () => {
    it('sales creates a pending installation; the code is shown once, only its hash is stored, valid for 72 h', async () => {
      const seed = await seedSub();
      const token = await login('sales');
      const before = Date.now();
      const res = await createInstallation(token, seed.subscriptionId).expect(201);

      expect(res.body).toMatchObject({ subscriptionId: seed.subscriptionId, kind: 'on_prem', name: 'Lokal 1', status: 'pending' });
      expect(res.body.activationCode).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
      const [row] = await installations();
      expect(row).toMatchObject({ id: res.body.id, status: 'pending', publicKey: null });
      const [codeRow] = await codes();
      expect(codeRow.codeHash.equals(hashCode(res.body.activationCode))).toBe(true);
      expect(codeRow.usedAt).toBeNull();
      const ttl = codeRow.expiresAt.getTime() - before;
      expect(ttl).toBeGreaterThan(72 * HOUR - 60_000);
      expect(ttl).toBeLessThan(72 * HOUR + 60_000);
      expect(res.body.activationCodeExpiresAt).toBe(codeRow.expiresAt.toISOString());

      // The plaintext appears nowhere that is stored: not in the code row, not in the audit trail.
      expect(JSON.stringify(codeRow)).not.toContain(res.body.activationCode);
      const [audit] = await audits();
      expect(audit).toMatchObject({ actorType: 'operator', actorId: expect.any(String), action: 'installation.create', entityId: row.id, before: null });
      expect(JSON.stringify(audit)).not.toContain(res.body.activationCode);
    });

    it.each(['support', 'finance', 'readonly'])('%s lacks installation.create: 403 and nothing is written', async (role) => {
      const seed = await seedSub();
      const res = await createInstallation(await login(role), seed.subscriptionId);
      expect(res.status).toBe(403);
      expect(await installations()).toHaveLength(0);
      expect(await codes()).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });

    it('no session: 401', async () => {
      const seed = await seedSub();
      await http().post(`/admin/v1/subscriptions/${seed.subscriptionId}/installations`).send({ kind: 'on_prem', name: 'x' }).expect(401);
    });

    it('validates the body: unknown field, bad kind, empty name -> 422; unknown subscription -> 404; nothing written', async () => {
      const seed = await seedSub();
      const token = await login('owner');
      expect((await createInstallation(token, seed.subscriptionId, { kind: 'on_prem', name: 'a', id: 'x' })).body.code).toBe('unknown_field');
      expect((await createInstallation(token, seed.subscriptionId, { kind: 'cloud', name: 'a' })).body.code).toBe('invalid_kind');
      expect((await createInstallation(token, seed.subscriptionId, { kind: 'hosted', name: '  ' })).status).toBe(422);
      const missing = await createInstallation(token, '00000000-0000-4000-8000-0000000000aa');
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('subscription_not_found');
      expect((await createInstallation(token, 'not-a-uuid')).status).toBe(404);
      expect(await installations()).toHaveLength(0);
    });

    it('over the limit: 409 installation_limit; a revoked installation frees its slot, a pending one holds it', async () => {
      const seed = await seedSub(); // built-in default: one installation
      const token = await login('owner');
      const first = await createInstallation(token, seed.subscriptionId).expect(201);
      const refused = await createInstallation(token, seed.subscriptionId);
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('installation_limit');
      expect(await installations()).toHaveLength(1);
      expect(await audits()).toHaveLength(1);

      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, first.body.id));
      await createInstallation(token, seed.subscriptionId).expect(201);
    });

    it('an unlimited (null) installations limit never refuses', async () => {
      const seed = await seedSub({ installations: null });
      const token = await login('owner');
      for (let i = 0; i < 3; i++) await createInstallation(token, seed.subscriptionId).expect(201);
    });

    it.each(['past_due', 'suspended', 'cancelled'])('a %s subscription gets no installation: 409 subscription_not_live', async (status) => {
      const seed = await seedSub({ status });
      const res = await createInstallation(await login('owner'), seed.subscriptionId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('subscription_not_live');
      expect(await installations()).toHaveLength(0);
    });

    it('an active subscription whose period has ended gets no installation (409 subscription_not_live); a running period does', async () => {
      const seed = await seedSub();
      const token = await login('owner');
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      const res = await createInstallation(token, seed.subscriptionId);
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await installations()).toHaveLength(0);

      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() + HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      await createInstallation(token, seed.subscriptionId).expect(201);
    });

    it('a trial whose period has ended gets no installation (409); the check is not limited to status active', async () => {
      const seed = await seedSub({ status: 'trial' });
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      const res = await createInstallation(await login('owner'), seed.subscriptionId);
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await installations()).toHaveLength(0);
    });

    it('a subscription whose cancel_at has arrived gets no installation even with a running period and status active; a future cancel_at does', async () => {
      const seed = await seedSub();
      const token = await login('owner');
      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      const res = await createInstallation(token, seed.subscriptionId);
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await installations()).toHaveLength(0);

      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() + HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      await createInstallation(token, seed.subscriptionId).expect(201);
    });

    it('a trial subscription is live', async () => {
      const seed = await seedSub({ status: 'trial' });
      await createInstallation(await login('owner'), seed.subscriptionId).expect(201);
    });

    it('two parallel creations at limit 1: exactly one 201 and one 409 installation_limit (repeated)', async () => {
      for (let round = 0; round < 5; round++) {
        await resetDb(db);
        tokens.clear();
        const owner = await login('owner');
        const seed = await seedSub();
        const results = await Promise.all([
          createInstallation(owner, seed.subscriptionId, { kind: 'on_prem', name: 'A' }),
          createInstallation(owner, seed.subscriptionId, { kind: 'hosted', name: 'B' }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(results.find((r) => r.status === 409)!.body.code).toBe('installation_limit');
        expect(await installations()).toHaveLength(1);
        expect(await codes()).toHaveLength(1);
      }
    });
  });

  describe('POST /v1/installations/activate', () => {
    it('activation resets the heartbeat seq so a reinstalled client counting from 1 is not ignored', async () => {
      await rotateKeys();
      const { id, code } = await pendingInstallation();
      await db.update(schema.installation).set({ lastHeartbeatSeq: 4000 }).where(eq(schema.installation.id, id));
      await activate({ code, publicKey: newPublicKey() }).expect(200);
      expect((await installations())[0].lastHeartbeatSeq).toBeNull();
    });

    it('activates with the code, binds the key, and returns a licence a verifier rates VALID with the returned key set', async () => {
      await rotateKeys();
      const { id, code, seed } = await pendingInstallation();
      const publicKey = newPublicKey();

      const res = await activate({ code, publicKey }).expect(200);

      expect(res.body.installationId).toBe(id);
      const keySet = res.body.keySet as SignedKeySet;
      const trusted: KeySet = { issued_at: keySet.payload.issued_at, keys: keySet.payload.keys };
      const ev = evaluateLicense({ envelope: res.body.license, installationId: res.body.installationId, keySet: trusted, memory: EMPTY_MEMORY, now: new Date() });
      expect(ev.state).toBe('VALID');
      if (ev.state !== 'VALID') throw new Error('unreachable');
      expect(ev.payload).toMatchObject({ installation_id: id, client_id: seed.clientId, revision: 1 });
      // Another installation id must not verify the same licence.
      expect(
        evaluateLicense({ envelope: res.body.license, installationId: '00000000-0000-4000-8000-0000000000bb', keySet: trusted, memory: EMPTY_MEMORY, now: new Date() }),
      ).toEqual({ state: 'INVALID', reason: 'wrong_installation' });

      const [row] = await installations();
      expect(row).toMatchObject({ status: 'active', publicKey });
      expect((await codes())[0].usedAt).not.toBeNull();
      expect(await licenses()).toHaveLength(1);
      const activation = (await audits()).find((a) => a.action === 'installation.activate')!;
      expect(activation).toMatchObject({ actorType: 'system', actorId: null, entityType: 'installation', entityId: id });
      expect(activation.before).toEqual({ status: 'pending' });
      expect(activation.after).toMatchObject({ status: 'active', publicKey, licenseRevision: 1 });
    });

    it('needs no operator session (public route) and accepts the code as typed from a printout', async () => {
      await rotateKeys();
      const { code } = await pendingInstallation();
      const typed = `${code.slice(0, 5)}-${code.slice(5)}`.toLowerCase();
      await activate({ code: ` ${typed} `, publicKey: newPublicKey() }).expect(200);
    });

    it('a second attempt with the same code is 409 activation_code_used and changes nothing', async () => {
      await rotateKeys();
      const { code } = await pendingInstallation();
      const firstKey = newPublicKey();
      await activate({ code, publicKey: firstKey }).expect(200);
      const again = await activate({ code, publicKey: newPublicKey() });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe('activation_code_used');
      const [row] = await installations();
      expect(row.publicKey).toBe(firstKey);
      expect(await licenses()).toHaveLength(1);
    });

    it('a retry with the same code and the same key (lost response) returns the same licence again, writes nothing; another key stays 409', async () => {
      await rotateKeys();
      const { code, id } = await pendingInstallation();
      const key = newPublicKey();
      const first = await activate({ code, publicKey: key }).expect(200);
      const retry = await activate({ code, publicKey: key });
      expect(retry.status).toBe(200);
      expect(retry.body.installationId).toBe(id);
      expect(retry.body.license).toEqual(first.body.license);
      expect(await licenses()).toHaveLength(1);
      expect((await audits()).filter((a) => a.action === 'installation.activate')).toHaveLength(1);
      const other = await activate({ code, publicKey: newPublicKey() });
      expect(other.status).toBe(409);
      expect(other.body.code).toBe('activation_code_used');
    });

    it('the same-key retry is refused once the code has expired or the installation was revoked', async () => {
      await rotateKeys();
      const seed = await seedSub({ installations: 2 });
      const a = await pendingInstallation(seed.subscriptionId);
      const b = await pendingInstallation(seed.subscriptionId);
      const ka = newPublicKey();
      const kb = newPublicKey();
      await activate({ code: a.code, publicKey: ka }).expect(200);
      await activate({ code: b.code, publicKey: kb }).expect(200);
      await db.update(schema.activationCode).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.activationCode.codeHash, hashCode(a.code)));
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, b.id));
      for (const [code, publicKey] of [[a.code, ka], [b.code, kb]] as const) {
        const res = await activate({ code, publicKey });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('activation_code_used');
      }
    });

    it('with two licence revisions stored, the same-key retry returns the newest one', async () => {
      await rotateKeys();
      const { code, id } = await pendingInstallation();
      const key = newPublicKey();
      await activate({ code, publicKey: key }).expect(200);
      const second = await withTransaction(db, (tx) => issueLicense(tx, id, app.get(KeysService)));
      expect(second.revision).toBe(2);
      const retry = await activate({ code, publicKey: key }).expect(200);
      expect(retry.body.license).toEqual(second.envelope);
      expect(await licenses()).toHaveLength(2);
    });

    it('the same-key retry is refused while the subscription is suspended', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      const key = newPublicKey();
      await activate({ code, publicKey: key }).expect(200);
      await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, seed.subscriptionId));
      const res = await activate({ code, publicKey: key });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('activation_code_used');
    });

    it('an expired code is the same 409 with the same message as a used one, and its installation stays pending', async () => {
      await rotateKeys();
      const seed = await seedSub({ installations: 2 });
      const spent = await pendingInstallation(seed.subscriptionId);
      const stale = await pendingInstallation(seed.subscriptionId);
      await activate({ code: spent.code, publicKey: newPublicKey() }).expect(200);
      const used = await activate({ code: spent.code, publicKey: newPublicKey() });
      await db.update(schema.activationCode).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.activationCode.codeHash, hashCode(stale.code)));

      const expired = await activate({ code: stale.code, publicKey: newPublicKey() });
      expect(expired.status).toBe(409);
      expect(expired.body).toEqual(used.body);
      expect(expired.body.code).toBe('activation_code_used');
      expect((await installations()).find((i) => i.id === stale.id)).toMatchObject({ status: 'pending', publicKey: null });
      expect((await codes()).find((c) => c.codeHash.equals(hashCode(stale.code)))!.usedAt).toBeNull();
    });

    it('an unknown code is 404 activation_code_unknown', async () => {
      await rotateKeys();
      const res = await activate({ code: 'ABCDEFGH23', publicKey: newPublicKey() });
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('activation_code_unknown');
    });

    it('two parallel requests with one code: exactly one 200 and one 409 activation_code_used, one key bound (repeated)', async () => {
      await rotateKeys();
      for (let round = 0; round < 5; round++) {
        await resetDb(db);
        tokens.clear();
        await rotateKeys();
        const { id, code } = await pendingInstallation();
        const k1 = newPublicKey();
        const k2 = newPublicKey();
        const results = await Promise.all([activate({ code, publicKey: k1 }), activate({ code, publicKey: k2 })]);
        expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
        const loser = results.find((r) => r.status === 409)!;
        expect(loser.body.code).toBe('activation_code_used');
        const winnerKey = results[0].status === 200 ? k1 : k2;
        const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, id));
        expect(row.publicKey).toBe(winnerKey);
        expect(await licenses()).toHaveLength(1);
        expect((await audits()).filter((a) => a.action === 'installation.activate')).toHaveLength(1);
      }
    });

    it('activating one code leaves another installation of the same subscription untouched', async () => {
      await rotateKeys();
      const seed = await seedSub({ installations: 2 });
      const a = await pendingInstallation(seed.subscriptionId);
      const b = await pendingInstallation(seed.subscriptionId);
      await activate({ code: a.code, publicKey: newPublicKey() }).expect(200);
      const rows = await installations();
      expect(rows.find((r) => r.id === a.id)!.status).toBe('active');
      expect(rows.find((r) => r.id === b.id)).toMatchObject({ status: 'pending', publicKey: null });
    });

    it.each([
      ['missing', undefined],
      ['not a string', 42],
      ['31 bytes', Buffer.alloc(31, 1).toString('base64url')],
      ['standard base64', Buffer.alloc(32, 0xfb).toString('base64')],
    ])('a %s public key is 422 invalid_public_key and the code is not spent', async (_label, publicKey) => {
      await rotateKeys();
      const { code } = await pendingInstallation();
      const res = await activate({ code, publicKey });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('invalid_public_key');
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0].status).toBe('pending');
    });

    it('a malformed body is 422 and nothing changes', async () => {
      await rotateKeys();
      await pendingInstallation();
      expect((await activate({ publicKey: newPublicKey() })).status).toBe(422);
      expect((await activate({ code: 'ABCDEFGH23', publicKey: newPublicKey(), extra: 1 })).body.code).toBe('unknown_field');
      expect((await codes())[0].usedAt).toBeNull();
    });

    it('an installation revoked while pending cannot be activated: 409 installation_not_pending, code and row unchanged', async () => {
      await rotateKeys();
      const { id, code } = await pendingInstallation();
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, id));

      const res = await activate({ code, publicKey: newPublicKey() });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('installation_not_pending');
      const [row] = await installations();
      expect(row).toMatchObject({ status: 'revoked', publicKey: null });
      expect(await licenses()).toHaveLength(0);
    });

    it.each(['past_due', 'suspended', 'cancelled'])(
      'a subscription that became %s after the code was issued refuses activation: 409 subscription_not_live, nothing spent or written',
      async (status) => {
        await rotateKeys();
        const { code, seed } = await pendingInstallation();
        await db.update(schema.subscription).set({ status }).where(eq(schema.subscription.id, seed.subscriptionId));
        const auditsBefore = (await audits()).length;

        const res = await activate({ code, publicKey: newPublicKey() });
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('subscription_not_live');
        expect((await codes())[0].usedAt).toBeNull();
        expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
        expect(await licenses()).toHaveLength(0);
        expect(await audits()).toHaveLength(auditsBefore);

        // Back to live: the very same code still works.
        await db.update(schema.subscription).set({ status: 'active' }).where(eq(schema.subscription.id, seed.subscriptionId));
        await activate({ code, publicKey: newPublicKey() }).expect(200);
      },
    );

    it('an active subscription whose period ended after the code was issued refuses activation: 409, code not spent, installation pending; the SAME code works once the period is extended', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      const auditsBefore = (await audits()).length;

      const res = await activate({ code, publicKey: newPublicKey() });
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
      expect(await licenses()).toHaveLength(0);
      expect(await audits()).toHaveLength(auditsBefore);

      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() + HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      await activate({ code, publicKey: newPublicKey() }).expect(200);
    });

    it('a trial whose period ended after the code was issued refuses activation (409, code not spent); the status alone is not what is checked', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      await db.update(schema.subscription).set({ status: 'trial', currentPeriodEnd: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));

      const res = await activate({ code, publicKey: newPublicKey() });
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
    });

    it('a cancel_at that has arrived refuses activation (409, code not spent) with a running period; a future cancel_at activates', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() - HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      const res = await activate({ code, publicKey: newPublicKey() });
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect((await codes())[0].usedAt).toBeNull();

      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() + HOUR) }).where(eq(schema.subscription.id, seed.subscriptionId));
      await activate({ code, publicKey: newPublicKey() }).expect(200);
    });

    // Holds the key-rotation lock exclusively, so activate() queues behind it with its transaction
    // (and its now()) already started. Proof that the request is waiting comes from pg_locks, not a sleep.
    // The wait is attributed to the request by pid: only a lock wait of a backend other than the holder
    // counts (the holder's own session never waits on its lock, but any other backend could).
    async function behindRotationLock(fire: () => Promise<unknown>, whileWaiting: () => Promise<void>) {
      const rotation = await app.get<Pool>(PG_POOL).connect();
      let pending: Promise<unknown> | undefined;
      try {
        await rotation.query('BEGIN');
        await rotation.query('SELECT pg_advisory_xact_lock($1)', [KEY_ROTATION_LOCK]);
        const { rows: [me] } = await rotation.query('SELECT pg_backend_pid() AS pid');
        // supertest sends only when awaited; Promise.resolve starts it now.
        pending = Promise.resolve(fire());
        for (let i = 0; ; i++) {
          const { rows } = await rotation.query(
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND NOT granted AND pid <> $2",
            [KEY_ROTATION_LOCK, me.pid],
          );
          if (rows.length > 0) break;
          if (i > 200) throw new Error('the activation never queued behind the rotation lock');
          await sleep(25);
        }
        await whileWaiting();
        await rotation.query('ROLLBACK');
        return await pending;
      } finally {
        // Release the lock first (else the request never ends), then always await the request, also
        // when the loop or whileWaiting threw: a request left running would deadlock the next test.
        await rotation.query('ROLLBACK').catch(() => undefined);
        rotation.release();
        await pending?.catch(() => undefined);
      }
    }

    it('an activation queued behind the key-rotation lock while the period runs out: 409, nothing spent (the period is read after the wait)', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      const res = (await behindRotationLock(
        () => activate({ code, publicKey: newPublicKey() }),
        async () => {
          // The period is still running at BEGIN (now() would say so) and over by the time the lock is released.
          await db.execute(sql`UPDATE subscription SET current_period_end = clock_timestamp() + interval '300 milliseconds' WHERE id = ${seed.subscriptionId}`);
          await sleep(600);
        },
      )) as { status: number; body: { code: string } };
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
      expect(await licenses()).toHaveLength(0);
    });

    it('a code that expires while its activation is queued behind the key-rotation lock is refused: 409 activation_code_used (expiry is read after the wait)', async () => {
      await rotateKeys();
      const { code, id } = await pendingInstallation();
      const res = (await behindRotationLock(
        () => activate({ code, publicKey: newPublicKey() }),
        async () => {
          await db.execute(sql`UPDATE activation_code SET expires_at = clock_timestamp() + interval '300 milliseconds' WHERE installation_id = ${id}`);
          await sleep(600);
        },
      )) as { status: number; body: { code: string } };
      expect([res.status, res.body.code]).toEqual([409, 'activation_code_used']);
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
    });

    // Holds a row lock on the installation. After its period check, activate() has only one thing left to wait
    // for: the UPDATE of that row. `whileBlocked` runs once the request is queued there (detected by another
    // backend's not-granted transactionid lock in pg_locks, so the period check has certainly happened).
    // The row is released afterwards and the request's response returned; it is always awaited, also on a throw.
    async function behindInstallationRow(id: string, fire: () => Promise<unknown>, whileBlocked: () => Promise<void>) {
      const holder = await app.get<Pool>(PG_POOL).connect();
      let pending: Promise<unknown> | undefined;
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM installation WHERE id = $1 FOR UPDATE', [id]);
        const { rows: [me] } = await holder.query('SELECT pg_backend_pid() AS pid');
        pending = Promise.resolve(fire());
        for (let i = 0; ; i++) {
          const { rows } = await holder.query("SELECT 1 FROM pg_locks WHERE locktype = 'transactionid' AND NOT granted AND pid <> $1", [me.pid]);
          if (rows.length > 0) break;
          if (i > 200) throw new Error('the activation never queued behind the installation row');
          await sleep(25);
        }
        await whileBlocked();
        await holder.query('ROLLBACK');
        return await pending;
      } finally {
        await holder.query('ROLLBACK').catch(() => undefined);
        holder.release();
        await pending?.catch(() => undefined);
      }
    }

    // Outcome, by the code: the period is checked on the database clock, then re-checked on a fresh clock after
    // the installation UPDATE (the only wait left). If the period has ended by then the activation is refused
    // (409 subscription_not_live) and the whole transaction rolls back: no licence, code not spent, installation
    // pending. Without the second check the licence would be written with issued_at = the first check and
    // valid_until = a period end already in the past, an active installation the client sees as expired.
    // Mutation killed: removing the re-check turns this 409 into a 200 with a licence.
    it('the period ends while the activation waits for the installation row: 409, no licence, code not spent, installation pending', async () => {
      await rotateKeys();
      const { code, id, seed } = await pendingInstallation();
      // Running at the check (it comes well within 6 s), over before the row lock is released.
      await db.execute(sql`UPDATE subscription SET current_period_end = clock_timestamp() + interval '6 seconds' WHERE id = ${seed.subscriptionId}`);
      const res = (await behindInstallationRow(
        id,
        () => activate({ code, publicKey: newPublicKey() }),
        async () => {
          for (let i = 0; ; i++) {
            const { rows } = await db.execute<{ over: boolean }>(sql`SELECT clock_timestamp() > current_period_end AS over FROM subscription WHERE id = ${seed.subscriptionId}`);
            if (rows[0].over) break;
            if (i > 600) throw new Error('the period never ended');
            await sleep(25);
          }
        },
      )) as { status: number; body: { code: string } };
      expect([res.status, res.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await licenses()).toHaveLength(0);
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
    }, 30_000);

    it('a running period that is waited through still activates: 200, issued_at strictly before valid_until', async () => {
      await rotateKeys();
      const { code, id } = await pendingInstallation();
      const res = (await behindInstallationRow(id, () => activate({ code, publicKey: newPublicKey() }), async () => { await sleep(300); })) as { status: number };
      expect(res.status).toBe(200);
      const [lic] = await licenses();
      expect(lic.issuedAt.getTime()).toBeLessThan(lic.validUntil.getTime());
      expect((await installations())[0].status).toBe('active');
    });

    // Mutation killed: removing FOR SHARE from the owner query, or weakening it to FOR KEY SHARE. While the
    // activation is queued, a second session that wants to change the subscription row must not get it. FOR NO
    // KEY UPDATE is the lock a plain UPDATE that leaves the key alone (such as writing current_period_end) takes;
    // it conflicts with FOR SHARE but not with FOR KEY SHARE (FOR UPDATE would conflict with both, so it could
    // not tell them apart). NOWAIT turns the conflict into 55P03 (lock_not_available); without the share lock the
    // row is free and the statement succeeds.
    it('the activation holds the subscription row FOR SHARE while it waits: a period write (FOR NO KEY UPDATE) is refused', async () => {
      await rotateKeys();
      const { code, id, seed } = await pendingInstallation();
      let nowaitCode: string | undefined;
      const res = (await behindInstallationRow(
        id,
        () => activate({ code, publicKey: newPublicKey() }),
        async () => {
          const other = await app.get<Pool>(PG_POOL).connect();
          try {
            await other.query('SELECT 1 FROM subscription WHERE id = $1 FOR NO KEY UPDATE NOWAIT', [seed.subscriptionId]);
          } catch (err) {
            nowaitCode = (err as { code?: string }).code;
          } finally {
            other.release();
          }
        },
      )) as { status: number };
      expect(nowaitCode).toBe('55P03');
      expect(res.status).toBe(200);
    });

    // The activation predicate on a fixed clock T = 00:00:00.000300: the period must end MORE than 1 ms after it
    // (the issuer works on millisecond Dates and calls period_end <= issued_at expired, so a microsecond tie must
    // count as ended). Mutations killed: `<` against the bare clock (the T and T+0.9 ms rows), dropping the NULL
    // fail-closed (the null row), dropping the cancel_at branch (the cancel rows).
    it('activationLapsedExpr: a period ending within 1 ms of the clock counts as ended, 1 ms or more later does not; NULL is ended; cancel_at keeps <=', async () => {
      const T = '2026-01-01T00:00:00.000300Z';
      const lapsed = async (periodEnd: string | null, cancelAt: string | null = null) =>
        (
          await db.execute<{ l: boolean }>(
            sql`SELECT ${activationLapsedExpr(sql`${T}::timestamptz`, sql`${periodEnd}::timestamptz`, sql`${cancelAt}::timestamptz`)} AS l`,
          )
        ).rows[0].l;
      expect(await lapsed('2026-01-01T00:00:00.000299Z')).toBe(true); // before the clock
      expect(await lapsed(T)).toBe(true); // tie
      expect(await lapsed('2026-01-01T00:00:00.001200Z')).toBe(true); // 0.9 ms after
      expect(await lapsed('2026-01-01T00:00:00.001300Z')).toBe(false); // exactly 1 ms after
      expect(await lapsed('2026-01-01T00:00:00.001301Z')).toBe(false);
      expect(await lapsed(null)).toBe(true);
      const far = '2026-06-01T00:00:00Z';
      expect(await lapsed(far, T)).toBe(true); // cancel_at == clock
      expect(await lapsed(far, '2026-01-01T00:00:00.000301Z')).toBe(false);
      expect(await lapsed(far, null)).toBe(false);
    });

    it('a trial subscription activates', async () => {
      await rotateKeys();
      const { code, seed } = await pendingInstallation();
      await db.update(schema.subscription).set({ status: 'trial' }).where(eq(schema.subscription.id, seed.subscriptionId));
      await activate({ code, publicKey: newPublicKey() }).expect(200);
    });

    it('if issuing fails (no signing key: 503) the code stays unused, the installation pending, nothing is audited', async () => {
      // No rotation: there is no key to sign with.
      const { code } = await pendingInstallation();
      const createAudits = (await audits()).length;

      const res = await activate({ code, publicKey: newPublicKey() });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('no_signing_key');
      expect((await codes())[0].usedAt).toBeNull();
      expect((await installations())[0]).toMatchObject({ status: 'pending', publicKey: null });
      expect(await licenses()).toHaveLength(0);
      expect(await audits()).toHaveLength(createAudits);

      // Once a key exists the very same code works.
      await rotateKeys();
      await activate({ code, publicKey: newPublicKey() }).expect(200);
    });
  });

  describe('activation throttle', () => {
    it('per IP, at production defaults: requests 1-10 pass (6-10 prove activate does not spend the 5/min login bucket), the 11th is 429 even with a valid code', async () => {
      await app.close();
      // No limit overrides: the real 5/min ip, 10/15min email and 10/min activation buckets.
      ({ app, db } = await createTestApp([], { throttle: {} }));
      await rotateKeys();
      const { code } = await pendingInstallation();
      const statuses: number[] = [];
      for (let i = 0; i < 10; i++) {
        statuses.push((await activate({ code: 'ZZZZZZZZZZ', publicKey: newPublicKey() })).status);
      }
      // Unknown code each time: 404 from the handler, never 429 from a throttle.
      expect(statuses).toEqual(Array(10).fill(404));
      const blocked = await activate({ code, publicKey: newPublicKey() });
      expect(blocked.status).toBe(429);
      expect(blocked.body.code).toBe('rate_limited');
      expect((await codes())[0].usedAt).toBeNull();
    });
  });
});
