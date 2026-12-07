import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { KeysService } from '../src/keys/keys.service';
import { hashServiceToken, newServiceToken, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp, seedOperator } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { ActivatedInstallation, activatedInstallation, newNonce, signedRequest, SignedOptions } from './installation-fixtures';

const SYSTEM_ACTOR = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
const DIGEST = `sha256:${'a'.repeat(64)}`;
const ARTIFACTS = [{ name: 'site-gateway', ref: 'https://example.com/bundle.zip', digest: DIGEST }];

// Local HH:MM in UTC, `min` minutes from now: windows are built around the real
// clock because the resolver reads it.
const hhmm = (min: number) => new Date(Date.now() + min * 60_000).toISOString().slice(11, 16);
const IN_WINDOW = { windowStart: hhmm(-60), windowEnd: hhmm(60), windowTz: 'UTC' };
const OUT_WINDOW = { windowStart: hhmm(120), windowEnd: hhmm(180), windowTz: 'UTC' };

describe('releases (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  let keys: KeysService;
  let operatorId: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'releases-keys-e2e-'));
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
    operatorId = (await seedOperator(db, { email: 'support@example.com', roles: ['support'] })).id;
  });

  const inst = (opts: Parameters<typeof activatedInstallation>[2] = {}) => activatedInstallation(db, keys, opts);
  async function tokenFor(productId: string, role: ServiceTokenRole = 'product_publisher') {
    const token = newServiceToken();
    const [row] = await db
      .insert(schema.serviceToken)
      .values({ productId, role, name: 'ci', tokenHash: hashServiceToken(token) })
      .returning({ id: schema.serviceToken.id });
    return { token, id: row.id };
  }
  const publish = (productKey: string, token: string, body: unknown) =>
    http().post(`/v1/products/${productKey}/releases`).set({ Authorization: `Bearer ${token}` }).send(body as object);
  const releaseBody = (over: Record<string, unknown> = {}) => ({
    version: '1.5.0',
    channel: 'stable',
    artifacts: ARTIFACTS,
    protocolMin: 2,
    protocolMax: 3,
    notes: 'Ispravke štampe.',
    ...over,
  });
  const releases = () => db.select().from(schema.release);
  const audits = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);

  async function addRelease(productId: string, over: Partial<typeof schema.release.$inferInsert> = {}) {
    const [r] = await db
      .insert(schema.release)
      .values({ productId, version: '1.5.0', channel: 'stable', artifacts: ARTIFACTS, protocolMin: 2, protocolMax: 3, notes: 'n', ...over })
      .returning();
    return r;
  }
  async function addTarget(v: Partial<typeof schema.releaseTarget.$inferInsert> & { productId: string; releaseId: string }) {
    await db.insert(schema.releaseTarget).values({ createdBy: operatorId, ...v });
  }
  const view = (version: string, channel = 'stable') => ({
    version,
    channel,
    artifacts: ARTIFACTS,
    protocolMin: 2,
    protocolMax: 3,
    notes: 'n',
  });

  const signed = (i: ActivatedInstallation, o: Partial<SignedOptions> = {}) => {
    const r = signedRequest(i, { path: '/v1/releases/target', ...o });
    let t = http()[r.method.toLowerCase() as 'get' | 'post'](r.path).set(r.headers);
    if (r.body !== '') t = t.set('Content-Type', 'application/json').send(r.body);
    return t;
  };
  const getTarget = (i: ActivatedInstallation, o: Partial<SignedOptions> = {}) => signed(i, o);

  describe('POST /v1/products/:productKey/releases', () => {
    it('a product_publisher token publishes: 201, the row and a service audit entry', async () => {
      const i = await inst();
      const t = await tokenFor(i.seed.productId);
      const res = await publish(i.seed.productKey, t.token, releaseBody()).expect(201);
      expect(res.body).toEqual({ id: expect.any(String), version: '1.5.0', channel: 'stable', publishedAt: expect.any(String) });
      const [row] = await releases();
      expect(row).toMatchObject({ id: res.body.id, productId: i.seed.productId, artifacts: ARTIFACTS, protocolMin: 2, protocolMax: 3, publishedBy: t.id });
      const ev = (await audits()).filter((a) => a.action === 'release.publish');
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ actorType: 'service', actorId: t.id, entityType: 'release', entityId: res.body.id });
    });

    it('the same version again -> 409 release_exists and still one row', async () => {
      const i = await inst();
      const t = await tokenFor(i.seed.productId);
      await publish(i.seed.productKey, t.token, releaseBody()).expect(201);
      const res = await publish(i.seed.productKey, t.token, releaseBody({ channel: 'beta' })).expect(409);
      expect(res.body.code).toBe('release_exists');
      expect(await releases()).toHaveLength(1);
    });

    it.each([
      ['protocolMin > protocolMax', { protocolMin: 4, protocolMax: 3 }],
      ['a bad digest', { artifacts: [{ ...ARTIFACTS[0], digest: 'sha256:xyz' }] }],
      ['version 1.0', { version: '1.0' }],
      ['no artifacts', { artifacts: [] }],
      ['an unknown channel', { channel: 'nightly' }],
      ['an invalid manifest', { manifest: { version: '1.5.0' } }],
    ])('%s -> 422 and nothing is written', async (_name, over) => {
      const i = await inst();
      const t = await tokenFor(i.seed.productId);
      const res = await publish(i.seed.productKey, t.token, releaseBody(over)).expect(422);
      expect(res.body.code).toBe('validation_error');
      expect(await releases()).toHaveLength(0);
    });

    it('an unknown field -> 422 unknown_field', async () => {
      const i = await inst();
      const t = await tokenFor(i.seed.productId);
      const res = await publish(i.seed.productKey, t.token, releaseBody({ publishedBy: 'x' })).expect(422);
      expect(res.body.code).toBe('unknown_field');
    });

    it('a hosted_service token -> 403 forbidden_role, nothing written', async () => {
      const i = await inst();
      const t = await tokenFor(i.seed.productId, 'hosted_service');
      const res = await publish(i.seed.productKey, t.token, releaseBody()).expect(403);
      expect(res.body.code).toBe('forbidden_role');
      expect(await releases()).toHaveLength(0);
    });

    it('another product\'s token on this :productKey -> 403 forbidden_product, nothing written', async () => {
      const a = await inst();
      const b = await inst();
      const tb = await tokenFor(b.seed.productId);
      const res = await publish(a.seed.productKey, tb.token, releaseBody()).expect(403);
      expect(res.body.code).toBe('forbidden_product');
      expect(await releases()).toHaveLength(0);
    });
  });

  describe('GET /v1/releases/target', () => {
    it('no target -> { releaseChannel: stable, target: null }, not cached', async () => {
      const i = await inst();
      await addRelease(i.seed.productId); // a release alone targets nobody
      const res = await getTarget(i).expect(200);
      expect(res.body).toEqual({ releaseChannel: 'stable', target: null });
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('an installation target inside its window -> the TargetView', async () => {
      const i = await inst();
      const r = await addRelease(i.seed.productId);
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: r.id, ...IN_WINDOW });
      const res = await getTarget(i).expect(200);
      expect(res.body).toEqual({ releaseChannel: 'stable', target: view('1.5.0') });
    });

    it('an installation target with no window -> the TargetView', async () => {
      const i = await inst();
      const r = await addRelease(i.seed.productId);
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: r.id });
      expect((await getTarget(i).expect(200)).body.target).toEqual(view('1.5.0'));
    });

    it('outside its window -> null', async () => {
      const i = await inst();
      const r = await addRelease(i.seed.productId);
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: r.id, ...OUT_WINDOW });
      expect((await getTarget(i).expect(200)).body).toEqual({ releaseChannel: 'stable', target: null });
    });

    it('a channel target applies to the product\'s stable installations and not to beta ones', async () => {
      const stable = await inst();
      const beta = await inst({ seed: stable.seed });
      await db.update(schema.installation).set({ releaseChannel: 'beta' }).where(eq(schema.installation.id, beta.installationId));
      const other = await inst(); // another product's stable installation
      const r = await addRelease(stable.seed.productId);
      await addTarget({ productId: stable.seed.productId, channel: 'stable', releaseId: r.id });
      expect((await getTarget(stable).expect(200)).body.target).toEqual(view('1.5.0'));
      expect((await getTarget(beta).expect(200)).body).toEqual({ releaseChannel: 'beta', target: null });
      expect((await getTarget(other).expect(200)).body.target).toBeNull();
    });

    it('an installation target beats the channel target', async () => {
      const i = await inst();
      const chan = await addRelease(i.seed.productId, { version: '1.6.0' });
      const own = await addRelease(i.seed.productId, { version: '1.5.0' });
      await addTarget({ productId: i.seed.productId, channel: 'stable', releaseId: chan.id });
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: own.id });
      expect((await getTarget(i).expect(200)).body.target).toEqual(view('1.5.0'));
    });

    it('a known protocol outside the release range at resolve time -> null; inside -> the view', async () => {
      const i = await inst();
      const r = await addRelease(i.seed.productId);
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: r.id });
      await db.update(schema.installation).set({ protocolVersion: 1 }).where(eq(schema.installation.id, i.installationId));
      expect((await getTarget(i).expect(200)).body.target).toBeNull();
      await db.update(schema.installation).set({ protocolVersion: 4 }).where(eq(schema.installation.id, i.installationId));
      expect((await getTarget(i).expect(200)).body.target).toBeNull();
      await db.update(schema.installation).set({ protocolVersion: 3 }).where(eq(schema.installation.id, i.installationId));
      expect((await getTarget(i).expect(200)).body.target).toEqual(view('1.5.0'));
    });

    it('the heartbeat response carries the same target', async () => {
      const i = await inst();
      const r = await addRelease(i.seed.productId);
      await addTarget({ productId: i.seed.productId, installationId: i.installationId, releaseId: r.id, ...IN_WINDOW });
      const hb = await signed(i, { method: 'POST', path: '/v1/heartbeat', body: '{"version":"1.4.2"}' }).expect(200);
      expect(hb.body).toMatchObject({ releaseChannel: 'stable', target: view('1.5.0') });
      expect(hb.body.target).toEqual((await getTarget(i).expect(200)).body.target);
    });

    describe('one installation cannot speak for another (Review Focus 4)', () => {
      // B has a target; every attack must leave without it.
      async function victim() {
        const a = await inst();
        const b = await inst();
        const r = await addRelease(b.seed.productId, { version: '7.7.7' });
        await addTarget({ productId: b.seed.productId, installationId: b.installationId, releaseId: r.id });
        expect((await getTarget(b).expect(200)).body.target.version).toBe('7.7.7'); // the target is really there
        return { a, b };
      }

      it('signed with A\'s key while claiming B\'s id -> 401 and nothing of B', async () => {
        const { a, b } = await victim();
        const res = await getTarget(a, { installationId: b.installationId });
        expect(res.status).toBe(401);
        expect(res.body.code).toBe('request_unauthenticated');
        expect(JSON.stringify(res.body)).not.toContain('7.7.7');
      });

      it('a revoked installation -> 403 installation_revoked without its target', async () => {
        const { b } = await victim();
        await db.update(schema.installation).set({ status: 'revoked' }).where(eq(schema.installation.id, b.installationId));
        const res = await getTarget(b);
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('installation_revoked');
        expect(JSON.stringify(res.body)).not.toContain('7.7.7');
      });

      it('a replayed nonce -> 401 the second time', async () => {
        const { b } = await victim();
        const nonce = newNonce();
        await getTarget(b, { nonce }).expect(200);
        const res = await getTarget(b, { nonce });
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).not.toContain('7.7.7');
      });

      it('a timestamp outside the allowed skew -> 401', async () => {
        const { b } = await victim();
        const res = await getTarget(b, { timestamp: new Date(Date.now() - 2 * 3_600_000).toISOString() });
        expect(res.status).toBe(401);
        expect(JSON.stringify(res.body)).not.toContain('7.7.7');
      });
    });
  });
});
