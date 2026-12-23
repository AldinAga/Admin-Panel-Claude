import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import {
  EMPTY_MEMORY,
  evaluateLicense,
  generateSigningKeyPair,
  walkKeyChain,
  type KeySet,
  type LicenseEnvelope,
  type SignedKeySet,
  type VerifierMemory,
} from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { LICENSE_FRESHNESS_MS } from '../src/installation-api/installation-api.service';
import { issueLicense } from '../src/licenses/license-issuer';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { DAY } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// One licence, whole life, through the real operator endpoints and the real installation API, verified the
// way a consumer does it (vendored @platform/licensing 0.9.2): the trust root is the key set the activation
// handed out, later sets are walked from GET /v1/keys?since= (walkKeyChain), every envelope goes through
// evaluateLicense with the verifier memory carried from step to step. Neighbours cover each piece alone
// (license-cause-chain, installation-api, outbox-revoked); this spec is the one continuous story.
// Docs: docs/license-state-matrix.md, docs/installation-api.md.

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const HOUR = 3_600_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('licence life: client to revoked installation (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-lifecycle-keys-e2e-'));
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
  });

  const licensesOf = (id: string) => db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision);

  it('create client, plan, subscription, installation; activate; heartbeat; GET 200/304; freshness; suspend; reactivate; cancel; revoke', async () => {
    const owner = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const bearer = { Authorization: `Bearer ${await loginToken(app, owner)}` };

    // --- 1. client, plan (modules + limits), subscription: all through the operator endpoints ---
    // The product and its catalogue (modules, limit types) are inserted directly, as every neighbour spec does.
    const [product] = await db.insert(schema.product).values({ key: 'kasa', name: 'Kasa', leaseDays: 30, graceDays: 7 }).returning();
    await db.insert(schema.productModule).values([
      { productId: product.id, key: 'pos', name: 'POS', core: true },
      { productId: product.id, key: 'kds', name: 'KDS' },
      { productId: product.id, key: 'reports', name: 'Reports' },
    ]);
    await db.insert(schema.productLimitType).values({ productId: product.id, key: 'sms', name: 'SMS', unit: 'count' });
    const client = (await http().post('/admin/v1/clients').set(bearer).send({ name: 'Kafe Centar' }).expect(201)).body;
    const plan = (
      await http()
        .post(`/admin/v1/products/${product.id}/plans`)
        .set(bearer)
        .send({ name: 'Standard', modules: ['kds', 'reports'], limits: { sms: 100 }, priceMinor: 500000, currency: 'RSD', period: 'month' })
        .expect(201)
    ).body;
    const sub = (
      await http()
        .post(`/admin/v1/clients/${client.id}/subscriptions`)
        .set(bearer)
        .send({
          planId: plan.id,
          status: 'active',
          currentPeriodStart: new Date(Date.now() - DAY).toISOString(),
          currentPeriodEnd: new Date(Date.now() + 60 * DAY).toISOString(),
        })
        .expect(201)
    ).body;
    const patchStatus = (status: string, seen: string) =>
      http().patch(`/admin/v1/clients/${client.id}/subscriptions/${sub.id}`).set(bearer).send({ status, reason: 'PRIVATE-REASON jmbg 0101990', expectedStatus: seen });
    const seed = { clientId: client.id as string, productId: product.id, productKey: 'kasa', planId: plan.id as string, subscriptionId: sub.id as string };

    // --- 2. installation requested, then activated with the installation's own key ---
    const requested = (await http().post(`/admin/v1/subscriptions/${sub.id}/installations`).set(bearer).send({ kind: 'on_prem', name: 'Lokal' }).expect(201)).body;
    expect(requested).toMatchObject({ status: 'pending', subscriptionId: sub.id });
    const pair = generateSigningKeyPair();
    const activated = (await http().post('/v1/installations/activate').send({ code: requested.activationCode, publicKey: pair.publicKey }).expect(200)).body;
    const inst: ActivatedInstallation = { installationId: activated.installationId, subscriptionId: sub.id, seed, privateKeyPem: pair.privateKeyPem, publicKey: pair.publicKey };
    expect(inst.installationId).toBe(requested.id);

    // --- what a consumer does: pinned root = the key set of the activation; later sets by walkKeyChain ---
    const root: KeySet = { issued_at: (activated.keySet as SignedKeySet).payload.issued_at, keys: (activated.keySet as SignedKeySet).payload.keys };
    expect((await http().get('/v1/keys').expect(200)).body).toEqual(activated.keySet);
    const memory: Record<string, VerifierMemory> = {};
    async function rate(env: LicenseEnvelope, installationId = inst.installationId, expected: 'VALID' | 'EXPIRED' = 'VALID') {
      const chain = await walkKeyChain({
        start: root,
        fetchSince: async (since) => (await http().get('/v1/keys').query({ since }).expect(200)).body,
      });
      const ev = evaluateLicense({ envelope: env, installationId, keySet: chain.trusted, memory: memory[installationId] ?? EMPTY_MEMORY, now: new Date() });
      expect(ev).toMatchObject({ state: expected }); // an INVALID shows its reason here
      if (ev.state === 'INVALID') throw new Error(ev.reason);
      memory[installationId] = ev.memory;
      expect(ev.payload).toEqual(env.payload);
      return ev;
    }

    const getLicense = (i: ActivatedInstallation, extra: Record<string, string> = {}) => {
      const r = signedRequest(i, { path: '/v1/license' });
      return http().get(r.path).set({ ...r.headers, ...extra } as Record<string, string>);
    };
    const heartbeat = (i: ActivatedInstallation, body: object) => {
      const raw = JSON.stringify(body);
      const r = signedRequest(i, { method: 'POST', path: '/v1/heartbeat', body: raw });
      return http().post(r.path).set(r.headers as Record<string, string>).set('Content-Type', 'application/json').send(raw);
    };
    const adminView = async () => (await http().get(`/admin/v1/installations/${inst.installationId}`).set(bearer).expect(200)).body;

    // Fields every revision must carry, whatever the status.
    const identity = { type: 'license', client_id: client.id, product: 'kasa', installation_id: inst.installationId, expiry_mode: 'hard_lock', claims: {} };
    const seen: Array<{ revision: number; licenseId: string; issuedAt: string }> = [];
    const remember = (p: LicenseEnvelope['payload']) => {
      const last = seen[seen.length - 1];
      if (last) {
        expect(p.revision).toBeGreaterThan(last.revision); // strictly increasing
        expect(Date.parse(p.issued_at)).toBeGreaterThan(Date.parse(last.issuedAt));
        expect(seen.map((s) => s.licenseId)).not.toContain(p.license_id);
      }
      seen.push({ revision: p.revision, licenseId: p.license_id, issuedAt: p.issued_at });
    };
    const active = { subscription_status: 'active', modules: ['kds', 'pos', 'reports'], limits: { sms: 100 } };
    const sorted = (m: string[]) => [...m].sort();

    // --- 3. activation: first licence, revision 1, VALID ---
    const env1 = activated.license as LicenseEnvelope;
    expect(env1.format).toBe(1);
    expect(env1.payload).toMatchObject({ ...identity, revision: 1, subscription_status: 'active', limits: { sms: 100 } });
    expect(env1.payload.license_id).toMatch(UUID);
    expect(sorted(env1.payload.modules)).toEqual(active.modules);
    const issued1 = Date.parse(env1.payload.issued_at);
    expect(Date.parse(env1.payload.valid_until) - issued1).toBe(30 * DAY);
    expect(Date.parse(env1.payload.grace_until) - Date.parse(env1.payload.valid_until)).toBe(7 * DAY);
    await rate(env1);
    remember(env1.payload);
    expect((await adminView()).lastHeartbeatAt).toBeNull();

    // --- 4. heartbeat: stamps the liveness, answers the latest revision and the server time ---
    const before = Date.now();
    const hb = await heartbeat(inst, { version: '1.2.3' }).expect(200);
    expect(hb.headers['cache-control']).toBe('no-store');
    expect(hb.body).toMatchObject({ latestRevision: 1, metricsDropped: 0 });
    expect(Math.abs(Date.parse(hb.body.serverTime) - Date.now())).toBeLessThan(60_000);
    const viewed = await adminView();
    expect(Date.parse(viewed.lastHeartbeatAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(viewed).toMatchObject({ latestRevision: 1, version: '1.2.3' });

    // --- 5. GET /v1/license: 200 envelope with ETag, then 304 for the same tag ---
    const got = await getLicense(inst).expect(200);
    expect(got.body).toEqual(env1);
    expect(got.headers.etag).toBe('"1"');
    expect(got.headers['cache-control']).toBe('private, no-cache');
    await rate(got.body);
    const notModified = await getLicense(inst, { 'If-None-Match': '"1"' }).expect(304);
    expect(notModified.headers.etag).toBe('"1"');
    expect(notModified.text).toBe('');
    expect((await getLicense(inst, { 'If-None-Match': '"0"' }).expect(200)).body.payload.revision).toBe(1);

    // --- 6. the 1 h freshness path, once, on a sibling installation of the same subscription ---
    // Revision 1 is issued 2 h in the past (the signing key is moved back first, or the issuer would clamp
    // issued_at up to the key's start; the fixture does the same). GET re-signs it: new issued_at, SAME term.
    const sibling = await activatedInstallation(db, keys, { seed, withLicense: false });
    const at = new Date(Date.now() - 2 * HOUR);
    await db.update(schema.signingKey).set({ activeFrom: new Date(at.getTime() - HOUR) });
    await db.transaction((tx) => issueLicense(tx, sibling.installationId, keys, at));
    const resigned = await getLicense(sibling).expect(200);
    expect(resigned.body.payload).toMatchObject({ ...identity, installation_id: sibling.installationId, revision: 2, subscription_status: 'active' });
    const [old, fresh] = await licensesOf(sibling.installationId);
    expect(fresh.issuedAt.getTime()).toBeGreaterThan(old.issuedAt.getTime() + LICENSE_FRESHNESS_MS);
    expect(fresh.validUntil.getTime()).toBe(old.validUntil.getTime());
    expect((fresh.envelope as LicenseEnvelope).payload.grace_until).toBe((old.envelope as LicenseEnvelope).payload.grace_until);
    await rate(resigned.body, sibling.installationId);
    expect((await getLicense(sibling).expect(200)).body.payload.revision).toBe(2); // no second re-sign inside the hour

    // --- 7. suspend: heartbeat sees the new revision, the licence is signed 'suspended' with no modules ---
    await patchStatus('suspended', 'active').expect(200);
    expect((await heartbeat(inst, { version: '1.2.4' }).expect(200)).body.latestRevision).toBe(2);
    const suspended = await getLicense(inst, { 'If-None-Match': '"1"' }).expect(200); // old tag: a new licence, not a 304
    expect(suspended.headers.etag).toBe('"2"');
    expect(suspended.body.payload).toMatchObject({ ...identity, revision: 2, subscription_status: 'suspended', modules: [], limits: {} });
    // The operator's reason may hold personal data: it is audit-only and never travels in a signed licence.
    expect(JSON.stringify(suspended.body)).not.toContain('PRIVATE-REASON');
    await rate(suspended.body, inst.installationId, 'EXPIRED');
    remember(suspended.body.payload);

    // --- 8. reactivate: a new revision, active again, fresh issued_at, modules and limits back ---
    const beforeReactivate = Date.now();
    await patchStatus('active', 'suspended').expect(200);
    const reactivated = await getLicense(inst).expect(200);
    expect(reactivated.body.payload).toMatchObject({ ...identity, revision: 3, subscription_status: 'active', limits: { sms: 100 } });
    expect(sorted(reactivated.body.payload.modules)).toEqual(active.modules);
    expect(Date.parse(reactivated.body.payload.issued_at)).toBeGreaterThanOrEqual(beforeReactivate);
    await rate(reactivated.body);
    remember(reactivated.body.payload);

    // --- 9. cancel: signed 'cancelled', terminal (PATCH back to active is 409) ---
    await patchStatus('cancelled', 'active').expect(200);
    const cancelled = await getLicense(inst).expect(200);
    expect(cancelled.body.payload).toMatchObject({ ...identity, revision: 4, subscription_status: 'cancelled', modules: [], limits: {} });
    expect(JSON.stringify(cancelled.body)).not.toContain('PRIVATE-REASON');
    await rate(cancelled.body, inst.installationId, 'EXPIRED');
    remember(cancelled.body.payload);
    const refused = await patchStatus('active', 'cancelled').expect(409);
    expect(refused.body.code).toBe('subscription_cancelled');
    expect((await getLicense(inst).expect(200)).body.payload).toMatchObject({ revision: 4, subscription_status: 'cancelled' });

    // --- 10. revoke the installation: 403 installation_revoked on licence and heartbeat, nothing signed ---
    const lastBeat = (await adminView()).lastHeartbeatAt;
    await http()
      .post(`/admin/v1/installations/${inst.installationId}/revoke`)
      .set(bearer)
      .set('X-TOTP', await totpFor(owner.totpSecret))
      .send({ reason: 'Neplaćeno' })
      .expect(200);
    const gone = await getLicense(inst).expect(403);
    expect(gone.body.code).toBe('installation_revoked');
    expect(gone.body.payload).toBeUndefined();
    expect(gone.body.signature).toBeUndefined();
    expect(gone.headers['cache-control']).toBe('no-store');
    const goneBeat = await heartbeat(inst, { version: '9.9.9' }).expect(403);
    expect(goneBeat.body.code).toBe('installation_revoked');
    const after = await adminView();
    expect(after).toMatchObject({ status: 'revoked', lastHeartbeatAt: lastBeat, version: '1.2.4' });

    // The append-only history is exactly the story told above.
    const rows = await licensesOf(inst.installationId);
    expect(rows.map((r) => [r.revision, (r.envelope as LicenseEnvelope).payload.subscription_status])).toEqual([
      [1, 'active'],
      [2, 'suspended'],
      [3, 'active'],
      [4, 'cancelled'],
    ]);
  });
});
