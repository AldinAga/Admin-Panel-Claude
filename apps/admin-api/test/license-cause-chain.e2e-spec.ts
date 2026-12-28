import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { EMPTY_MEMORY, evaluateLicense, findKey, verifyPayloadSignature, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { LICENSE_FRESHNESS_MS } from '../src/installation-api/installation-api.service';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { DAY, publishedKeySet, seedSubscription } from './license-fixtures';
import { activatedInstallation, signedRequest, ActivatedInstallation } from './installation-fixtures';

// Cause-by-cause proof for the three consumers of a licence, driven through the REAL operator
// endpoints (PATCH subscription status, POST installation revoke), not by writing the row:
//  1. the on-prem installation:  GET /v1/license (signed envelope, payload.subscription_status),
//  2. the hosted child:          POST /v1/licenses/check (legacy fields plus a signed envelope),
//  3. the change feed:           GET /v1/products/:key/changes (kind only, never the status).
// license-state-matrix.e2e-spec.ts pokes the status column directly; this spec proves that the
// operator action itself reaches each consumer, that the very next GET issues the new licence
// (no outbox worker runs in this app, and the 1 h freshness window has NOT elapsed), and that
// a cancelled subscription or a revoked installation cannot be revived by a later status change.
// Docs: docs/license-state-matrix.md, "Cause per consumer".

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MODULES = ['kds', 'pos'];

describe('licence cause per consumer, through the operator endpoints (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'license-cause-keys-e2e-'));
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

  async function operator(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const patchStatus = (who: { token: string }, clientId: string, subscriptionId: string, status: string, seen: string) =>
    http().patch(`/admin/v1/clients/${clientId}/subscriptions/${subscriptionId}`).set(bearer(who.token)).send({ status, reason: 'test', expectedStatus: seen });
  async function revoke(who: Awaited<ReturnType<typeof operator>>, installationId: string) {
    return http()
      .post(`/admin/v1/installations/${installationId}/revoke`)
      .set(bearer(who.token))
      .set('X-TOTP', await totpFor(who.op.totpSecret))
      .send({ reason: 'Neplaćeno' });
  }
  async function hostedToken(productId: string) {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role: 'hosted_service', name: 'cause-chain', tokenHash: hashServiceToken(token) });
    return bearer(token);
  }
  const check = (auth: Record<string, string>, body: object) => http().post('/v1/licenses/check').set(auth).send(body);
  const feed = async (auth: Record<string, string>, productKey: string) =>
    (await http().get(`/v1/products/${productKey}/changes`).set(auth).expect(200)).body.changes as Array<Record<string, unknown>>;
  const keySetOf = async () => (await http().get('/v1/keys').expect(200)).body as SignedKeySet;
  const verifies = (env: { key_id: string; payload: Record<string, any>; signature: string }, set: SignedKeySet) => {
    const entry = findKey({ issued_at: set.payload.issued_at, keys: set.payload.keys }, env.key_id, new Date(env.payload.issued_at));
    return entry !== null && verifyPayloadSignature(env.payload, env.signature, entry.public_key);
  };
  const getLicense = (i: ActivatedInstallation) => {
    const r = signedRequest(i, { path: '/v1/license' });
    return http().get(r.path).set(r.headers as Record<string, string>);
  };
  const rate = async (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });
  const revisionsOf = async (id: string) =>
    (await db.select().from(schema.license).where(eq(schema.license.installationId, id)).orderBy(schema.license.revision)).map((r) => r.revision);
  const seedActive = () => seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });

  it('suspend then reactivate by PATCH: the very next GET /v1/license issues the new signed revision each time, inside the freshness window', async () => {
    const sd = await seedActive();
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const who = await operator('sales');
    const hosted = await hostedToken(sd.productId);
    const both = { clientId: sd.clientId, installationId: inst.installationId };
    const rev1 = (await getLicense(inst).expect(200)).body;
    expect(rev1.payload).toMatchObject({ revision: 1, subscription_status: 'active', modules: MODULES });
    // The whole test runs far inside the 1 h re-sign window: any new revision below is the STATUS path, not the clock.
    expect(Date.now() - Date.parse(rev1.payload.issued_at)).toBeLessThan(LICENSE_FRESHNESS_MS);

    // --- suspend ---
    await patchStatus(who, sd.clientId, sd.subscriptionId, 'suspended', 'active').expect(200);
    // Consumer 3: the feed says "something changed" (kind updated) and nothing about the cause.
    const afterSuspend = await feed(hosted, sd.productKey);
    expect(afterSuspend.map((c) => c.kind)).toEqual(['updated']);
    expect(Object.keys(afterSuspend[0]).sort()).toEqual(['clientId', 'kind', 'seq', 'subscriptionId']);
    // Consumer 2: signed answer "suspended", distinct from "none" (cancelled) and "expired".
    const hostedSuspended = await check(hosted, both).expect(200);
    expect(hostedSuspended.body.status).toBe('suspended');
    expect(hostedSuspended.body.signed.payload).toMatchObject({ result: 'suspended', modules: [], limits: {}, installation_id: inst.installationId });
    expect(verifies(hostedSuspended.body.signed, await keySetOf())).toBe(true);
    // Consumer 1: first GET after the PATCH, no worker, no time travel.
    const rev2 = (await getLicense(inst).expect(200)).body;
    expect(rev2.payload).toMatchObject({ revision: 2, subscription_status: 'suspended', modules: [], limits: {} });
    expect(verifies(rev2, await keySetOf())).toBe(true);
    expect((await rate(rev2, inst.installationId)).state).toBe('EXPIRED');

    // --- reactivate ---
    const beforeReactivate = Date.now();
    await patchStatus(who, sd.clientId, sd.subscriptionId, 'active', 'suspended').expect(200);
    expect((await feed(hosted, sd.productKey)).map((c) => c.kind)).toEqual(['updated', 'updated']);
    const hostedActive = await check(hosted, both).expect(200);
    expect(hostedActive.body.status).toBe('active');
    expect(hostedActive.body.signed.payload).toMatchObject({ result: 'active', subscription_status: 'active', modules: MODULES });
    const rev3 = (await getLicense(inst).expect(200)).body;
    expect(rev3.payload).toMatchObject({ revision: 3, subscription_status: 'active', modules: MODULES });
    // A NEW licence stamped after the reactivation, not the old revision 1 or 2 re-served.
    expect(Date.parse(rev3.payload.issued_at)).toBeGreaterThanOrEqual(beforeReactivate);
    expect(rev3.payload.license_id).not.toBe(rev1.payload.license_id);
    expect(verifies(rev3, await keySetOf())).toBe(true);
    expect((await rate(rev3, inst.installationId)).state).toBe('VALID');
    expect(await revisionsOf(inst.installationId)).toEqual([1, 2, 3]);
    // Mutant (installation-api.service.ts refreshDue): drop the `row.status !== stored.subscription_status`
    // line, or gate it behind the lease check, and the first GET after each PATCH returns the old revision
    // (1 after the suspension, 2 after the reactivation) until the lease or the 1 h window runs out.
  });

  it('three PATCHes (suspend, reactivate, cancel) before one GET: one new signed revision in the final state, and one audit row per PATCH naming who, from what, to what and why', async () => {
    const sd = await seedActive();
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const who = await operator('sales');

    await patchStatus(who, sd.clientId, sd.subscriptionId, 'suspended', 'active').expect(200);
    await patchStatus(who, sd.clientId, sd.subscriptionId, 'active', 'suspended').expect(200);
    await patchStatus(who, sd.clientId, sd.subscriptionId, 'cancelled', 'active').expect(200);

    // One GET after all three PATCHes: the licence follows the final state, in a single new revision.
    const last = (await getLicense(inst).expect(200)).body;
    expect(last.payload).toMatchObject({ revision: 2, subscription_status: 'cancelled', modules: [], limits: {} });
    expect(verifies(last, await keySetOf())).toBe(true);
    expect((await rate(last, inst.installationId)).state).toBe('EXPIRED');

    const rows = (
      await db.select().from(schema.auditEvent).where(eq(schema.auditEvent.entityId, sd.subscriptionId)).orderBy(schema.auditEvent.seq)
    ).filter((r) => r.action.startsWith('subscription.') && r.action !== 'subscription.create');
    expect(rows.map((r) => r.action)).toEqual(['subscription.update', 'subscription.update', 'subscription.cancel']);
    const steps = [['active', 'suspended'], ['suspended', 'active'], ['active', 'cancelled']];
    rows.forEach((r, i) => {
      expect(r.actorId).toBe(who.op.id);
      expect([(r.before as any).status, (r.after as any).status]).toEqual(steps[i]);
      expect((r.after as any).reason).toBe('test');
    });
  });

  it('cancel by PATCH: signed cancelled licence on the next GET, hosted none, feed cancelled; terminal; a NEW subscription serves the client, the old installation stays cancelled', async () => {
    const sd = await seedActive();
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const who = await operator('sales');
    const hosted = await hostedToken(sd.productId);

    await patchStatus(who, sd.clientId, sd.subscriptionId, 'cancelled', 'active').expect(200);
    expect((await feed(hosted, sd.productKey)).map((c) => c.kind)).toEqual(['cancelled']);
    // The hosted answer for cancelled is "none", the same as a client that never subscribed (F6): only the
    // installation licence names the cause.
    const none = await check(hosted, { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
    expect(none.body.status).toBe('none');
    expect(none.body.signed.payload).toMatchObject({ result: 'none', subscription_status: null, modules: [], limits: {} });
    expect(verifies(none.body.signed, await keySetOf())).toBe(true);
    const cancelled = (await getLicense(inst).expect(200)).body;
    expect(cancelled.payload).toMatchObject({ revision: 2, subscription_status: 'cancelled', modules: [], limits: {} });
    expect(verifies(cancelled, await keySetOf())).toBe(true);
    expect((await rate(cancelled, inst.installationId)).state).toBe('EXPIRED');

    // Terminal: no reactivation of the same subscription, the installation licence does not move.
    expect((await patchStatus(who, sd.clientId, sd.subscriptionId, 'active', 'cancelled').expect(409)).body.code).toBe('subscription_cancelled');
    expect((await getLicense(inst).expect(200)).body.payload).toMatchObject({ revision: 2, subscription_status: 'cancelled' });

    // "Cancelled -> new subscription": the client subscribes again (a second row; the unique index only
    // limits NON-cancelled ones). The hosted check turns active for the client, but the old installation
    // is bound to the cancelled row: still none for it, still a cancelled licence, no new revision.
    const [oldSub] = await db.select().from(schema.subscription).where(eq(schema.subscription.id, sd.subscriptionId));
    const [fresh] = await db
      .insert(schema.subscription)
      .values({
        clientId: sd.clientId,
        productId: sd.productId,
        planId: sd.planId,
        status: 'active',
        currentPeriodStart: new Date(Date.now() - DAY),
        currentPeriodEnd: new Date(Date.now() + 30 * DAY),
      })
      .returning();
    expect(fresh.id).not.toBe(oldSub.id);
    const clientOnly = await check(hosted, { clientId: sd.clientId }).expect(200);
    expect(clientOnly.body.status).toBe('active');
    expect(clientOnly.body.signed.payload).toMatchObject({ result: 'active', modules: MODULES });
    const oldBinding = await check(hosted, { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
    expect(oldBinding.body.status).toBe('none');
    expect((await getLicense(inst).expect(200)).body.payload).toMatchObject({ revision: 2, subscription_status: 'cancelled' });
    expect(await revisionsOf(inst.installationId)).toEqual([1, 2]);
    // The new subscription gets a NEW installation (own activation code), not the old one back.
    const created = await http().post(`/v1/products/${sd.productKey}/installations`).set(hosted).send({ clientId: sd.clientId, name: 'Gateway' }).expect(201);
    expect(created.body.installationId).not.toBe(inst.installationId);
    const [newInst] = await db.select().from(schema.installation).where(eq(schema.installation.id, created.body.installationId));
    expect(newInst.subscriptionId).toBe(fresh.id);
    // Mutant: take 'cancelled' out of LAPSED_STATUSES / the issuer's `ended` and the licence stays
    // 'active' with modules; drop the `ne(status, 'cancelled')` filter of HostedApiService.evaluate and the
    // client-only check no longer answers from the new subscription.
  });

  it('revoke by endpoint: 403 installation_revoked with an UNSIGNED body, hosted none, and neither a subscription status change nor a new revision revives it', async () => {
    const sd = await seedActive();
    const inst = await activatedInstallation(db, keys, { seed: sd });
    const sales = await operator('sales');
    const owner = await operator('owner');
    const hosted = await hostedToken(sd.productId);

    await getLicense(inst).expect(200);
    const done = await revoke(owner, inst.installationId);
    expect(done.status).toBe(200);
    // The one cause with no signed licence: the code is the whole signal. A consumer must not read it as a
    // statement about the subscription (the status is not disclosed), only as "this installation is gone".
    const refused = await getLicense(inst).expect(403);
    expect(refused.body.code).toBe('installation_revoked');
    expect(refused.body.payload).toBeUndefined();
    expect(refused.body.signature).toBeUndefined();
    const none = await check(hosted, { clientId: sd.clientId, installationId: inst.installationId }).expect(200);
    expect(none.body.status).toBe('none');
    expect(verifies(none.body.signed, await keySetOf())).toBe(true);

    // No way back through the subscription: suspend and reactivate it, the installation stays refused and
    // nothing is issued for it. (A second revoke is 409 already_revoked; there is no un-revoke endpoint.)
    await patchStatus(sales, sd.clientId, sd.subscriptionId, 'suspended', 'active').expect(200);
    await patchStatus(sales, sd.clientId, sd.subscriptionId, 'active', 'suspended').expect(200);
    expect((await getLicense(inst).expect(403)).body.code).toBe('installation_revoked');
    expect(await revisionsOf(inst.installationId)).toEqual([1]);
    const again = await revoke(owner, inst.installationId);
    expect([again.status, again.body.code]).toEqual([409, 'already_revoked']);
    // Mutant (installation-auth.guard.ts): let a revoked installation through to the service and the first GET
    // above returns a signed licence (200) instead of 403; or answer 401 and the code assertion fails.
  });
});
