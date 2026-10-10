import { INestApplication } from '@nestjs/common';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { acceptKeySet, type SignedKeySet } from '@platform/licensing';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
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
    expect(res.body.keySets).toEqual([sets[1], sets[2]]);
    let trusted = acceptKeySet(sets[0], { issued_at: '2000-01-01T00:00:00.000Z', keys: sets[0].payload.keys });
    for (const s of res.body.keySets as SignedKeySet[]) {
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
    expect(first.key_id).toBe(r1.body.newKeyId);
    const t1 = acceptKeySet(first, { issued_at: '2000-01-01T00:00:00.000Z', keys: first.payload.keys });
    expect(t1.ok).toBe(true);

    const r2 = await rotate(owner);
    expect(r2.status).toBe(201);
    const g2 = await http().get('/v1/keys').expect(200);
    const second = g2.body as SignedKeySet;
    expect(second.key_id).toBe(r1.body.newKeyId); // old open-ended key signs the successor
    expect(second.payload.keys.map((k) => k.key_id)).toEqual([r1.body.newKeyId, r2.body.newKeyId]);
    if (!t1.ok) throw new Error('unreachable');
    expect(acceptKeySet(second, t1.keySet).ok).toBe(true);

    expect(await readdir(dir)).toHaveLength(2);
    const log = await audits();
    expect(log.map((a) => a.action)).toEqual(['key.rotate', 'key.rotate']);
    expect(log[1].after).toEqual({ newKeyId: r2.body.newKeyId, retiringKeyId: r1.body.newKeyId });
  });
});
