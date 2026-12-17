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
import { ActivatedInstallation, activatedInstallation, signedRequest } from './installation-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const ARTIFACTS = [{ name: 'site-gateway', ref: 'https://example.com/bundle.zip', digest: `sha256:${'b'.repeat(64)}` }];

describe('release targets (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  let support: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'release-targets-keys-e2e-'));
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
    support = await loginToken(app, await seedOperator(db, { email: 'support@example.com', roles: ['support'] }));
  });

  const inst = (opts: Parameters<typeof activatedInstallation>[2] = {}) => activatedInstallation(db, keys, opts);
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const setTarget = (body: Record<string, unknown>, token = support) =>
    http().post('/admin/v1/release-targets').set(auth(token)).send(body);
  async function addRelease(productId: string, version = '1.5.0', protocolMin = 2, protocolMax = 3) {
    const [r] = await db
      .insert(schema.release)
      .values({ productId, version, channel: 'stable', artifacts: ARTIFACTS, protocolMin, protocolMax })
      .returning();
    return r;
  }
  const setProtocol = (id: string, protocolVersion: number | null) =>
    db.update(schema.installation).set({ protocolVersion }).where(eq(schema.installation.id, id));
  const targets = () => db.select().from(schema.releaseTarget);
  const audits = (action: string) =>
    db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, action)).orderBy(schema.auditEvent.seq);
  const getTarget = (i: ActivatedInstallation) => {
    const r = signedRequest(i, { path: '/v1/releases/target' });
    return http().get(r.path).set(r.headers);
  };

  it('support sets an installation target: 200 with the item and protocolUnknown', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    const res = await setTarget({ releaseId: r.id, installationId: i.installationId, windowStart: '22:00', windowEnd: '05:00' }).expect(200);
    expect(res.body).toEqual({
      target: {
        id: expect.any(String),
        productId: i.seed.productId,
        productKey: i.seed.productKey,
        installationId: i.installationId,
        installationName: 'Lokal',
        channel: null,
        releaseId: r.id,
        version: '1.5.0',
        windowStart: '22:00',
        windowEnd: '05:00',
        windowTz: 'Europe/Belgrade',
        updatedAt: expect.any(String),
      },
      protocolUnknown: 1,
    });
    expect(await targets()).toHaveLength(1);
  });

  it('sales -> 403 and nothing is written', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    const sales = await loginToken(app, await seedOperator(db, { email: 'sales@example.com', roles: ['sales'] }));
    await setTarget({ releaseId: r.id, installationId: i.installationId }, sales).expect(403);
    expect(await targets()).toHaveLength(0);
  });

  it('a known incompatible protocol (installation 1, release min 2) -> 409 protocol_incompatible, nothing written', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    await setProtocol(i.installationId, 1);
    const res = await setTarget({ releaseId: r.id, installationId: i.installationId }).expect(409);
    expect(res.body.code).toBe('protocol_incompatible');
    expect(await targets()).toHaveLength(0);
    expect(await audits('release_target.set')).toHaveLength(0);
  });

  it('a compatible known protocol -> 200 with protocolUnknown 0', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    await setProtocol(i.installationId, 3);
    expect((await setTarget({ releaseId: r.id, installationId: i.installationId }).expect(200)).body.protocolUnknown).toBe(0);
  });

  it('a channel target is refused when one stable member is incompatible, even with a compatible member present', async () => {
    const bad = await inst();
    const good = await inst({ seed: bad.seed });
    const r = await addRelease(bad.seed.productId);
    await setProtocol(bad.installationId, 1);
    await setProtocol(good.installationId, 2);
    const res = await setTarget({ releaseId: r.id, channel: 'stable' }).expect(409);
    expect(res.body.code).toBe('protocol_incompatible');
    expect(res.body.message).toContain('1');
    expect(await targets()).toHaveLength(0);

    // The incompatible member moves to beta: stable no longer contains it, and a
    // never-reported stable member is counted as unknown.
    await db.update(schema.installation).set({ releaseChannel: 'beta' }).where(eq(schema.installation.id, bad.installationId));
    await inst({ seed: bad.seed });
    const ok = await setTarget({ releaseId: r.id, channel: 'stable' }).expect(200);
    expect(ok.body.protocolUnknown).toBe(1);
    expect(ok.body.target).toMatchObject({ channel: 'stable', installationId: null, installationName: null, productId: bad.seed.productId });
  });

  it('a release of another product -> 422 product_mismatch', async () => {
    const i = await inst();
    const other = await inst();
    const r = await addRelease(other.seed.productId);
    const res = await setTarget({ releaseId: r.id, installationId: i.installationId }).expect(422);
    expect(res.body.code).toBe('product_mismatch');
    expect(await targets()).toHaveLength(0);
  });

  it('unknown release or installation -> 404; neither or both scopes -> 422', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    expect((await setTarget({ releaseId: '00000000-0000-4000-8000-000000000000', installationId: i.installationId }).expect(404)).body.code).toBe('release_not_found');
    expect((await setTarget({ releaseId: r.id, installationId: '00000000-0000-4000-8000-000000000000' }).expect(404)).body.code).toBe('installation_not_found');
    await setTarget({ releaseId: r.id }).expect(422);
    await setTarget({ releaseId: r.id, installationId: i.installationId, channel: 'stable' }).expect(422);
    expect(await targets()).toHaveLength(0);
  });

  it('a bad window -> 422 window_invalid', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    for (const w of [
      { windowStart: '03:00', windowEnd: '03:00' },
      { windowStart: '01:00', windowEnd: '03:00', windowTz: 'Mars/Base' },
      { windowStart: '01:00' },
    ]) {
      expect((await setTarget({ releaseId: r.id, installationId: i.installationId, ...w }).expect(422)).body.code).toBe('window_invalid');
    }
    expect(await targets()).toHaveLength(0);
  });

  it('two concurrent POSTs for the same installation leave one row (unique index plus upsert; the scope lock itself is not proven here)', async () => {
    const i = await inst();
    const r1 = await addRelease(i.seed.productId, '1.5.0');
    const r2 = await addRelease(i.seed.productId, '1.6.0');
    const [a, b] = await Promise.all([
      setTarget({ releaseId: r1.id, installationId: i.installationId }),
      setTarget({ releaseId: r2.id, installationId: i.installationId }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await targets()).toHaveLength(1);
    expect(await audits('release_target.set')).toHaveLength(2);
  });

  it('setting again replaces the row and audits before and after', async () => {
    const i = await inst();
    const r1 = await addRelease(i.seed.productId, '1.5.0');
    const r2 = await addRelease(i.seed.productId, '1.6.0');
    const first = await setTarget({ releaseId: r1.id, installationId: i.installationId }).expect(200);
    const second = await setTarget({ releaseId: r2.id, installationId: i.installationId, windowStart: '01:00', windowEnd: '03:00' }).expect(200);
    expect(second.body.target.id).toBe(first.body.target.id);
    const rows = await targets();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ releaseId: r2.id, windowStart: '01:00', windowEnd: '03:00' });
    const ev = await audits('release_target.set');
    expect(ev).toHaveLength(2);
    expect(ev[0].before).toBeNull();
    expect(ev[1]).toMatchObject({
      actorType: 'operator',
      entityType: 'release_target',
      entityId: first.body.target.id,
      before: { releaseId: r1.id, version: '1.5.0', windowStart: null },
      after: { releaseId: r2.id, version: '1.6.0', windowStart: '01:00', windowEnd: '03:00' },
    });
  });

  it('DELETE -> 204 and an audit entry, then a second DELETE -> 404', async () => {
    const i = await inst();
    const r = await addRelease(i.seed.productId);
    const set = await setTarget({ releaseId: r.id, installationId: i.installationId }).expect(200);
    await http().delete(`/admin/v1/release-targets/${set.body.target.id}`).set(auth(support)).expect(204);
    expect(await targets()).toHaveLength(0);
    const [ev] = await audits('release_target.clear');
    expect(ev).toMatchObject({ entityId: set.body.target.id, before: { releaseId: r.id }, after: null });
    const again = await http().delete(`/admin/v1/release-targets/${set.body.target.id}`).set(auth(support)).expect(404);
    expect(again.body.code).toBe('release_target_not_found');
    await http().delete('/admin/v1/release-targets/not-a-uuid').set(auth(support)).expect(404);
  });

  it('PATCH channel -> beta, audited, and the resolver now picks the beta channel target', async () => {
    const i = await inst();
    const stable = await addRelease(i.seed.productId, '1.5.0');
    const beta = await addRelease(i.seed.productId, '2.0.0');
    await setTarget({ releaseId: stable.id, channel: 'stable' }).expect(200);
    await setTarget({ releaseId: beta.id, channel: 'beta' }).expect(200);
    expect((await getTarget(i).expect(200)).body.target.version).toBe('1.5.0');

    const res = await http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }).expect(200);
    expect(res.body).toEqual({ id: i.installationId, releaseChannel: 'beta' });
    const [ev] = await audits('installation.channel');
    expect(ev).toMatchObject({ entityId: i.installationId, before: { releaseChannel: 'stable' }, after: { releaseChannel: 'beta' } });
    const now = await getTarget(i).expect(200);
    expect(now.body).toMatchObject({ releaseChannel: 'beta', target: { version: '2.0.0' } });
  });

  // Review M5
  it('PATCH channel refuses a hosted or revoked installation (422) and changes nothing', async () => {
    const hosted = await inst();
    await db.update(schema.installation).set({ kind: 'hosted' }).where(eq(schema.installation.id, hosted.installationId));
    const revoked = await inst({ installationStatus: 'revoked' });
    for (const i of [hosted, revoked]) {
      const res = await http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }).expect(422);
      expect(res.body.code).toBe('installation_not_eligible');
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      expect(row.releaseChannel).toBe('stable');
    }
    expect(await audits('installation.channel')).toHaveLength(0);
  });

  it('PATCH channel is 409 protocol_incompatible when the new channel target needs a protocol the installation does not speak', async () => {
    const i = await inst();
    const beta = await addRelease(i.seed.productId, '2.0.0', 2, 3);
    await setTarget({ releaseId: beta.id, channel: 'beta' }).expect(200);
    await setProtocol(i.installationId, 1);
    const res = await http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }).expect(409);
    expect(res.body.code).toBe('protocol_incompatible');
    const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
    expect(row.releaseChannel).toBe('stable');

    await setProtocol(i.installationId, 2);
    await http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }).expect(200);
  });

  // Lock order is product row, then installation row, in both setChannel and the channel setTarget.
  it('PATCH channel waits for the product row lock that a channel target change holds', async () => {
    const i = await inst();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const gotLock = new Promise<void>((r) => (locked = r));
    const holder = db.transaction(async (tx) => {
      await tx.select({ id: schema.product.id }).from(schema.product).where(eq(schema.product.id, i.seed.productId)).for('no key update');
      locked();
      await held;
    });
    await gotLock;
    let done = false;
    const patch = http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 500));
    expect(done).toBe(false);
    release();
    await holder;
    expect((await patch).status).toBe(200);
  });

  it('a channel switch racing a beta target change never leaves an incompatible installation on beta', async () => {
    for (let n = 0; n < 5; n++) {
      await resetDb(db);
      await keys.rotate(SYSTEM_ACTOR);
      support = await loginToken(app, await seedOperator(db, { email: 'support@example.com', roles: ['support'] }));
      const i = await inst();
      await setProtocol(i.installationId, 1);
      const old = await addRelease(i.seed.productId, '2.0.0', 1, 3);
      const next = await addRelease(i.seed.productId, '3.0.0', 2, 3);
      await setTarget({ releaseId: old.id, channel: 'beta' }).expect(200);
      const [a, b] = await Promise.all([
        http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'beta' }),
        setTarget({ releaseId: next.id, channel: 'beta' }),
      ]);
      expect([a.status, b.status].every((s) => s === 200 || s === 409)).toBe(true);
      expect(a.status === 200 && b.status === 200).toBe(false);
      const [row] = await db.select().from(schema.installation).where(eq(schema.installation.id, i.installationId));
      const [t] = await db.select().from(schema.releaseTarget);
      const [rel] = await db.select().from(schema.release).where(eq(schema.release.id, t.releaseId));
      if (row.releaseChannel === 'beta') expect(row.protocolVersion! >= rel.protocolMin && row.protocolVersion! <= rel.protocolMax).toBe(true);
    }
  });

  it('PATCH channel: unknown installation -> 404, bad channel -> 422', async () => {
    const i = await inst();
    await http().patch('/admin/v1/installations/00000000-0000-4000-8000-000000000000/channel').set(auth(support)).send({ channel: 'beta' }).expect(404);
    await http().patch(`/admin/v1/installations/${i.installationId}/channel`).set(auth(support)).send({ channel: 'nightly' }).expect(422);
    expect(await audits('installation.channel')).toHaveLength(0);
  });

  it('GET releases and GET release-targets list what exists, filtered by product', async () => {
    const i = await inst();
    const other = await inst();
    const r = await addRelease(i.seed.productId);
    await addRelease(other.seed.productId, '9.0.0');
    await setTarget({ releaseId: r.id, installationId: i.installationId }).expect(200);

    const all = await http().get('/admin/v1/releases').set(auth(support)).expect(200);
    expect(all.body.items).toHaveLength(2);
    const mine = await http().get(`/admin/v1/releases?productId=${i.seed.productId}`).set(auth(support)).expect(200);
    expect(mine.body).toEqual({
      items: [
        {
          id: r.id,
          productId: i.seed.productId,
          productKey: i.seed.productKey,
          version: '1.5.0',
          channel: 'stable',
          artifacts: ARTIFACTS,
          protocolMin: 2,
          protocolMax: 3,
          notes: '',
          publishedAt: expect.any(String),
        },
      ],
      nextCursor: null,
    });
    const page = await http().get('/admin/v1/releases?limit=1').set(auth(support)).expect(200);
    expect(page.body.items).toHaveLength(1);
    const next = await http().get(`/admin/v1/releases?limit=1&cursor=${page.body.nextCursor}`).set(auth(support)).expect(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0].id).not.toBe(page.body.items[0].id);

    const t = await http().get(`/admin/v1/release-targets?productId=${i.seed.productId}`).set(auth(support)).expect(200);
    expect(t.body.items).toHaveLength(1);
    expect(t.body.items[0]).toMatchObject({ installationId: i.installationId, version: '1.5.0' });
    const none = await http().get(`/admin/v1/release-targets?productId=${other.seed.productId}`).set(auth(support)).expect(200);
    expect(none.body.items).toEqual([]);
  });
});
