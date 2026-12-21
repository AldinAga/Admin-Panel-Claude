import { INestApplication } from '@nestjs/common';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { acceptKeySet, type SignedKeySet } from '@platform/licensing';
import { eq } from 'drizzle-orm';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { activatedInstallation } from './installation-fixtures';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';

describe('signing keys (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'signing-keys-e2e-'));
    // The module resolves the directory from the environment on first use.
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
    // supertest listens on a port per request and closes the server when the request that opened it
    // ends. Two concurrent requests (the rotate/revoke test) share it, so the faster one could close
    // it before the other dispatched: "Cannot read properties of null (reading 'address')". Listening
    // here keeps supertest from ever owning the server; app.close() in afterAll closes it.
    await app.listen(0);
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
    for (const f of await readdir(dir)) await rm(join(dir, f));
  });

  async function login(roles: string[]) {
    const op = await seedOperator(db, { email: `${roles[0]}@example.com`, roles });
    return { op, token: await loginToken(app, op) };
  }
  async function rotate(who: { op: { totpSecret: string }; token: string }) {
    return http()
      .post('/admin/v1/keys/rotate')
      .set(bearer(who.token))
      .set('X-TOTP', await totpFor(who.op.totpSecret));
  }
  const audits = () => db.select().from(schema.auditEvent);
  // The wire contract the POS gateway reads (literal on purpose, not derived from the DB row):
  // exact key names at every level, so a rename, a drop or an extra field fails here.
  const sorted = (o: object) => Object.keys(o).sort();
  function expectSignedKeySetShape(s: unknown) {
    const e = s as SignedKeySet;
    expect(sorted(e)).toEqual(['format', 'key_id', 'payload', 'signature']);
    expect(e.format).toBe(1);
    expect(typeof e.key_id).toBe('string');
    expect(typeof e.signature).toBe('string');
    expect(sorted(e.payload)).toEqual(['issued_at', 'keys', 'type']);
    expect(e.payload.type).toBe('keyset');
    expect(new Date(e.payload.issued_at).toISOString()).toBe(e.payload.issued_at);
    expect(e.payload.keys.length).toBeGreaterThan(0);
    for (const k of e.payload.keys) expect(sorted(k)).toEqual(['active_from', 'active_until', 'key_id', 'public_key']);
  }

  it('sales is refused (403) and nothing is written: no key, no set, no file, no audit', async () => {
    const sales = await login(['sales']);
    const res = await rotate(sales);
    expect(res.status).toBe(403);
    expect(await db.select().from(schema.signingKey)).toHaveLength(0);
    expect(await db.select().from(schema.keySet)).toHaveLength(0);
    expect(await readdir(dir)).toEqual([]);
    expect(await audits()).toHaveLength(0);
  });

  it('owner without X-TOTP gets 401 totp_required and nothing is written', async () => {
    const owner = await login(['owner']);
    const res = await http().post('/admin/v1/keys/rotate').set(bearer(owner.token));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('totp_required');
    expect(await db.select().from(schema.signingKey)).toHaveLength(0);
    expect(await audits()).toHaveLength(0);
  });

  it('an unauthenticated rotation is refused', async () => {
    await http().post('/admin/v1/keys/rotate').expect(401);
  });

  it('GET /v1/keys is 503 no_key_set before the first rotation', async () => {
    const res = await http().get('/v1/keys');
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('no_key_set');
    // An error must not inherit the success cache header.
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('GET /v1/keys?since walks the chain; a bad since is a 400 that is not cacheable', async () => {
    const owner = await login(['owner']);
    for (let i = 0; i < 3; i++) expect((await rotate(owner)).status).toBe(201);
    const sets = (await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt)).map((r) => r.envelope as SignedKeySet);
    const res = await http().get('/v1/keys').query({ since: sets[0].payload.issued_at }).expect(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(sorted(res.body)).toEqual(['keySets']); // wrapper, no other top-level field
    expect(res.body.keySets).toEqual([sets[1], sets[2]]);
    let trusted = acceptKeySet(sets[0], { issued_at: '2000-01-01T00:00:00.000Z', keys: sets[0].payload.keys });
    for (const s of res.body.keySets as SignedKeySet[]) {
      expectSignedKeySetShape(s);
      if (!trusted.ok) throw new Error('chain broke');
      trusted = acceptKeySet(s, trusted.keySet);
    }
    expect(trusted.ok).toBe(true);
    for (const bad of ['yesterday', '2030-02-31T00:00:00Z', '2030-01-01T00:00:00+02:00', '']) {
      const r = await http().get('/v1/keys').query({ since: bad });
      expect(r.status).toBe(400);
      expect(r.body.code).toBe('invalid_since');
      expect(r.headers['cache-control']).toBe('no-store');
    }
  });

  it('owner rotates; the public endpoint serves the latest set, unauthenticated and cacheable, and a verifier accepts the chain', async () => {
    const owner = await login(['owner']);
    const r1 = await rotate(owner);
    expect(r1.status).toBe(201);
    expect(r1.body.newKeyId).toMatch(/^sig-\d{14}-[A-Z2-7]{6}$/);

    const g1 = await http().get('/v1/keys').expect(200);
    expect(g1.headers['cache-control']).toBe('public, max-age=300');
    const first = g1.body as SignedKeySet;
    expectSignedKeySetShape(first); // a single set, not wrapped in { keySets }
    expect(first.key_id).toBe(r1.body.newKeyId);
    const t1 = acceptKeySet(first, { issued_at: '2000-01-01T00:00:00.000Z', keys: first.payload.keys });
    expect(t1.ok).toBe(true);

    const r2 = await rotate(owner);
    expect(r2.status).toBe(201);
    const g2 = await http().get('/v1/keys').expect(200);
    const second = g2.body as SignedKeySet;
    expectSignedKeySetShape(second);
    expect(second.key_id).toBe(r1.body.newKeyId); // old open-ended key signs the successor
    expect(second.payload.keys.map((k) => k.key_id)).toEqual([r1.body.newKeyId, r2.body.newKeyId]);
    if (!t1.ok) throw new Error('unreachable');
    expect(acceptKeySet(second, t1.keySet).ok).toBe(true);

    expect(await readdir(dir)).toHaveLength(2);
    const log = await audits();
    expect(log.map((a) => a.action)).toEqual(['key.rotate', 'key.rotate']);
    expect(log[1].after).toEqual({ newKeyId: r2.body.newKeyId, retiringKeyId: r1.body.newKeyId });
  });

  describe('POST /admin/v1/keys/:keyId/revoke', () => {
    type Who = { op: { totpSecret: string }; token: string };
    async function revoke(who: Who, keyId: string, withTotp = true) {
      const req = http().post(`/admin/v1/keys/${keyId}/revoke`).set(bearer(who.token));
      return withTotp ? req.set('X-TOTP', await totpFor(who.op.totpSecret)) : req;
    }
    // Two rotations: the first key is retiring, the second is current.
    async function twoKeys(owner: Who) {
      const a = (await rotate(owner)).body.newKeyId as string;
      const b = (await rotate(owner)).body.newKeyId as string;
      return { a, b };
    }
    const latestSet = async () => (await http().get('/v1/keys').expect(200)).body as SignedKeySet;

    it('drops a retiring key from the published set at once; the chain still verifies', async () => {
      const owner = await login(['owner']);
      const { a, b } = await twoKeys(owner);
      const before = (await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt)).map((r) => r.envelope as SignedKeySet);
      expect(before[1].payload.keys.map((k) => k.key_id)).toEqual([a, b]);

      const res = await revoke(owner, a);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ keyId: a, status: 'retired', alreadyRetired: false });

      const set = await latestSet();
      expect(set.key_id).toBe(b); // the current key signs the revocation
      expect(set.payload.keys.map((k) => k.key_id)).toEqual([b]);
      expect(set.payload.keys[0].active_until).toBeNull();
      expect(Date.parse(set.payload.issued_at)).toBeGreaterThan(Date.parse(before[1].payload.issued_at));

      let trusted = acceptKeySet(before[0], { issued_at: '2000-01-01T00:00:00.000Z', keys: before[0].payload.keys });
      for (const s of [before[1], set]) {
        if (!trusted.ok) throw new Error('chain broke');
        trusted = acceptKeySet(s, trusted.keySet);
      }
      expect(trusted.ok).toBe(true);

      const [row] = await db.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, a));
      expect(row.status).toBe('retired');
      expect(row.retireAfter!.getTime()).toBe(Date.parse(set.payload.issued_at));
      const log = (await audits()).filter((e) => e.action === 'keys.revoke');
      expect(log).toHaveLength(1);
      expect(log[0].entityId).toBe(a);
    });

    it('refuses the current key (409 key_is_current) and writes nothing', async () => {
      const owner = await login(['owner']);
      const { b } = await twoKeys(owner);
      const sets = (await db.select().from(schema.keySet)).length;
      const res = await revoke(owner, b);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('key_is_current');
      expect((await db.select().from(schema.keySet)).length).toBe(sets);
      expect((await db.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, b)))[0].status).toBe('active');
      expect((await audits()).filter((e) => e.action === 'keys.revoke')).toHaveLength(0);
    });

    it('answers 404 key_not_found for an unknown key id', async () => {
      const owner = await login(['owner']);
      await twoKeys(owner);
      const res = await revoke(owner, 'sig-20000101000000-AAAAAA');
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('key_not_found');
    });

    it('needs the key.rotate permission and a fresh TOTP code', async () => {
      const owner = await login(['owner']);
      const { a } = await twoKeys(owner);
      const sales = await login(['sales']);
      expect((await revoke(sales, a)).status).toBe(403);
      const noTotp = await revoke(owner, a, false);
      expect(noTotp.status).toBe(401);
      expect(noTotp.body.code).toBe('totp_required');
      await http().post(`/admin/v1/keys/${a}/revoke`).expect(401);
      expect((await db.select().from(schema.signingKey).where(eq(schema.signingKey.keyId, a)))[0].status).toBe('retiring');
      expect((await audits()).filter((e) => e.action === 'keys.revoke')).toHaveLength(0);
    });

    it('is idempotent: a second call changes nothing and publishes no new set', async () => {
      const owner = await login(['owner']);
      const { a } = await twoKeys(owner);
      expect((await revoke(owner, a)).status).toBe(200);
      const sets = (await db.select().from(schema.keySet)).length;
      const again = await revoke(owner, a);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ keyId: a, status: 'retired', alreadyRetired: true });
      expect((await db.select().from(schema.keySet)).length).toBe(sets);
      expect((await audits()).filter((e) => e.action === 'keys.revoke')).toHaveLength(1);
    });

    it('queues a licence re-issue for subscriptions whose licence the dropped key signed', async () => {
      const owner = await login(['owner']);
      const a = (await rotate(owner)).body.newKeyId as string;
      const inst = await activatedInstallation(db, app.get(KeysService));
      await rotate(owner);
      await db.delete(schema.outboxEvent);
      expect((await revoke(owner, a)).status).toBe(200);
      const events = await db.select().from(schema.outboxEvent);
      expect(events.map((e) => [e.kind, e.payload])).toEqual([['subscription.changed', { subscriptionId: inst.subscriptionId }]]);
    });

    it('a rotation and a revocation at the same moment are serialised into one valid chain', async () => {
      const owner = await login(['owner']);
      const { a } = await twoKeys(owner);
      const second = await seedOperator(db, { email: 'owner2@example.com', roles: ['owner'] });
      const other = { op: second, token: await loginToken(app, second) };
      const [rot, rev] = await Promise.all([rotate(owner), revoke(other, a)]);
      expect([rot.status, rev.status]).toEqual([201, 200]);

      const sets = (await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt)).map((r) => r.envelope as SignedKeySet);
      expect(sets).toHaveLength(4);
      expect(new Set(sets.map((s) => s.payload.issued_at)).size).toBe(4);
      let trusted = acceptKeySet(sets[0], { issued_at: '2000-01-01T00:00:00.000Z', keys: sets[0].payload.keys });
      for (const s of sets.slice(1)) {
        if (!trusted.ok) throw new Error('chain broke');
        trusted = acceptKeySet(s, trusted.keySet);
      }
      expect(trusted.ok).toBe(true);
      expect(sets[3].payload.keys.map((k) => k.key_id)).not.toContain(a);
      expect((await db.select().from(schema.signingKey).where(eq(schema.signingKey.status, 'active'))).length).toBe(1);
    });
  });
});
