import { INestApplication } from '@nestjs/common';
import { eq, isNull } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { CODE_ALPHABET } from '../src/installations/activation-code';
import { hashServiceToken, newServiceToken, ServiceTokenRole } from '../src/service-tokens/service-token.guard';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb, testDatabaseUrl } from './db-harness';
import { seedSubscription, type Seed } from './license-fixtures';

const sha256hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// One-time invites for the owner of a child product's account: the operator
// issues (code shown once), the child reads the hash and claims.
describe('owner invites (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  let dir: string;
  const saved = { dir: process.env.SIGNING_KEYS_DIR, url: process.env.DATABASE_URL };
  const http = () => request(app.getHttpServer());
  const bearer = (t: string) => ({ Authorization: `Bearer ${t}` });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'owner-invite-keys-e2e-'));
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
  });

  async function operator(role: string) {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    return { op, token: await loginToken(app, op) };
  }
  // The TOTP is awaited before the request is built (one listener per app).
  async function issue(who: Awaited<ReturnType<typeof operator>>, subscriptionId: string, body: unknown = { email: 'vlasnik@example.com' }, totp = true) {
    const r = http().post(`/admin/v1/subscriptions/${subscriptionId}/owner-invite`).set('Authorization', `Bearer ${who.token}`);
    if (totp) r.set('X-TOTP', await totpFor(who.op.totpSecret));
    return r.send(body as object);
  }
  async function tokenFor(productId: string, role: ServiceTokenRole = 'hosted_service') {
    const token = newServiceToken();
    await db.insert(schema.serviceToken).values({ productId, role, name: 'pos-cloud-api', tokenHash: hashServiceToken(token) });
    return token;
  }
  const getInvite = (s: Seed, token?: string, subscriptionId = s.subscriptionId) =>
    http().get(`/v1/products/${s.productKey}/subscriptions/${subscriptionId}/owner-invite`).set(token ? bearer(token) : {});
  const claim = (s: Seed, token?: string, body: object = {}, subscriptionId = s.subscriptionId) =>
    http().post(`/v1/products/${s.productKey}/subscriptions/${subscriptionId}/owner-invite/claim`).set(token ? bearer(token) : {}).send(body);
  const audits = (action: string) => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, action));

  describe('POST /admin/v1/subscriptions/:id/owner-invite', () => {
    it('issues a 12-character code from the activation alphabet, valid 72 h, and stores only its hash', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const before = Date.now();
      const res = await issue(await operator('owner'), s.subscriptionId).then((r) => {
        expect(r.status).toBe(201);
        return r;
      });
      expect(Object.keys(res.body).sort()).toEqual(['code', 'expiresAt']);
      const code: string = res.body.code;
      expect(code).toHaveLength(12);
      expect([...code].every((c) => CODE_ALPHABET.includes(c))).toBe(true);
      const ttl = new Date(res.body.expiresAt).getTime() - before;
      expect(ttl).toBeGreaterThan(72 * 3_600_000 - 60_000);
      expect(ttl).toBeLessThan(72 * 3_600_000 + 60_000);

      const rows = await db.select().from(schema.ownerInvite);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ subscriptionId: s.subscriptionId, email: 'vlasnik@example.com', usedAt: null });
      expect(Buffer.from(rows[0].codeHash).toString('hex')).toBe(sha256hex(code));
      // The code is nowhere in clear: not in the invite row, not in the audit trail.
      expect(JSON.stringify(rows)).not.toContain(code);
      const trail = await audits('owner_invite.issue');
      expect(trail).toHaveLength(1);
      expect(trail[0].actorType).toBe('operator');
      expect(JSON.stringify(await db.select().from(schema.auditEvent))).not.toContain(code);
    });

    it('a new invite supersedes the old one: only the newest hash is readable and the old one cannot be claimed', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const first = (await issue(await operator('owner'), s.subscriptionId)).body;
      const second = (await issue(await operator('sales'), s.subscriptionId, { email: 'drugi@example.com' })).body;
      expect(second.code).not.toBe(first.code);

      const read = await getInvite(s, token).expect(200);
      expect(read.body.codeHash).toBe(sha256hex(second.code));
      expect(read.body.email).toBe('drugi@example.com');

      // A child that verified the OLD code and claims with its hash is refused.
      const stale = await claim(s, token, { codeHash: sha256hex(first.code) }).expect(409);
      expect(stale.body.code).toBe('invite_expired');
      await claim(s, token, { codeHash: sha256hex(second.code) }).expect(200);
    });

    it('without a fresh X-TOTP -> 401 totp_required and nothing is created', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const res = await issue(await operator('owner'), s.subscriptionId, { email: 'a@b.rs' }, false).then((r) => r);
      expect(res.status).toBe(401);
      expect(res.body.code).toBe('totp_required');
      expect(await db.select().from(schema.ownerInvite)).toHaveLength(0);
      expect(await audits('owner_invite.issue')).toHaveLength(0);
    });

    it.each(['readonly', 'finance', 'support'])('role %s lacks subscription.write -> 403 and nothing is created', async (role) => {
      const s = await seedSubscription(db, { now: new Date() });
      const res = await issue(await operator(role), s.subscriptionId);
      expect(res.status).toBe(403);
      expect(await db.select().from(schema.ownerInvite)).toHaveLength(0);
    });

    it('validates the body and the subscription', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const who = await operator('owner');
      for (const body of [{}, { email: '' }, { email: 'bez-etka' }, { email: 5 }, { email: `${'a'.repeat(250)}@b.rs` }]) {
        const r = await issue(who, s.subscriptionId, body);
        expect(r.status).toBe(422);
        expect(r.body.code).toBe('validation_error');
        // Fresh step for the next attempt: a rejected body still consumed the TOTP.
        await db.update(schema.operator).set({ totpLastStep: null }).where(eq(schema.operator.id, who.op.id));
      }
      const extra = await issue(who, s.subscriptionId, { email: 'a@b.rs', status: 'x' });
      expect(extra.status).toBe(422);
      expect(extra.body.code).toBe('unknown_field');
      await db.update(schema.operator).set({ totpLastStep: null }).where(eq(schema.operator.id, who.op.id));
      expect((await issue(who, 'nije-uuid')).status).toBe(404);
      await db.update(schema.operator).set({ totpLastStep: null }).where(eq(schema.operator.id, who.op.id));
      const unknown = await issue(who, '00000000-0000-4000-8000-0000000000aa');
      expect(unknown.status).toBe(404);
      expect(unknown.body.code).toBe('subscription_not_found');
      expect(await db.select().from(schema.ownerInvite)).toHaveLength(0);
    });

    it('a cancelled subscription gets no invite -> 409 subscription_not_live', async () => {
      const s = await seedSubscription(db, { now: new Date(), status: 'cancelled' });
      const r = await issue(await operator('owner'), s.subscriptionId);
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('subscription_not_live');
    });
  });

  describe('hosted: GET owner-invite', () => {
    it('returns { email, codeHash, expiresAt, usedAt } of the newest invite; 404 when there is none', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const none = await getInvite(s, token).expect(404);
      expect(none.body.code).toBe('invite_not_found');

      const issued = (await issue(await operator('owner'), s.subscriptionId)).body;
      const res = await getInvite(s, token).expect(200);
      expect(res.body).toEqual({
        email: 'vlasnik@example.com',
        codeHash: sha256hex(issued.code),
        expiresAt: issued.expiresAt,
        usedAt: null,
      });
    });

    it('only sees its own product: another product\'s token -> 403, a foreign subscription id under own key -> 404, no token -> 401', async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      await issue(await operator('owner'), b.subscriptionId);
      const ta = await tokenFor(a.productId);

      expect((await getInvite(b, ta).expect(403)).body.code).toBe('forbidden_product');
      const foreign = await getInvite(a, ta, b.subscriptionId).expect(404);
      expect(foreign.body.code).toBe('invite_not_found');
      expect(JSON.stringify(foreign.body)).not.toContain('vlasnik@example.com');
      await claim(a, ta, {}, b.subscriptionId).expect(404);
      expect(await db.select().from(schema.ownerInvite).where(isNull(schema.ownerInvite.usedAt))).toHaveLength(1);
      await getInvite(a).expect(401);
      const pub = await tokenFor(a.productId, 'product_publisher');
      expect((await getInvite(a, pub).expect(403)).body.code).toBe('forbidden_role');
    });
  });

  describe('hosted: POST owner-invite/claim', () => {
    it('claims once: 200 with usedAt, a service-actor audit row; the second claim -> 409 invite_used', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = (await issue(await operator('owner'), s.subscriptionId)).body;

      const ok = await claim(s, token, { codeHash: sha256hex(issued.code) }).expect(200);
      expect(typeof ok.body.usedAt).toBe('string');
      const [row] = await db.select().from(schema.ownerInvite);
      expect(row.usedAt).not.toBeNull();

      const trail = await audits('owner_invite.claim');
      expect(trail).toHaveLength(1);
      expect(trail[0].actorType).toBe('service');
      expect(JSON.stringify(await db.select().from(schema.auditEvent))).not.toContain(issued.code);

      const again = await claim(s, token).expect(409);
      expect(again.body.code).toBe('invite_used');
      expect(await audits('owner_invite.claim')).toHaveLength(1);
      expect((await getInvite(s, token).expect(200)).body.usedAt).toBe(ok.body.usedAt);
    });

    it('an expired invite -> 409 invite_expired and it is not marked used', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      await issue(await operator('owner'), s.subscriptionId);
      await db.update(schema.ownerInvite).set({ expiresAt: new Date(Date.now() - 1000) });

      const res = await claim(s, token).expect(409);
      expect(res.body.code).toBe('invite_expired');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await audits('owner_invite.claim')).toHaveLength(0);
    });

    it('no invite -> 404; malformed codeHash -> 422; unknown field -> 422', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      expect((await claim(s, token).expect(404)).body.code).toBe('invite_not_found');
      await issue(await operator('owner'), s.subscriptionId);
      expect((await claim(s, token, { codeHash: 'xyz' }).expect(422)).body.code).toBe('validation_error');
      expect((await claim(s, token, { other: 1 }).expect(422)).body.code).toBe('unknown_field');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
    });

    it('a codeHash that does not match the current invite is refused and burns nothing', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      await issue(await operator('owner'), s.subscriptionId);
      const res = await claim(s, token, { codeHash: sha256hex('NEPOZNAT') }).expect(409);
      expect(res.body.code).toBe('invite_mismatch');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
    });

    it('two parallel claims: exactly one 200, the other 409 invite_used, one audit row', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      await issue(await operator('owner'), s.subscriptionId);

      const results = await Promise.all([claim(s, token), claim(s, token)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe('invite_used');
      expect(await audits('owner_invite.claim')).toHaveLength(1);
    });
  });
});
