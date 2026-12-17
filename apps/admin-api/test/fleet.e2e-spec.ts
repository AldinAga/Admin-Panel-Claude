import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, seedOperator } from './app-harness';
import { resetDb } from './db-harness';
import { seedInstallation, seedSubscription } from './license-fixtures';

describe('fleet and heartbeat history (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let productId: string;
  let subscriptionId: string;
  const cache = new Map<string, { Authorization: string }>();
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    cache.clear();
    ({ productId, subscriptionId } = await seedSubscription(db, { now: new Date() }));
  });

  async function auth(role: string) {
    const hit = cache.get(role);
    if (hit) return hit;
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: role === 'norole' ? [] : [role] });
    const h = { Authorization: `Bearer ${await loginToken(app, op)}` };
    cache.set(role, h);
    return h;
  }
  const get = async (path: string, role = 'readonly') => {
    const h = await auth(role); // login first: a supertest request created earlier loses its server to the login call
    return http().get(`/admin/v1/${path}`).set(h);
  };

  let n = 0;
  // Ages are set in SQL so they follow the database clock the app compares against.
  async function inst(o: { beatMin?: number; backupHours?: number | null; version?: string; createdMin?: number } = {}) {
    n += 1;
    const id = await seedInstallation(db, subscriptionId, 'active');
    await db.execute(sql`UPDATE installation SET name = ${`inst-${n}`},
      created_at = now() - ${(o.createdMin ?? 600) - n} * interval '1 minute',
      last_heartbeat_at = ${o.beatMin === undefined ? null : sql`now() - ${o.beatMin} * interval '1 minute'`},
      last_backup_at = ${o.backupHours == null ? null : sql`now() - ${o.backupHours} * interval '1 hour'`},
      version = ${o.version ?? null}
      WHERE id = ${id}`);
    return id;
  }
  const ids = (body: { items: Array<{ installationId: string }> }) => body.items.map((x) => x.installationId).sort();

  async function licence(installationId: string, revision: number, validInDays: number) {
    await db.execute(sql`INSERT INTO signing_key (key_id, public_key, active_from) VALUES ('k1', 'x', now()) ON CONFLICT DO NOTHING`);
    await db.insert(schema.license).values({
      installationId,
      revision,
      payload: {},
      envelope: {},
      keyId: 'k1',
      issuedAt: new Date(),
      validUntil: new Date(Date.now() + validInDays * 86_400_000),
    });
  }
  async function release(version: string, channel = 'stable') {
    const [r] = await db
      .insert(schema.release)
      .values({ productId, version, channel, artifacts: [], protocolMin: 1, protocolMax: 1 })
      .returning();
    return r;
  }

  describe('warnings', () => {
    it('silent: lists only silent installations and labels them', async () => {
      const silent = await inst({ beatMin: 60 });
      const fresh = await inst({ beatMin: 1 });
      const never = await inst({ createdMin: 5 });
      const res = await get('fleet?warning=silent');
      expect(res.status).toBe(200);
      expect(ids(res.body)).toEqual([silent]);
      const all = await get('fleet');
      expect(all.body.items).toHaveLength(3);
      const byId = Object.fromEntries(all.body.items.map((x: { installationId: string; warnings: string[] }) => [x.installationId, x.warnings]));
      expect(byId[silent]).toContain('silent');
      expect(byId[fresh]).not.toContain('silent');
      expect(byId[never]).not.toContain('silent');
    });

    it('stale_backup: only heartbeated installations with no backup or one older than 48 h', async () => {
      const old = await inst({ beatMin: 1, backupHours: 72 });
      const none = await inst({ beatMin: 1, backupHours: null });
      await inst({ beatMin: 1, backupHours: 1 });
      await inst({ backupHours: null }); // never heartbeated: not flagged
      const res = await get('fleet?warning=stale_backup');
      expect(ids(res.body)).toEqual([old, none].sort());
    });

    it('old_version: compares numerically against the newest stable release only', async () => {
      await release('1.5.0');
      await release('1.10.0');
      await release('9.0.0', 'beta'); // a beta must not make everything old
      const old = await inst({ beatMin: 1, version: '1.9.0' });
      await inst({ beatMin: 1, version: '1.10.0' });
      await inst({ beatMin: 1, version: 'dev-build' });
      await inst({ beatMin: 1, version: '3.0.0' });
      await inst({ beatMin: 1 });
      const res = await get('fleet?warning=old_version');
      expect(ids(res.body)).toEqual([old]);
    });

    // Review M1/T4: PostgreSQL may run AND operands in any order. Making the regex the most
    // expensive operand forces the ::int[] cast first, which only a CASE guard survives.
    it('old_version: a non-semver version never reaches the cast, even when the planner puts the regex last', async () => {
      await release('1.5.0');
      const old = await inst({ beatMin: 1, version: '1.2.0' });
      await inst({ beatMin: 1, version: 'dev-build' });
      await db.execute(sql`ALTER FUNCTION pg_catalog.textregexeq(text, text) COST 100000`);
      try {
        const res = await get('fleet?warning=old_version');
        expect(ids(res.body)).toEqual([old]);
      } finally {
        await db.execute(sql`ALTER FUNCTION pg_catalog.textregexeq(text, text) COST 1`);
      }
    });

    it('old_version: no stable release means no warning', async () => {
      await inst({ beatMin: 1, version: '0.0.1' });
      expect((await get('fleet?warning=old_version')).body.items).toHaveLength(0);
    });

    it('lease_expiring: judged by the newest licence only', async () => {
      const soon = await inst({ beatMin: 1 });
      await licence(soon, 1, 3);
      const renewed = await inst({ beatMin: 1 });
      await licence(renewed, 1, 3);
      await licence(renewed, 2, 30);
      const far = await inst({ beatMin: 1 });
      await licence(far, 1, 30);
      await inst({ beatMin: 1 }); // no licence
      const res = await get('fleet?warning=lease_expiring');
      expect(ids(res.body)).toEqual([soon]);
      const item = res.body.items[0];
      expect(item.latestValidUntil).toEqual(expect.any(String));
    });
  });

  it('state=silent returns only silent rows and state=ok only healthy active ones', async () => {
    const silent = await inst({ beatMin: 60 });
    const ok1 = await inst({ beatMin: 2 });
    const ok2 = await inst({ createdMin: 3 });
    expect(ids((await get('fleet?state=silent')).body)).toEqual([silent]);
    expect(ids((await get('fleet?state=ok')).body)).toEqual([ok1, ok2].sort());
    expect((await get('fleet?state=bogus')).status).toBe(400);
    expect((await get('fleet?warning=bogus')).status).toBe(400);
  });

  it('productId filters to that product', async () => {
    await inst({ beatMin: 1 });
    const other = await seedSubscription(db, { now: new Date() });
    await seedInstallation(db, other.subscriptionId, 'active');
    const mine = await get(`fleet?productId=${productId}`);
    expect(mine.body.items).toHaveLength(1);
    expect((await get('fleet')).body.items).toHaveLength(2);
  });

  it('targetVersion: the installation target wins over the channel target', async () => {
    const op = await seedOperator(db, { email: 'tg@example.com', roles: ['owner'] });
    const a = await inst({ beatMin: 1 });
    const b = await inst({ beatMin: 1 });
    const c = await inst({ beatMin: 1 });
    const r1 = await release('1.1.0');
    const r2 = await release('1.2.0');
    await db.insert(schema.releaseTarget).values({ productId, channel: 'stable', releaseId: r1.id, createdBy: op.id });
    await db.insert(schema.releaseTarget).values({ productId, installationId: b, releaseId: r2.id, createdBy: op.id });
    await db.execute(sql`UPDATE installation SET release_channel = 'beta' WHERE id = ${c}`);
    const res = await get('fleet');
    const t = Object.fromEntries(res.body.items.map((x: { installationId: string; targetVersion: string | null }) => [x.installationId, x.targetVersion]));
    expect(t).toEqual({ [a]: '1.1.0', [b]: '1.2.0', [c]: null });
  });

  it('pages through 5 rows with limit=2 in three pages, no repeats', async () => {
    const all = [];
    for (let k = 0; k < 5; k++) all.push(await inst({ beatMin: 1 }));
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(`fleet?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.items.map((x: { installationId: string }) => x.installationId));
      cursor = res.body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect([...seen].sort()).toEqual([...all].sort());
  });

  it('a warning filter keeps cursor pages stable', async () => {
    const stale: string[] = [];
    for (let k = 0; k < 3; k++) stale.push(await inst({ beatMin: 1, backupHours: 100 }));
    await inst({ beatMin: 1, backupHours: 1 });
    const p1 = await get('fleet?warning=stale_backup&limit=2');
    expect(p1.body.items).toHaveLength(2);
    const p2 = await get(`fleet?warning=stale_backup&limit=2&cursor=${p1.body.nextCursor}`);
    expect(p2.body.items).toHaveLength(1);
    expect(p2.body.nextCursor).toBeNull();
    expect([...ids(p1.body), ...ids(p2.body)].sort()).toEqual([...stale].sort());
  });

  it('GET fleet/:id returns the item, 404 for an unknown or malformed id', async () => {
    const id = await inst({ beatMin: 1 });
    const res = await get(`fleet/${id}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ installationId: id, warnings: expect.any(Array), kind: 'on_prem' });
    expect((await get('fleet/00000000-0000-4000-8000-000000000000')).body.code).toBe('installation_not_found');
    expect((await get('fleet/not-a-uuid')).status).toBe(404);
  });

  describe('heartbeat history', () => {
    async function beats(installationId: string, count: number, version = '1.0.0') {
      for (let k = 0; k < count; k++) {
        await db.execute(sql`INSERT INTO heartbeat (installation_id, version, received_at, metrics, uptime_sec, error_count)
          VALUES (${installationId}, ${`${version}-${k}`}, now() - ${count - k} * interval '1 minute', '{"a":1}', 100, 2)`);
      }
    }

    it('lists newest first and pages with a cursor', async () => {
      const a = await inst({ beatMin: 1 });
      const b = await inst({ beatMin: 1 });
      await beats(a, 5, 'a');
      await beats(b, 3, 'b');
      const p1 = await get(`installations/${a}/heartbeats?limit=3`);
      expect(p1.status).toBe(200);
      expect(p1.body.items.map((x: { version: string }) => x.version)).toEqual(['a-4', 'a-3', 'a-2']);
      expect(p1.body.items[0]).toMatchObject({ uptimeSec: 100, errorCount: 2, metrics: { a: 1 }, metricsDropped: 0 });
      const p2 = await get(`installations/${a}/heartbeats?limit=3&cursor=${p1.body.nextCursor}`);
      expect(p2.body.items.map((x: { version: string }) => x.version)).toEqual(['a-1', 'a-0']);
      expect(p2.body.nextCursor).toBeNull();
    });

    it("never shows another installation's heartbeats", async () => {
      const a = await inst({ beatMin: 1 });
      const b = await inst({ beatMin: 1 });
      await beats(a, 2, 'a');
      await beats(b, 4, 'b');
      const res = await get(`installations/${a}/heartbeats`);
      expect(res.body.items).toHaveLength(2);
      expect(res.body.items.every((x: { version: string }) => x.version.startsWith('a-'))).toBe(true);
    });

    it('404 for an unknown installation, 400 for a bad cursor', async () => {
      const a = await inst({ beatMin: 1 });
      expect((await get('installations/00000000-0000-4000-8000-000000000000/heartbeats')).body.code).toBe('installation_not_found');
      expect((await get(`installations/${a}/heartbeats?cursor=zzz`)).status).toBe(400);
    });

    it('daily: rejects days=7, returns points oldest first inside the window only', async () => {
      const a = await inst({ beatMin: 1 });
      const b = await inst({ beatMin: 1 });
      await db.execute(sql`INSERT INTO heartbeat_daily (installation_id, day, beats, error_count, last_version) VALUES
        (${a}, (now() AT TIME ZONE 'UTC')::date - 1, 144, 3, '1.2.0'),
        (${a}, (now() AT TIME ZONE 'UTC')::date - 5, 400, 0, '1.1.0'),
        (${a}, (now() AT TIME ZONE 'UTC')::date - 40, 10, 0, '1.0.0'),
        (${a}, (now() AT TIME ZONE 'UTC')::date - 100, 10, 0, '0.9.0'),
        (${b}, (now() AT TIME ZONE 'UTC')::date - 2, 50, 0, '9.9.9')`);
      expect((await get(`installations/${a}/heartbeats/daily?days=7`)).status).toBe(400);
      expect((await get(`installations/${a}/heartbeats/daily`)).status).toBe(400);
      const res = await get(`installations/${a}/heartbeats/daily?days=30`);
      expect(res.status).toBe(200);
      expect(res.body.days).toBe(30);
      expect(res.body.points.map((p: { lastVersion: string }) => p.lastVersion)).toEqual(['1.1.0', '1.2.0']);
      expect(res.body.points[0]).toMatchObject({ beats: 400, uptimeShare: 1, day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
      expect(res.body.points[1]).toMatchObject({ beats: 144, uptimeShare: 0.5, errorCount: 3 });
      expect((await get(`installations/${a}/heartbeats/daily?days=90`)).body.points).toHaveLength(3);
      expect((await get(`installations/${a}/heartbeats/daily?days=730`)).body.points).toHaveLength(4);
    });
  });

  describe('silent events', () => {
    it('lists newest first, filters by installation and pages', async () => {
      const a = await inst({ beatMin: 60 });
      const b = await inst({ beatMin: 60 });
      for (const [id, kind, ago] of [[a, 'silent', 30], [a, 'recovered', 20], [b, 'silent', 10]] as const) {
        await db.execute(sql`INSERT INTO silent_event (installation_id, kind, created_at, notify_error)
          VALUES (${id}, ${kind}, now() - ${ago} * interval '1 minute', 'channel_not_configured')`);
      }
      const res = await get('silent-events?limit=2');
      expect(res.body.items.map((x: { kind: string }) => x.kind)).toEqual(['silent', 'recovered']);
      expect(res.body.items[0]).toMatchObject({ installationId: b, installationName: expect.any(String), clientName: 'Klijent', notifyError: 'channel_not_configured' });
      const next = await get(`silent-events?limit=2&cursor=${res.body.nextCursor}`);
      expect(next.body.items).toHaveLength(1);
      const mine = await get(`silent-events?installationId=${a}`);
      expect(mine.body.items).toHaveLength(2);
      expect(mine.body.items.every((x: { installationId: string }) => x.installationId === a)).toBe(true);
    });
  });

  describe('access', () => {
    it('a readonly operator can read every fleet route', async () => {
      const a = await inst({ beatMin: 1 });
      for (const p of ['fleet', `fleet/${a}`, `installations/${a}/heartbeats`, `installations/${a}/heartbeats/daily?days=30`, 'silent-events']) {
        expect((await get(p, 'readonly')).status).toBe(200);
      }
    });

    it('an operator without installation.read gets 403 on all of them, and no token gets 401', async () => {
      const a = await inst({ beatMin: 1 });
      const paths = ['fleet', `fleet/${a}`, `installations/${a}/heartbeats`, `installations/${a}/heartbeats/daily?days=30`, 'silent-events'];
      for (const p of paths) {
        expect((await get(p, 'norole')).status).toBe(403);
        expect((await http().get(`/admin/v1/${p}`)).status).toBe(401);
      }
    });
  });
});
