import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { createTestApp, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { activatedInstallation, ActivatedInstallation, signedRequest } from './installation-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };

describe('POST /v1/heartbeat, phase 3 (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'heartbeat-keys-e2e-'));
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

  const inst = () => activatedInstallation(db, keys);
  const beat = (i: ActivatedInstallation, body: unknown) => {
    const r = signedRequest(i, { method: 'POST', path: '/v1/heartbeat', body: JSON.stringify(body) });
    return http().post(r.path).set(r.headers).set('Content-Type', 'application/json').send(r.body);
  };
  const rowsOf = (id: string) => db.select().from(schema.heartbeat).where(eq(schema.heartbeat.installationId, id));
  const installationOf = async (id: string) => (await db.select().from(schema.installation).where(eq(schema.installation.id, id)))[0];
  // A counter, not the clock: two manifests published in the same millisecond must not share a version.
  let manifestSeq = 0;
  const publishMetricTypes = (productId: string, metricTypes: unknown[], createdAt = new Date()) =>
    db.insert(schema.productManifest).values({ productId, version: `1.0.${++manifestSeq}`, content: { metric_types: metricTypes }, createdAt });

  // Review Focus 1: a gateway deployed before phase 3 sends exactly this.
  it('a bare {version} heartbeat gives 200 with the old fields intact and the new ones at their defaults', async () => {
    const i = await inst();
    const res = await beat(i, { version: '1.0.0' }).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Math.abs(Date.parse(res.body.serverTime) - Date.now())).toBeLessThan(10_000);
    expect(res.body.latestRevision).toBe(1);
    expect(res.body).toMatchObject({ releaseChannel: 'stable', target: null, metricsDropped: 0 });
    expect(await rowsOf(i.installationId)).toHaveLength(1);
  });

  // Review M3: a beat that waits on the row lock behind the silent sweep must still
  // be stamped later than the sweep's silent_since, or the recovery is missed.
  it('a heartbeat that waited on the row lock is stamped after the silent_since written meanwhile', async () => {
    const i = await inst();
    let pending: Promise<unknown> = Promise.resolve();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM installation WHERE id = ${i.installationId} FOR NO KEY UPDATE`);
      pending = beat(i, { version: '1.4.2' }).then((r) => r);
      // Wait until the beat is really blocked on our row lock (not just slow to start).
      let blocked = false;
      for (let n = 0; n < 100 && !blocked; n++) {
        // pg_stat_activity is snapshotted on first read inside a transaction; without clearing it the
        // loop keeps seeing the first answer and never notices the beat waiting (review minor 10).
        await tx.execute(sql`SELECT pg_stat_clear_snapshot()`);
        const { rows } = await tx.execute(sql`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE 'update "installation"%'`);
        blocked = rows.length > 0;
        if (!blocked) await new Promise((r) => setTimeout(r, 50));
      }
      // Without this the test passes when the beat never waited, and then proves nothing about the lock.
      expect(blocked).toBe(true);
      await new Promise((r) => setTimeout(r, 100));
      await tx.execute(sql`UPDATE installation SET silent_since = clock_timestamp() WHERE id = ${i.installationId}`);
    });
    expect(((await pending) as { status: number }).status).toBe(200);
    // Compared in SQL at microsecond precision, like the worker's recovery check: a JS Date
    // truncates to milliseconds, and a beat woken by the commit can land in the same millisecond.
    const { rows } = await db.execute(sql`SELECT last_heartbeat_at > silent_since AS later FROM installation WHERE id = ${i.installationId}`);
    expect(rows).toEqual([{ later: true }]);
  });

  it('a full body writes one heartbeat row with every field and updates the installation', async () => {
    const i = await inst();
    const at = new Date(Date.now() - 3_600_000).toISOString();
    const backup = new Date(Date.now() - 7_200_000).toISOString();
    await beat(i, {
      version: '1.4.2',
      protocolVersion: 3,
      uptimeSec: 86400,
      services: { api: 'ok', printer: 'degraded' },
      lastBackupAt: backup,
      errorCount: 2,
      updateResult: { status: 'failed', version: '1.5.0', reason: 'health check timeout', at },
    }).expect(200);

    const rows = await rowsOf(i.installationId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      version: '1.4.2',
      protocolVersion: 3,
      uptimeSec: 86400,
      services: { api: 'ok', printer: 'degraded' },
      errorCount: 2,
      updateResult: { status: 'failed', version: '1.5.0', reason: 'health check timeout', at },
      metrics: {},
      metricsDropped: 0,
    });
    expect(rows[0].lastBackupAt!.toISOString()).toBe(backup);
    const row = await installationOf(i.installationId);
    expect(row).toMatchObject({ version: '1.4.2', protocolVersion: 3, lastUpdateResult: { status: 'failed', version: '1.5.0', reason: 'health check timeout', at } });
    expect(row.lastBackupAt!.toISOString()).toBe(backup);
    expect(row.lastHeartbeatAt).not.toBeNull();
  });

  // Review I2: optional telemetry must never turn a live gateway into a silent one.
  it('errorCount above the contract maximum is clamped and answered 200', async () => {
    const i = await inst();
    await beat(i, { version: '1.0.0', errorCount: 1000001 }).expect(200);
    expect((await rowsOf(i.installationId))[0].errorCount).toBe(1000000);
  });

  it('a NUL in updateResult.reason or a string metric answers 200 with the old fields, not 500', async () => {
    const i = await inst();
    await publishMetricTypes(i.seed.productId, [{ key: 'mode', name: 'Režim', type: 'string' }]);
    const res = await beat(i, {
      version: '1.0.0',
      metrics: { mode: 'a\u0000b' },
      updateResult: { status: 'failed', reason: 'x\u0000y', at: new Date().toISOString() },
    }).expect(200);
    expect(res.body).toMatchObject({ latestRevision: 1, releaseChannel: 'stable', metricsDropped: 2 });
    const [row] = await rowsOf(i.installationId);
    expect(row.metrics).toEqual({});
    expect(row.updateResult).toMatchObject({ status: 'failed' });
    expect(row.updateResult).not.toHaveProperty('reason');
  });

  it('a field that is not sent leaves the installation column as it was', async () => {
    const i = await inst();
    await beat(i, { version: '1.0.0', protocolVersion: 2, errorCount: 0, updateResult: { status: 'succeeded', at: new Date().toISOString() } }).expect(200);
    await beat(i, { version: '1.0.1' }).expect(200);
    const row = await installationOf(i.installationId);
    expect(row.protocolVersion).toBe(2);
    expect(row.lastUpdateResult).toMatchObject({ status: 'succeeded' });
    expect(row.version).toBe('1.0.1');
    expect(await rowsOf(i.installationId)).toHaveLength(2);
  });

  it('metrics are stored filtered against the newest published manifest, with the dropped count in the response and the row', async () => {
    const i = await inst();
    // An older manifest declares nothing useful; only the newest one counts.
    await publishMetricTypes(i.seed.productId, [], new Date(Date.now() - 86_400_000));
    await publishMetricTypes(i.seed.productId, [
      { key: 'orders_open', name: 'Otvorene', type: 'number' },
      { key: 'mode', name: 'Režim', type: 'string' },
    ]);
    const res = await beat(i, { version: '1.0.0', metrics: { orders_open: 4, mode: 7, unknown_key: 1 } }).expect(200);
    expect(res.body.metricsDropped).toBe(2);
    const [row] = await rowsOf(i.installationId);
    expect(row.metrics).toEqual({ orders_open: 4 });
    expect(row.metricsDropped).toBe(2);
  });

  it('without a published manifest every metric is dropped and counted', async () => {
    const i = await inst();
    const res = await beat(i, { version: '1.0.0', metrics: { a: 1, b: 2 } }).expect(200);
    expect(res.body.metricsDropped).toBe(2);
    expect((await rowsOf(i.installationId))[0].metrics).toEqual({});
  });

  it('a manifest of ANOTHER product does not declare metrics for this installation', async () => {
    const i = await inst();
    const other = await inst();
    await publishMetricTypes(other.seed.productId, [{ key: 'orders_open', name: 'Otvorene', type: 'number' }]);
    const res = await beat(i, { version: '1.0.0', metrics: { orders_open: 4 } }).expect(200);
    expect(res.body.metricsDropped).toBe(1);
  });

  it('an old stored manifest without "type" reads as number', async () => {
    const i = await inst();
    await publishMetricTypes(i.seed.productId, [{ key: 'bookings', name: 'Rezervacije', unit: 'count' }]);
    const res = await beat(i, { version: '1.0.0', metrics: { bookings: 3 } }).expect(200);
    expect(res.body.metricsDropped).toBe(0);
    expect((await rowsOf(i.installationId))[0].metrics).toEqual({ bookings: 3 });
  });

  it('too many metrics still gives 200 (liveness first) and stores {}', async () => {
    const i = await inst();
    const metrics = Object.fromEntries(Array.from({ length: 51 }, (_, n) => [`m${n}`, 1]));
    const res = await beat(i, { version: '1.0.0', metrics }).expect(200);
    expect(res.body.metricsDropped).toBe(51);
    expect((await rowsOf(i.installationId))[0].metrics).toEqual({});
  });

  it('an unknown top-level field gives 422 unknown_field and writes no row and no installation change', async () => {
    const i = await inst();
    const res = await beat(i, { version: '1.0.0', extra: 1 });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unknown_field');
    expect(await rowsOf(i.installationId)).toHaveLength(0);
    expect((await installationOf(i.installationId)).lastHeartbeatAt).toBeNull();
  });

  it('a future timestamp gives 422 invalid_timestamp and writes nothing', async () => {
    const i = await inst();
    const res = await beat(i, { version: '1.0.0', lastBackupAt: new Date(Date.now() + 6 * 60_000).toISOString() });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_timestamp');
    expect(await rowsOf(i.installationId)).toHaveLength(0);
  });

  it('a revoked installation gets 403 and writes no row; another installation\'s row stays', async () => {
    const revoked = await inst();
    const other = await inst();
    await beat(other, { version: '1.0.0' }).expect(200);
    await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, revoked.installationId));
    const res = await beat(revoked, { version: '1.0.0' });
    expect(res.status).toBe(403);
    expect(await rowsOf(revoked.installationId)).toHaveLength(0);
    expect(await rowsOf(other.installationId)).toHaveLength(1);
  });

  // Review T1: the real resolver, through the real route. A protocol version reported in THIS heartbeat
  // decides whether the target is in this same response (the beat writes it before the resolver reads it).
  it('a heartbeat reporting an incompatible protocol gets target null in the same response; a compatible one gets the view', async () => {
    const i = await inst();
    const op = await seedOperator(db, { email: 'hb-target@example.com', roles: ['owner'] });
    const artifacts = [{ name: 'site-gateway', ref: 'https://example.com/bundle.zip', digest: `sha256:${'a'.repeat(64)}` }];
    const [release] = await db
      .insert(schema.release)
      .values({ productId: i.seed.productId, version: '1.5.0', channel: 'stable', artifacts, protocolMin: 2, protocolMax: 3, notes: 'n' })
      .returning();
    await db.insert(schema.releaseTarget).values({ productId: i.seed.productId, installationId: i.installationId, releaseId: release.id, createdBy: op.id });

    expect((await beat(i, { version: '1.0.0', protocolVersion: 1 }).expect(200)).body.target).toBeNull();
    expect((await beat(i, { version: '1.0.0', protocolVersion: 4 }).expect(200)).body.target).toBeNull();
    const ok = await beat(i, { version: '1.0.0', protocolVersion: 3 }).expect(200);
    expect(ok.body.target).toEqual({ version: '1.5.0', channel: 'stable', artifacts, protocolMin: 2, protocolMax: 3, notes: 'n' });
    // A beat that does not report a protocol uses the stored one (3, compatible).
    expect((await beat(i, { version: '1.0.0' }).expect(200)).body.target).not.toBeNull();
  });

  // Idempotency: an optional `seq` lets a client resend a beat whose answer was lost without double counting.
  describe('seq', () => {
    it('a repeated or older seq is answered like a normal beat but adds no history row; a higher seq is stored', async () => {
      const i = await inst();
      const first = await beat(i, { version: '1.0.0', errorCount: 3, seq: 5 }).expect(200);
      const dup = await beat(i, { version: '1.0.0', errorCount: 3, seq: 5 }).expect(200);
      const old = await beat(i, { version: '1.0.0', errorCount: 9, seq: 4 }).expect(200);
      expect(Object.keys(dup.body).sort()).toEqual(Object.keys(first.body).sort());
      expect(dup.body.latestRevision).toBe(first.body.latestRevision);
      expect(old.body.releaseChannel).toBe('stable');
      expect(await rowsOf(i.installationId)).toHaveLength(1);
      await beat(i, { version: '1.0.0', errorCount: 1, seq: 6 }).expect(200);
      expect(await rowsOf(i.installationId)).toHaveLength(2);
      expect((await installationOf(i.installationId)).lastHeartbeatSeq).toBe(6);
    });

    // Optional telemetry never fails a beat (liveness first): an unusable seq is dropped, the beat counts as unnumbered.
    it('seq 0 is valid; a negative, fractional or text seq is ignored and the beat is stored', async () => {
      const i = await inst();
      await beat(i, { version: '1.0.0', seq: 0 }).expect(200);
      for (const seq of [-1, 1.5, '3']) await beat(i, { version: '1.0.0', seq }).expect(200);
      expect(await rowsOf(i.installationId)).toHaveLength(4);
      expect((await installationOf(i.installationId)).lastHeartbeatSeq).toBe(0);
    });

    it('beats without seq always store a row, also after a seq beat', async () => {
      const i = await inst();
      await beat(i, { version: '1.0.0', seq: 2 }).expect(200);
      await beat(i, { version: '1.0.0' }).expect(200);
      await beat(i, { version: '1.0.0' }).expect(200);
      expect(await rowsOf(i.installationId)).toHaveLength(3);
    });

    it('a duplicate beat from a revoked installation is still 403', async () => {
      const i = await inst();
      await beat(i, { version: '1.0.0', seq: 1 }).expect(200);
      await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, i.installationId));
      // A higher seq, so the status filter on the claim (not the seq compare) is what refuses it.
      await beat(i, { version: '1.0.0', seq: 2 }).expect(403);
      expect((await installationOf(i.installationId)).lastHeartbeatSeq).toBe(1);
    });

    // Floor assertions: the Promise.all must really have run 5 beats and exactly one may count.
    it('five identical beats fired in parallel add exactly one history row', async () => {
      const i = await inst();
      const results = await Promise.all(Array.from({ length: 5 }, () => beat(i, { version: '1.0.0', errorCount: 2, seq: 7 })));
      expect(results).toHaveLength(5);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await rowsOf(i.installationId)).toHaveLength(1);
      expect((await installationOf(i.installationId)).lastHeartbeatSeq).toBe(7);
    });

    it('a repeated seq leaves version and protocol unchanged', async () => {
      const i = await inst();
      await beat(i, { version: '1.0.0', protocolVersion: 2, seq: 3 }).expect(200);
      await beat(i, { version: '9.9.9', protocolVersion: 3, seq: 3 }).expect(200);
      const row = await installationOf(i.installationId);
      expect(row.version).toBe('1.0.0');
      expect(row.protocolVersion).toBe(2);
    });

    // Poisoning guard: one absurd seq must not freeze an installation for good.
    it('a seq more than 1,000,000 above the stored one is 422 and changes nothing; exactly 1,000,000 above is accepted', async () => {
      const i = await inst();
      await beat(i, { version: '1.0.0', seq: 10 }).expect(200);
      const res = await beat(i, { version: '1.0.0', seq: 10 + 1_000_001 }).expect(422);
      expect(res.body.code).toBe('seq_out_of_range');
      expect((await installationOf(i.installationId)).lastHeartbeatSeq).toBe(10);
      expect(await rowsOf(i.installationId)).toHaveLength(1);
      await beat(i, { version: '1.0.0', seq: 10 + 1_000_000 }).expect(200);
      expect(await rowsOf(i.installationId)).toHaveLength(2);
      await beat(i, { version: '1.0.0', seq: Number.MAX_SAFE_INTEGER }).expect(422);
    });
  });
});
