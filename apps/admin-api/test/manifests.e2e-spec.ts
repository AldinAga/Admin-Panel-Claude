import { INestApplication } from '@nestjs/common';
import { GUARDS_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ModulesContainer } from '@nestjs/core';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { routeHandlers } from '../src/operators/permissions';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

const mod = (key: string, extra: Record<string, unknown> = {}) => ({
  key,
  name: `Modul ${key}`,
  depends_on: [],
  core: false,
  remote_toggle: false,
  required_by_profile: [],
  ...extra,
});
const manifest = (version: string, over: Record<string, unknown> = {}) => ({
  version,
  modules: [mod('hotel.core', { core: true }), mod('hotel.website', { depends_on: ['hotel.core'] })],
  limit_types: [{ key: 'rooms', name: 'Sobe', unit: 'rooms' }],
  metric_types: [],
  expiry_modes: ['hard_lock', 'safe_mode'],
  ...over,
});

describe('service tokens and manifests (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
    ownerCtx = undefined;
  });

  // One owner per test; seeded on first use (the email is unique).
  let ownerCtx: { op: Awaited<ReturnType<typeof seedOperator>>; token: string } | undefined;
  async function owner() {
    if (!ownerCtx) {
      const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
      ownerCtx = { op, token: await loginToken(app, op) };
    }
    return ownerCtx;
  }
  async function newProduct(key: string) {
    const [p] = await db.insert(schema.product).values({ key, name: key }).returning();
    return p;
  }
  // Mints a token through the real endpoint, as an operator would.
  async function mint(productId: string, role: 'product_publisher' | 'hosted_service' = 'product_publisher') {
    const { op, token } = await owner();
    const res = await http()
      .post(`/admin/v1/products/${productId}/service-tokens`)
      .set(bearer(token))
      .set('X-TOTP', await totpFor(op.totpSecret))
      .send({ role, name: 'ci' })
      .expect(201);
    return res.body as { id: string; token: string };
  }
  const publish = (productKey: string, token: string, body: unknown) =>
    http().post(`/v1/products/${productKey}/manifests`).set(bearer(token)).send(body as object);
  const audits = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);

  describe('creating and revoking tokens', () => {
    it('returns pk_ + 43 base64url chars once and stores only the SHA-256, audited without the secret', async () => {
      const p = await newProduct('hotel');
      const t = await mint(p.id);
      expect(t.token).toMatch(/^pk_[A-Za-z0-9_-]{43}$/);
      expect(t.token).toHaveLength(46);
      const [row] = await db.select().from(schema.serviceToken);
      expect(row.tokenHash.equals(createHash('sha256').update(t.token).digest())).toBe(true);
      expect(row.tokenHash.toString('utf8')).not.toContain(t.token);
      const [ev] = await audits();
      expect(ev.action).toBe('service_token.create');
      expect(ev.entityId).toBe(t.id);
      expect(JSON.stringify(ev)).not.toContain(t.token);
    });

    it('requires a fresh TOTP: without it 401 totp_required and no token is written', async () => {
      const p = await newProduct('hotel');
      const { token } = await owner();
      const res = await http()
        .post(`/admin/v1/products/${p.id}/service-tokens`)
        .set(bearer(token))
        .send({ role: 'product_publisher', name: 'ci' })
        .expect(401);
      expect(res.body.code).toBe('totp_required');
      expect(await db.select().from(schema.serviceToken)).toHaveLength(0);
      expect(await audits()).toHaveLength(0);
    });

    it('rejects a bad role, unknown fields and an unknown product', async () => {
      const p = await newProduct('hotel');
      const { op, token } = await owner();
      const post = async (id: string, body: object) =>
        http()
          .post(`/admin/v1/products/${id}/service-tokens`)
          .set(bearer(token))
          .set('X-TOTP', await totpFor(op.totpSecret))
          .send(body);
      expect((await post(p.id, { role: 'god', name: 'x' })).status).toBe(422);
      expect((await post(p.id, { role: 'hosted_service', name: 'x', tokenHash: 'a' })).body.code).toBe('unknown_field');
      expect((await post('00000000-0000-4000-8000-000000000000', { role: 'hosted_service', name: 'x' })).body.code).toBe(
        'product_not_found',
      );
      expect(await db.select().from(schema.serviceToken)).toHaveLength(0);
    });

    it('revokes a token: revoked_at set, audited, the token stops working; a second revoke is 409', async () => {
      const p = await newProduct('hotel');
      const t = await mint(p.id);
      await publish('hotel', t.token, manifest('1.0.0')).expect(201);
      const { op, token: login } = await owner();
      const revoke = async (status: number) => http().delete(`/admin/v1/products/${p.id}/service-tokens/${t.id}`).set(bearer(login)).set('X-TOTP', await totpFor(op.totpSecret)).expect(status);
      await revoke(200);
      const [row] = await db.select().from(schema.serviceToken);
      expect(row.revokedAt).not.toBeNull();
      expect((await audits()).map((a) => a.action)).toContain('service_token.revoke');
      const res = await publish('hotel', t.token, manifest('1.0.1')).expect(401);
      expect(res.body.code).toBe('token_invalid');
      const again = await revoke(409);
      expect(again.body.code).toBe('token_already_revoked');
    });

    it('revoking needs a fresh TOTP like minting does: without X-TOTP -> 401 totp_required and the token stays active', async () => {
      const p = await newProduct('hotel');
      const t = await mint(p.id);
      const { op, token: login } = await owner();
      const url = `/admin/v1/products/${p.id}/service-tokens/${t.id}`;
      const none = await http().delete(url).set(bearer(login)).expect(401);
      expect(none.body.code).toBe('totp_required');
      await http().delete(url).set(bearer(login)).set('X-TOTP', '000000').expect(401);
      expect((await db.select().from(schema.serviceToken))[0].revokedAt).toBeNull();
      expect((await audits()).map((a) => a.action)).not.toContain('service_token.revoke');
      await http().delete(url).set(bearer(login)).set('X-TOTP', await totpFor(op.totpSecret)).expect(200);
    });

    it('cannot revoke a token through another product\'s path (404, token stays active)', async () => {
      const a = await newProduct('hotel');
      const b = await newProduct('pos');
      const t = await mint(a.id);
      const { op, token: login } = await owner();
      await http().delete(`/admin/v1/products/${b.id}/service-tokens/${t.id}`).set(bearer(login)).set('X-TOTP', await totpFor(op.totpSecret)).expect(404);
      const [row] = await db.select().from(schema.serviceToken);
      expect(row.revokedAt).toBeNull();
    });
  });

  describe('ServiceTokenGuard on POST /v1/products/:productKey/manifests', () => {
    it('no header, malformed, unknown -> 401 token_invalid', async () => {
      await newProduct('hotel');
      for (const h of [undefined, 'Bearer nope', 'Bearer pk_' + 'A'.repeat(43), 'Basic abc']) {
        const r = http().post('/v1/products/hotel/manifests');
        if (h) r.set('Authorization', h);
        const res = await r.send(manifest('1.0.0')).expect(401);
        expect(res.body.code).toBe('token_invalid');
      }
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
    });

    it('a token of another product -> 403 forbidden_product and nothing is written', async () => {
      const hotel = await newProduct('hotel');
      await newProduct('pos');
      const t = await mint(hotel.id);
      const res = await publish('pos', t.token, manifest('1.0.0')).expect(403);
      expect(res.body.code).toBe('forbidden_product');
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
      expect(await db.select().from(schema.productModule)).toHaveLength(0);
    });

    it('a hosted_service token cannot publish -> 403 forbidden_role', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id, 'hosted_service');
      const res = await publish('hotel', t.token, manifest('1.0.0')).expect(403);
      expect(res.body.code).toBe('forbidden_role');
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
    });

    it('an unknown product key in the URL -> 403 forbidden_product (existence is not revealed)', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const res = await publish('nonexistent', t.token, manifest('1.0.0')).expect(403);
      expect(res.body.code).toBe('forbidden_product');
    });

    it('every route under /v1/products/:productKey/manifests is guarded by a ServiceTokenGuard', () => {
      const unguarded: string[] = [];
      let routes = 0;
      for (const m of app.get(ModulesContainer).values()) {
        for (const w of m.controllers.values()) {
          const ctor = w.metatype as Function | null;
          if (!ctor) continue;
          const path = String(Reflect.getMetadata(PATH_METADATA, ctor) ?? '');
          if (!path.startsWith('v1/products/:productKey/manifests')) continue;
          const onClass: unknown[] = Reflect.getMetadata(GUARDS_METADATA, ctor) ?? [];
          for (const [name, fn] of routeHandlers(ctor)) {
            routes++;
            const guards = [...onClass, ...((Reflect.getMetadata(GUARDS_METADATA, fn) as unknown[]) ?? [])];
            const ok = guards.some((g) => (g as { serviceTokenRole?: string }).serviceTokenRole === 'product_publisher');
            if (!ok) unguarded.push(`${ctor.name}.${name}`);
          }
        }
      }
      expect(routes).toBeGreaterThan(0);
      expect(unguarded).toEqual([]);
    });
  });

  describe('publishing', () => {
    it('v1 creates modules and limit types; v2 without hotel.website deprecates it (never deletes); audit says service', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const r1 = await publish('hotel', t.token, manifest('1.0.0')).expect(201);
      expect(r1.body).toMatchObject({ version: '1.0.0', moduleCount: 2, limitTypeCount: 1 });
      let mods = await db.select().from(schema.productModule).orderBy(schema.productModule.key);
      expect(mods.map((m) => [m.key, m.deprecated])).toEqual([['hotel.core', false], ['hotel.website', false]]);
      expect(mods[1].dependsOn).toEqual(['hotel.core']);
      expect(mods[0].core).toBe(true);

      await publish('hotel', t.token, manifest('2.0.0', { modules: [mod('hotel.core', { core: true, name: 'Preimenovano' })], limit_types: [] })).expect(201);
      mods = await db.select().from(schema.productModule).orderBy(schema.productModule.key);
      expect(mods.map((m) => [m.key, m.deprecated])).toEqual([['hotel.core', false], ['hotel.website', true]]);
      expect(mods[0].name).toBe('Preimenovano');
      const limits = await db.select().from(schema.productLimitType);
      expect(limits.map((l) => [l.key, l.deprecated])).toEqual([['rooms', true]]);

      const events = (await audits()).filter((a) => a.action === 'product_manifest.publish');
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({ actorType: 'service', actorId: t.id });
      expect(events[1].after).toEqual({ version: '2.0.0', moduleCount: 1, limitTypeCount: 0 });
    });

    it('a module deprecated by v2 and present again in v3 is un-deprecated', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      await publish('hotel', t.token, manifest('1.0.0')).expect(201);
      await publish('hotel', t.token, manifest('2.0.0', { modules: [mod('hotel.core', { core: true })] })).expect(201);
      expect((await db.select().from(schema.productModule).where(eq(schema.productModule.key, 'hotel.website')))[0].deprecated).toBe(true);
      await publish('hotel', t.token, manifest('3.0.0')).expect(201);
      expect((await db.select().from(schema.productModule).where(eq(schema.productModule.key, 'hotel.website')))[0].deprecated).toBe(false);
    });

    it('a module not mentioned is only deprecated for the publishing product', async () => {
      const hotel = await newProduct('hotel');
      const pos = await newProduct('pos');
      await db.insert(schema.productModule).values({ productId: pos.id, key: 'pos.core', name: 'POS' });
      const t = await mint(hotel.id);
      await publish('hotel', t.token, manifest('1.0.0')).expect(201);
      const [row] = await db.select().from(schema.productModule).where(and(eq(schema.productModule.productId, pos.id)));
      expect(row.deprecated).toBe(false);
    });

    it('the same version again -> 409 manifest_version_exists, nothing changes, no second audit', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      await publish('hotel', t.token, manifest('1.0.0')).expect(201);
      const res = await publish('hotel', t.token, manifest('1.0.0', { modules: [mod('hotel.core', { core: true })] })).expect(409);
      expect(res.body.code).toBe('manifest_version_exists');
      expect(await db.select().from(schema.productModule)).toHaveLength(2);
      expect((await audits()).filter((a) => a.action === 'product_manifest.publish')).toHaveLength(1);
    });

    // Ruling R19: an old CI job re-run must not deprecate modules that a newer
    // manifest introduced.
    describe('version ordering', () => {
      const published = async () => (await db.select().from(schema.productManifest)).map((m) => m.version).sort();

      it('an older version after a newer one -> 409 manifest_version_not_newer and the catalogue is untouched', async () => {
        const hotel = await newProduct('hotel');
        const t = await mint(hotel.id);
        await publish('hotel', t.token, manifest('1.2.0')).expect(201);
        const before = await db.select().from(schema.productModule).orderBy(schema.productModule.key);
        const auditsBefore = (await audits()).length;

        // 1.1.9 drops hotel.website, which would deprecate it if it were applied.
        const res = await publish('hotel', t.token, manifest('1.1.9', { modules: [mod('hotel.core', { core: true })] })).expect(409);
        expect(res.body.code).toBe('manifest_version_not_newer');
        expect(res.body.message).toContain('1.2.0');

        expect(await published()).toEqual(['1.2.0']);
        expect(await db.select().from(schema.productModule).orderBy(schema.productModule.key)).toEqual(before);
        expect((await audits()).length).toBe(auditsBefore);
      });

      it('compares numerically: 1.10.0 follows 1.9.0, and 1.9.1 does not follow 1.10.0', async () => {
        const hotel = await newProduct('hotel');
        const t = await mint(hotel.id);
        await publish('hotel', t.token, manifest('1.9.0')).expect(201);
        await publish('hotel', t.token, manifest('1.10.0')).expect(201);
        const res = await publish('hotel', t.token, manifest('1.9.1')).expect(409);
        expect(res.body.code).toBe('manifest_version_not_newer');
        expect(await published()).toEqual(['1.10.0', '1.9.0']);
      });

      it('is measured against the HIGHEST published version, not the most recent one', async () => {
        const hotel = await newProduct('hotel');
        const t = await mint(hotel.id);
        await publish('hotel', t.token, manifest('3.0.0')).expect(201);
        // A row inserted out of order (older than 3.0.0 but published later).
        await db.insert(schema.productManifest).values({ productId: hotel.id, version: '2.0.0', content: manifest('2.0.0') });
        expect((await publish('hotel', t.token, manifest('2.5.0')).expect(409)).body.code).toBe('manifest_version_not_newer');
        await publish('hotel', t.token, manifest('3.0.1')).expect(201);
      });

      it("only the product's own versions count", async () => {
        const hotel = await newProduct('hotel');
        const pos = await newProduct('pos');
        const th = await mint(hotel.id);
        const tp = await mint(pos.id);
        await publish('hotel', th.token, manifest('5.0.0')).expect(201);
        await publish('pos', tp.token, manifest('1.0.0', { modules: [mod('pos.core', { core: true })], limit_types: [] })).expect(201);
      });

      it.each(['1', '1.0', '1.0.0-rc1', 'v1.0.0', '01.0.0'])('a non-semver version %p -> 422 manifest_invalid, nothing written', async (version) => {
        const hotel = await newProduct('hotel');
        const t = await mint(hotel.id);
        const res = await publish('hotel', t.token, manifest(version)).expect(422);
        expect(res.body.code).toBe('manifest_invalid');
        expect(res.body.message).toContain('version');
        expect(await published()).toEqual([]);
      });
    });

    it('two simultaneous publishes of the same version: exactly one wins', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const rs = await Promise.all([publish('hotel', t.token, manifest('9.0.0')), publish('hotel', t.token, manifest('9.0.0'))]);
      expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await db.select().from(schema.productManifest)).toHaveLength(1);
    });

    it('an invalid manifest -> 422 listing every problem; nothing written, no audit', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const res = await publish('hotel', t.token, {
        version: '1.0.0',
        modules: [mod('mod.a', { depends_on: ['mod.b'] }), mod('mod.b', { depends_on: ['mod.a'] }), mod('mod.c', { depends_on: ['mod.zzz'] })],
        expiry_modes: ['safe_mode'],
      }).expect(422);
      expect(res.body.code).toBe('manifest_invalid');
      for (const part of ['mod.a', 'mod.b', 'mod.zzz', 'hard_lock']) expect(res.body.message).toContain(part);
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
      expect(await db.select().from(schema.productModule)).toHaveLength(0);
      expect((await audits()).filter((a) => a.action === 'product_manifest.publish')).toHaveLength(0);
    });

    it('more than 500 modules or 200 limit types -> 422 manifest_too_large, nothing written', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const modules = Array.from({ length: 501 }, (_, i) => mod(`m.${i}`));
      expect((await publish('hotel', t.token, manifest('1.0.0', { modules })).expect(422)).body.code).toBe('manifest_too_large');
      const limit_types = Array.from({ length: 201 }, (_, i) => ({ key: `l.${i}`, name: 'L', unit: 'u' }));
      expect((await publish('hotel', t.token, manifest('1.0.0', { limit_types })).expect(422)).body.code).toBe('manifest_too_large');
      expect(await db.select().from(schema.productManifest)).toHaveLength(0);
    });

    it('exactly 500 modules and 200 limit types are accepted', async () => {
      const hotel = await newProduct('hotel');
      const t = await mint(hotel.id);
      const modules = Array.from({ length: 500 }, (_, i) => mod(`m.${i}`));
      const limit_types = Array.from({ length: 200 }, (_, i) => ({ key: `l.${i}`, name: 'L', unit: 'u' }));
      await publish('hotel', t.token, manifest('1.0.0', { modules, limit_types })).expect(201);
      expect(await db.select().from(schema.productModule)).toHaveLength(500);
    });
  });
});
