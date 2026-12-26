import { INestApplication, Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAccessResolver, EMPTY_MEMORY, evaluateLicense } from '@platform/licensing';
import { withTransaction, type Db } from '../../../admin-api/src/db/database.module';
import { KeysService } from '../../../admin-api/src/keys/keys.service';
import { createTestApp } from '../../../admin-api/test/app-harness';
import { resetDb, testDatabaseUrl } from '../../../admin-api/test/db-harness';
import { activatedInstallation, signedRequest, type ActivatedInstallation } from '../../../admin-api/test/installation-fixtures';
import { publishedKeySet, seedSubscription } from '../../../admin-api/test/license-fixtures';
import { sweepSubscriptionExpiry } from './subscription-expiry';

// The expiry sweep and the installation API, end to end (docs/license-state-matrix.md, "Not covered", now
// closed): the sweep moves the subscription row, and the very next real GET /v1/license over HTTP hands the
// installation the licence that matches, signed, with a new ETag. The sweep is the worker's own function; the API
// is the real AppModule. It lives in this package because admin-worker may import admin-api, not the reverse
// (admin-api's tsconfig rootDir would refuse the import in `tsc --noEmit`). This package has no supertest, so
// the requests go to the listening test app through fetch.
// Mutants: the sweep's WHERE/SET changed (the row never moves, the GET stays at revision 1), or the API stops
// treating a status change as a reason to issue (the GET stays at the old revision after the sweep ran).

jest.setTimeout(60_000);

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const resolver = createAccessResolver({ safeModeAllowed: new Set<string>() });

describe('expiry sweep to GET /v1/license (end to end)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  let base: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'expiry-api-keys-'));
    process.env.SIGNING_KEYS_DIR = dir;
    process.env.DATABASE_URL = testDatabaseUrl();
    ({ app, db } = await createTestApp());
    keys = app.get(KeysService);
    // createTestApp already listens on a free port. getUrl() can answer http://[::1]:port, which a container without IPv6
    // (the NAS test runner) cannot reach, so the port is read and the request goes to 127.0.0.1.
    const address = app.getHttpServer().address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : ''}`;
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
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); // issuing for a lapsed period warns
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const sweep = () => withTransaction(db, (tx) => sweepSubscriptionExpiry(tx, process.env));
  const count = async (table: string) => Number((await db.execute<{ n: string }>(sql`SELECT count(*) AS n FROM ${sql.raw(table)}`)).rows[0].n);
  const statusOf = async (id: string) => (await db.execute<{ status: string }>(sql`SELECT status FROM subscription WHERE id = ${id}`)).rows[0].status;
  // The period end is moved on the database clock, the clock the sweep reads.
  const endPeriod = (id: string, daysAgo: number) =>
    db.execute(sql`UPDATE subscription SET current_period_start = now() - interval '365 days', current_period_end = now() - ${daysAgo} * interval '1 day' WHERE id = ${id}`);

  async function get(i: ActivatedInstallation, extra: Record<string, string> = {}) {
    const r = signedRequest(i, { path: '/v1/license' });
    const res = await fetch(`${base}${r.path}`, { headers: { ...r.headers, ...extra } });
    const text = await res.text();
    return { status: res.status, etag: res.headers.get('etag'), text, body: res.status === 200 ? JSON.parse(text) : null };
  }
  const rate = async (envelope: unknown, installationId: string) =>
    evaluateLicense({ envelope, installationId, keySet: await publishedKeySet(db), memory: EMPTY_MEMORY, now: new Date() });

  it('active, period ended: the sweep moves it to past_due (revision 2, inside grace), later to suspended (revision 3, locked); the ETag follows', async () => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    await endPeriod(sd.subscriptionId, 3); // inside the 7-day grace

    // Before the sweep nothing has told the installation: the licence it holds is still the one issued while the
    // period ran (its own valid_until is 30 days away), and the GET issues nothing.
    const before = await get(inst);
    expect(before.body.payload).toMatchObject({ revision: 1, subscription_status: 'active' });
    expect((await rate(before.body, inst.installationId)).state).toBe('VALID');

    expect(await sweep()).toBe(1);
    expect(await statusOf(sd.subscriptionId)).toBe('past_due');
    const pastDue = await get(inst, { 'If-None-Match': '"1"' });
    expect(pastDue.status).toBe(200);
    expect(pastDue.etag).toBe('"2"');
    expect(pastDue.body.payload).toMatchObject({ revision: 2, subscription_status: 'past_due', modules: ['kds', 'pos'] });
    const graceEval = await rate(pastDue.body, inst.installationId);
    expect(graceEval.state).toBe('GRACE');
    expect(resolver(graceEval, { module: 'pos', action: 'checkout' })).toEqual({ allowed: true, reason: 'grace' });
    expect((await get(inst, { 'If-None-Match': '"2"' })).status).toBe(304);

    // Still inside grace: a second sweep changes nothing and the installation keeps revision 2.
    expect(await sweep()).toBe(0);
    expect((await get(inst, { 'If-None-Match': '"2"' })).status).toBe(304);

    // Past grace: past_due -> suspended, and the next GET is a locked licence.
    await endPeriod(sd.subscriptionId, 10);
    expect(await sweep()).toBe(1);
    expect(await statusOf(sd.subscriptionId)).toBe('suspended');
    const suspended = await get(inst, { 'If-None-Match': '"2"' });
    expect(suspended.status).toBe(200);
    expect(suspended.etag).toBe('"3"');
    expect(suspended.body.payload).toMatchObject({ revision: 3, subscription_status: 'suspended', modules: [], limits: {} });
    const locked = await rate(suspended.body, inst.installationId);
    expect(locked.state).toBe('EXPIRED');
    expect(resolver(locked, { module: 'pos', action: 'checkout' })).toEqual({ allowed: false, reason: 'module_not_licensed' });
    const again = await get(inst, { 'If-None-Match': '"3"' });
    expect(again.status).toBe(304);
    expect(again.text).toBe('');

    // One status event per move came from the sweep, none from the API.
    expect(await count('outbox_event')).toBe(2);
    expect(await sweep()).toBe(0);
  });

  it('cancel_at reached: the sweep cancels the row and the next GET is a locked, cancelled licence at the next revision', async () => {
    const sd = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: 30 });
    const inst = await activatedInstallation(db, keys, { seed: sd });
    await db.execute(sql`UPDATE subscription SET cancel_at = now() - interval '1 minute' WHERE id = ${sd.subscriptionId}`);
    expect((await get(inst, { 'If-None-Match': '"1"' })).status).toBe(304); // nothing happened yet

    expect(await sweep()).toBe(1);
    expect(await statusOf(sd.subscriptionId)).toBe('cancelled');
    const cancelled = await get(inst, { 'If-None-Match': '"1"' });
    expect(cancelled.status).toBe(200);
    expect(cancelled.etag).toBe('"2"');
    expect(cancelled.body.payload).toMatchObject({ revision: 2, subscription_status: 'cancelled', modules: [], limits: {} });
    const ev = await rate(cancelled.body, inst.installationId);
    expect(ev.state).toBe('EXPIRED');
    expect(resolver(ev, { module: 'pos', action: 'checkout' })).toEqual({ allowed: false, reason: 'module_not_licensed' });
    expect((await get(inst, { 'If-None-Match': '"2"' })).status).toBe(304);
  });
});
