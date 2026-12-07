import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, ActivatedInstallation, signedRequest, SignedOptions } from './installation-fixtures';
import { seedSubscription } from './license-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const MINUTE = 60_000;

describe('crash reports (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'crash-reports-keys-e2e-'));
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

  const inst = (opts: Parameters<typeof activatedInstallation>[2] = {}) => activatedInstallation(db, keys, opts);
  function post(i: ActivatedInstallation, path: string, body: string, o: Partial<SignedOptions> = {}) {
    const r = signedRequest(i, { method: 'POST', path, body, ...o });
    return http().post(path).set(r.headers).set('Content-Type', 'application/json').send(r.body);
  }
  const report = (i: ActivatedInstallation, body: unknown, o: Partial<SignedOptions> = {}) =>
    post(i, '/v1/crash-reports', JSON.stringify(body), o);
  const good = (productKey: string, extra: Record<string, unknown> = {}) => ({
    product: productKey,
    version: '1.4.2',
    occurredAt: new Date(Date.now() - MINUTE).toISOString(),
    message: 'TypeError: x is undefined',
    ...extra,
  });
  const rows = () => db.select().from(schema.crashReport);

  describe('POST /v1/crash-reports', () => {
    it('a valid signed report is 202 and stores one row with the server created_at', async () => {
      const i = await inst();
      const before = Date.now();
      const res = await report(i, good(i.seed.productKey, { stack: 'at a\nat b', context: { screen: 'orders' } }));
      expect(res.status).toBe(202);
      const all = await rows();
      expect(all).toHaveLength(1);
      expect(res.body).toEqual({ id: all[0].id });
      expect(all[0]).toMatchObject({
        installationId: i.installationId,
        product: i.seed.productKey,
        version: '1.4.2',
        message: 'TypeError: x is undefined',
        stack: 'at a\nat b',
        context: { screen: 'orders' },
      });
      // created_at is the database clock, not occurredAt.
      expect(all[0].createdAt.getTime()).toBeGreaterThanOrEqual(before - 5000);
      expect(all[0].createdAt.getTime()).toBeGreaterThan(all[0].occurredAt.getTime());
    });

    it('a raw body of 65537 bytes is 413 payload_too_large and stores nothing; 65536 is accepted', async () => {
      const i = await inst();
      const shell = JSON.stringify(good(i.seed.productKey, { context: { pad: '' } }));
      const pad = (n: number) => JSON.stringify(good(i.seed.productKey, { context: { pad: 'x'.repeat(n - shell.length) } }));
      const big = pad(65537);
      expect(Buffer.byteLength(big)).toBe(65537);
      const res = await post(i, '/v1/crash-reports', big);
      expect(res.status).toBe(413);
      expect(res.body.code).toBe('payload_too_large');
      expect(await rows()).toHaveLength(0);
      const edge = pad(65536);
      expect(Buffer.byteLength(edge)).toBe(65536);
      expect((await post(i, '/v1/crash-reports', edge)).status).toBe(202);
      expect(await rows()).toHaveLength(1);
    });

    it('a product other than the installation\'s own is 422 product_mismatch and stores nothing', async () => {
      const i = await inst();
      const other = await seedSubscription(db, { now: new Date() });
      const res = await report(i, good(other.productKey));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('product_mismatch');
      expect(await rows()).toHaveLength(0);
    });

    it.each([
      ['a missing message', { message: undefined }],
      ['an empty message', { message: '' }],
      ['a message over 2000 chars', { message: 'm'.repeat(2001) }],
      ['a stack over 32000 chars', { stack: 's'.repeat(32001) }],
      ['a non-object context', { context: ['a'] }],
      ['a missing version', { version: undefined }],
      ['a non-timestamp occurredAt', { occurredAt: 'yesterday' }],
    ])('%s is 422 and stores nothing', async (_n, patch) => {
      const i = await inst();
      const res = await report(i, { ...good(i.seed.productKey), ...patch });
      expect(res.status).toBe(422);
      expect(await rows()).toHaveLength(0);
    });

    it('an unknown field is 422 unknown_field', async () => {
      const i = await inst();
      const res = await report(i, good(i.seed.productKey, { extra: 1 }));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('unknown_field');
      expect(await rows()).toHaveLength(0);
    });

    // Review M4: the check must look at the decoded text, not at the JSON escape.
    it('the six characters backslash-u0000 in a stack are stored; a real NUL is 422, also in a nested context value or key', async () => {
      const i = await inst();
      const literal = String.raw`regex /\u0000/ in source`;
      const ok = await report(i, good(i.seed.productKey, { stack: literal }));
      expect(ok.status).toBe(202);
      expect((await rows())[0].stack).toBe(literal);

      for (const extra of [{ stack: 'a\0b' }, { context: { deep: [{ x: 'a\0b' }] } }, { context: { 'k\0': 1 } }]) {
        const res = await report(i, good(i.seed.productKey, extra));
        expect(res.status).toBe(422);
      }
      expect(await rows()).toHaveLength(1);
    });

    // Review M8: obvious secrets are not stored.
    it('context values under token/secret/password/authorization keys are replaced at intake, at any depth', async () => {
      const i = await inst();
      const res = await report(i, good(i.seed.productKey, { context: { user: 'ana', apiToken: 'abc', nested: [{ Password: 'p', ok: 1 }], Authorization: 'Bearer x' } }));
      expect(res.status).toBe(202);
      expect((await rows())[0].context).toEqual({ user: 'ana', apiToken: '[redacted]', nested: [{ Password: '[redacted]', ok: 1 }], Authorization: '[redacted]' });
    });

    it('the scrub also covers api_key, apikey, cookie, session, private_key names, any case, inside arrays', async () => {
      const i = await inst();
      const context = { api_key: 'a', APIKey: 'b', Cookie: 'c', sessionId: 'd', private_key: 'e', list: [{ API_KEY: 'f', ok: 1 }, [{ Set_Cookie: 'g' }]], keep: 'x' };
      expect((await report(i, good(i.seed.productKey, { context }))).status).toBe(202);
      const R = '[redacted]';
      expect((await rows())[0].context).toEqual({ api_key: R, APIKey: R, Cookie: R, sessionId: R, private_key: R, list: [{ API_KEY: R, ok: 1 }, [{ Set_Cookie: R }]], keep: 'x' });
    });

    it('a deeply nested context is 422, not 500', async () => {
      const i = await inst();
      const depth = 20_000;
      const body = `{"product":"${i.seed.productKey}","version":"1","occurredAt":"${new Date(Date.now() - MINUTE).toISOString()}","message":"m","context":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`;
      const res = await post(i, '/v1/crash-reports', body);
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('validation_error');
      expect(await rows()).toHaveLength(0);
    });

    it('occurredAt 10 minutes in the future is 422 invalid_timestamp; 1 minute ahead is accepted', async () => {
      const i = await inst();
      const res = await report(i, good(i.seed.productKey, { occurredAt: new Date(Date.now() + 10 * MINUTE).toISOString() }));
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('invalid_timestamp');
      expect((await report(i, good(i.seed.productKey, { occurredAt: new Date(Date.now() + MINUTE).toISOString() }))).status).toBe(202);
      expect(await rows()).toHaveLength(1);
    });

    describe('one installation cannot speak for another', () => {
      it('a signature by another installation\'s key is 401 and stores nothing', async () => {
        const a = await inst();
        const b = await inst();
        const res = await report(a, good(a.seed.productKey), { signWith: b.privateKeyPem });
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('request_unauthenticated');
        expect(await rows()).toHaveLength(0);
      });

      it('a revoked installation is 403', async () => {
        const i = await inst({ installationStatus: 'revoked' });
        expect((await report(i, good(i.seed.productKey))).status).toBe(403);
        expect(await rows()).toHaveLength(0);
      });

      it('a replayed request is 401 and adds no second row', async () => {
        const i = await inst();
        const body = JSON.stringify(good(i.seed.productKey));
        const r = signedRequest(i, { method: 'POST', path: '/v1/crash-reports', body });
        const send = () => http().post(r.path).set(r.headers).set('Content-Type', 'application/json').send(r.body);
        expect((await send()).status).toBe(202);
        expect((await send()).status).toBe(401);
        expect(await rows()).toHaveLength(1);
      });

      it('a stale timestamp is 401', async () => {
        const i = await inst();
        const res = await report(i, good(i.seed.productKey), { timestamp: new Date(Date.now() - 20 * MINUTE).toISOString() });
        expect(res.status).toBe(401);
        expect(await rows()).toHaveLength(0);
      });

      it('an unsigned request is 401', async () => {
        const i = await inst();
        const res = await http().post('/v1/crash-reports').set('Content-Type', 'application/json').send(JSON.stringify(good(i.seed.productKey)));
        expect(res.status).toBe(401);
      });
    });
  });

  describe('operator routes', () => {
    const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });
    const login = async (roles: string[]) => {
      const op = await seedOperator(db, { email: `${roles[0] ?? 'none'}@example.com`, roles });
      return bearer(await loginToken(app, op));
    };
    const seedReports = async () => {
      const a = await inst();
      const b = await inst();
      await report(a, good(a.seed.productKey, { message: 'from A', stack: 'stack A', context: { k: 'a' } })).expect(202);
      await report(b, good(b.seed.productKey, { message: 'from B' })).expect(202);
      return { a, b };
    };

    it('the list filtered by installationId shows only that installation\'s reports', async () => {
      const { a, b } = await seedReports();
      const h = await login(['readonly']);
      const all = await http().get('/admin/v1/crash-reports').set(h).expect(200);
      expect(all.body.items).toHaveLength(2);
      const res = await http().get(`/admin/v1/crash-reports?installationId=${a.installationId}`).set(h).expect(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({ installationId: a.installationId, installationName: 'Lokal', clientName: 'Klijent', message: 'from A' });
      expect(res.body.items[0]).not.toHaveProperty('stack');
      expect(res.body.nextCursor).toBeNull();
      const byProduct = await http().get(`/admin/v1/crash-reports?productId=${b.seed.productId}`).set(h).expect(200);
      expect(byProduct.body.items.map((x: { message: string }) => x.message)).toEqual(['from B']);
    });

    it('pages newest first with a cursor and no repeats', async () => {
      const i = await inst();
      for (const m of ['one', 'two', 'three']) await report(i, good(i.seed.productKey, { message: m })).expect(202);
      const h = await login(['readonly']);
      const p1 = await http().get('/admin/v1/crash-reports?limit=2').set(h).expect(200);
      expect(p1.body.items.map((x: { message: string }) => x.message)).toEqual(['three', 'two']);
      const p2 = await http().get(`/admin/v1/crash-reports?limit=2&cursor=${p1.body.nextCursor}`).set(h).expect(200);
      expect(p2.body.items.map((x: { message: string }) => x.message)).toEqual(['one']);
      expect(p2.body.nextCursor).toBeNull();
    });

    it('GET :id includes stack and context; an unknown id is 404 crash_report_not_found', async () => {
      const { a } = await seedReports();
      const h = await login(['readonly']);
      const [row] = await db.select().from(schema.crashReport).where(eq(schema.crashReport.installationId, a.installationId));
      const res = await http().get(`/admin/v1/crash-reports/${row.id}`).set(h).expect(200);
      expect(res.body).toMatchObject({ id: row.id, stack: 'stack A', context: { k: 'a' }, message: 'from A' });
      const miss = await http().get('/admin/v1/crash-reports/00000000-0000-4000-8000-0000000000aa').set(h);
      expect(miss.status).toBe(404);
      expect(miss.body.code).toBe('crash_report_not_found');
    });

    it('an operator without installation.read gets 403 on both routes, with data present', async () => {
      await seedReports();
      const [row] = await rows();
      const h = await login([]);
      expect((await http().get('/admin/v1/crash-reports').set(h)).status).toBe(403);
      expect((await http().get(`/admin/v1/crash-reports/${row.id}`).set(h)).status).toBe(403);
      expect((await http().get('/admin/v1/crash-reports')).status).toBe(401);
    });

    it('a malformed installationId filter is 400', async () => {
      const h = await login(['readonly']);
      expect((await http().get('/admin/v1/crash-reports?installationId=nope').set(h)).status).toBe(400);
    });
  });

  // Last: it replaces the harness database handle and closes its own app.
  describe('throttle', () => {
    let tapp: INestApplication;
    let tdb: Db;
    let tkeys: KeysService;
    beforeAll(async () => {
      ({ app: tapp, db: tdb } = await createTestApp([], { throttle: { crashLimit: 2 } }));
      tkeys = tapp.get(KeysService);
    });
    afterAll(async () => {
      await tapp.close();
    });

    it('the third report in a window is 429 rate_limited while the heartbeat bucket of that installation is unaffected', async () => {
      await resetDb(tdb);
      await tkeys.rotate(SYSTEM_ACTOR);
      const i = await activatedInstallation(tdb, tkeys);
      const send = (path: string, body: unknown) => {
        const r = signedRequest(i, { method: 'POST', path, body: JSON.stringify(body) });
        return request(tapp.getHttpServer()).post(path).set(r.headers).set('Content-Type', 'application/json').send(r.body);
      };
      expect((await send('/v1/crash-reports', good(i.seed.productKey))).status).toBe(202);
      expect((await send('/v1/crash-reports', good(i.seed.productKey))).status).toBe(202);
      const third = await send('/v1/crash-reports', good(i.seed.productKey));
      expect(third.status).toBe(429);
      expect(third.body.code).toBe('rate_limited');
      expect((await send('/v1/heartbeat', { version: '1.0.0' })).status).toBe(200);
      expect((await send('/v1/heartbeat', { version: '1.0.0' })).status).toBe(200);
      expect((await send('/v1/heartbeat', { version: '1.0.0' })).status).toBe(200);
      expect(await tdb.select().from(schema.crashReport)).toHaveLength(2);
    });

    describe('reportId', () => {
      const RID = '5f0c7f0e-3b1c-4c8e-9d58-6f1d2a7b9c11';

      it('a repeated reportId returns the same id with 202 and stores one row; no reportId always stores', async () => {
        const i = await inst();
        const a = await report(i, good(i.seed.productKey, { reportId: RID }));
        const b = await report(i, good(i.seed.productKey, { reportId: RID }));
        expect(a.status).toBe(202);
        expect(b.status).toBe(202);
        expect(b.body).toEqual(a.body);
        expect(await rows()).toHaveLength(1);
        await report(i, good(i.seed.productKey));
        await report(i, good(i.seed.productKey));
        expect(await rows()).toHaveLength(3);
      });

      it('five identical reports fired in parallel store one row and all answer the same id', async () => {
        const i = await inst();
        const results = await Promise.all(Array.from({ length: 5 }, () => report(i, good(i.seed.productKey, { reportId: RID }))));
        expect(results).toHaveLength(5);
        expect(results.map((r) => r.status)).toEqual([202, 202, 202, 202, 202]);
        expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
        expect(await rows()).toHaveLength(1);
      });

      it('the same reportId from another installation is a separate report', async () => {
        const i = await inst();
        const j = await inst();
        await report(i, good(i.seed.productKey, { reportId: RID })).expect(202);
        await report(j, good(j.seed.productKey, { reportId: RID })).expect(202);
        expect(await rows()).toHaveLength(2);
      });

      it.each([['text', 'abc'], ['a number', 5]])('a reportId that is %s is 422', async (_n, reportId) => {
        const i = await inst();
        expect((await report(i, good(i.seed.productKey, { reportId }))).status).toBe(422);
        expect(await rows()).toHaveLength(0);
      });
    });
  });
});
