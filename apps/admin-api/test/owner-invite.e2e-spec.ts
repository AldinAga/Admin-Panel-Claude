import { INestApplication } from '@nestjs/common';
import { eq, isNull, sql } from 'drizzle-orm';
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

    it('a new invite supersedes the old one: the old code no longer claims, the new one does', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const first = (await issue(await operator('owner'), s.subscriptionId)).body;
      const second = (await issue(await operator('sales'), s.subscriptionId, { email: 'drugi@example.com' })).body;
      expect(second.code).not.toBe(first.code);

      expect((await getInvite(s, token).expect(200)).body.email).toBe('drugi@example.com');
      const stale = await claim(s, token, { code: first.code, email: 'drugi@example.com' }).expect(409);
      expect(stale.body.code).toBe('invite_invalid');
      await claim(s, token, { code: second.code, email: 'drugi@example.com' }).expect(200);
    });

    it('two parallel issues leave exactly one live invite and only its code claims', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const [a, b] = [await operator('owner'), await operator('sales')];
      // TOTPs first, both requests built in the same tick (one listener per app).
      const codes = [await totpFor(a.op.totpSecret), await totpFor(b.op.totpSecret)];
      const post = (who: typeof a, totp: string, email: string) =>
        http().post(`/admin/v1/subscriptions/${s.subscriptionId}/owner-invite`).set('Authorization', `Bearer ${who.token}`).set('X-TOTP', totp).send({ email });
      const results = await Promise.all([post(a, codes[0], 'a@example.com'), post(b, codes[1], 'b@example.com')]);
      expect(results.map((r) => r.status)).toEqual([201, 201]);

      const rows = await db.select().from(schema.ownerInvite);
      expect(rows).toHaveLength(2);
      const live = rows.filter((r) => r.usedAt === null && r.voidedAt === null);
      expect(live).toHaveLength(1);
      const liveIdx = results.findIndex((r) => Buffer.from(live[0].codeHash).toString('hex') === sha256hex(r.body.code));
      expect(liveIdx).toBeGreaterThanOrEqual(0);
      const emails = ['a@example.com', 'b@example.com'];
      const voidedIdx = 1 - liveIdx;

      expect((await getInvite(s, token).expect(200)).body.email).toBe(emails[liveIdx]);
      const wrong = await claim(s, token, { code: results[voidedIdx].body.code, email: emails[voidedIdx] }).expect(409);
      expect(wrong.body.code).toBe('invite_invalid');
      await claim(s, token, { code: results[liveIdx].body.code, email: emails[liveIdx] }).expect(200);
    });

    it("the expiry is computed by the database: exactly 72 h after the row's own database timestamp", async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const res = await issue(await operator('owner'), s.subscriptionId);
      expect(res.status).toBe(201);
      const { rows } = await db.execute<{ ok: boolean }>(
        sql`SELECT (expires_at - created_at) = interval '72 hours' AS ok FROM owner_invite`,
      );
      expect(rows[0].ok).toBe(true);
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

    it('a trial whose period has ended, or an active one whose cancel_at has arrived, gets no invite -> 409 subscription_not_live', async () => {
      const who = await operator('owner');
      const trial = await seedSubscription(db, { now: new Date(), status: 'trial', periodEndInDays: -3 });
      const r1 = await issue(who, trial.subscriptionId);
      expect([r1.status, r1.body.code]).toEqual([409, 'subscription_not_live']);

      const cancelled = await seedSubscription(db, { now: new Date() });
      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() - 3_600_000) }).where(eq(schema.subscription.id, cancelled.subscriptionId));
      const r2 = await issue(who, cancelled.subscriptionId);
      expect([r2.status, r2.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await db.select().from(schema.ownerInvite)).toHaveLength(0);

      await db.update(schema.subscription).set({ cancelAt: new Date(Date.now() + 3_600_000) }).where(eq(schema.subscription.id, cancelled.subscriptionId));
      expect((await issue(who, cancelled.subscriptionId)).status).toBe(201);
    });

    it('an active subscription whose period has ended gets no invite -> 409 subscription_not_live; a running period does', async () => {
      const s = await seedSubscription(db, { now: new Date(), status: 'active', periodEndInDays: -3 });
      const who = await operator('owner');
      const r = await issue(who, s.subscriptionId);
      expect([r.status, r.body.code]).toEqual([409, 'subscription_not_live']);
      expect(await db.select().from(schema.ownerInvite)).toHaveLength(0);

      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() + 3_600_000) }).where(eq(schema.subscription.id, s.subscriptionId));
      expect((await issue(who, s.subscriptionId)).status).toBe(201);
    });
  });

  describe('hosted: GET owner-invite', () => {
    it('returns { email, expiresAt, usedAt } and NO hash of the code; 404 when there is none', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const none = await getInvite(s, token).expect(404);
      expect(none.body.code).toBe('invite_not_found');

      const issued = (await issue(await operator('owner'), s.subscriptionId)).body;
      const res = await getInvite(s, token).expect(200);
      expect(res.body).toEqual({ email: 'vlasnik@example.com', expiresAt: issued.expiresAt, usedAt: null });
      expect(JSON.stringify(res.body)).not.toContain(sha256hex(issued.code));
      expect(JSON.stringify(res.body)).not.toContain(issued.code);
    });

    it("only sees its own product: another product's token -> 403, a foreign subscription id under own key -> 404, no token -> 401", async () => {
      const a = await seedSubscription(db, { now: new Date() });
      const b = await seedSubscription(db, { now: new Date() });
      const issuedB = (await issue(await operator('owner'), b.subscriptionId)).body;
      const ta = await tokenFor(a.productId);

      expect((await getInvite(b, ta).expect(403)).body.code).toBe('forbidden_product');
      const foreign = await getInvite(a, ta, b.subscriptionId).expect(404);
      expect(foreign.body.code).toBe('invite_not_found');
      expect(JSON.stringify(foreign.body)).not.toContain('vlasnik@example.com');
      await claim(a, ta, { code: issuedB.code, email: 'vlasnik@example.com' }, b.subscriptionId).expect(404);
      expect(await db.select().from(schema.ownerInvite).where(isNull(schema.ownerInvite.usedAt))).toHaveLength(1);
      await getInvite(a).expect(401);
      const pub = await tokenFor(a.productId, 'product_publisher');
      expect((await getInvite(a, pub).expect(403)).body.code).toBe('forbidden_role');
    });
  });

  describe('hosted: POST owner-invite/claim', () => {
    const EMAIL = 'vlasnik@example.com';
    const invite = async (s: Seed) => (await issue(await operator('owner'), s.subscriptionId)).body as { code: string; expiresAt: string };
    const attempts = async () => (await db.select().from(schema.ownerInvite))[0].failedAttempts;

    it('right code + email: 200 with usedAt, used_at set, a service-actor audit row without the code or its hash', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);

      // Code typed as on paper (lower case, dashes) and an e-mail in other case still match.
      const typed = `${issued.code.slice(0, 4)}-${issued.code.slice(4, 8)}-${issued.code.slice(8)}`.toLowerCase();
      const ok = await claim(s, token, { code: typed, email: ' Vlasnik@Example.COM ' }).expect(200);
      expect(typeof ok.body.usedAt).toBe('string');
      expect(Object.keys(ok.body)).toEqual(['usedAt']);
      const [row] = await db.select().from(schema.ownerInvite);
      expect(row.usedAt).not.toBeNull();

      const trail = await audits('owner_invite.claim');
      expect(trail).toHaveLength(1);
      expect(trail[0].actorType).toBe('service');
      const everything = JSON.stringify(await db.select().from(schema.auditEvent));
      expect(everything).not.toContain(issued.code);
      expect(everything).not.toContain(sha256hex(issued.code));
      expect(JSON.stringify(ok.body)).not.toContain(issued.code);

      const again = await claim(s, token, { code: issued.code, email: EMAIL }).expect(409);
      expect(again.body.code).toBe('invite_used');
      expect(await audits('owner_invite.claim')).toHaveLength(1);
      expect((await getInvite(s, token).expect(200)).body.usedAt).toBe(ok.body.usedAt);
    });

    it('wrong code -> 409 invite_invalid, failed_attempts + 1, nothing leaks, invite stays usable', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      const res = await claim(s, token, { code: 'AAAAAAAAAAAA', email: EMAIL }).expect(409);
      expect(res.body.code).toBe('invite_invalid');
      expect(JSON.stringify(res.body)).not.toContain(issued.code);
      expect(await attempts()).toBe(1);
      const trail = await audits('owner_invite.claim_failed');
      expect(trail).toHaveLength(1);
      expect(JSON.stringify(trail)).not.toContain(issued.code);
      expect(JSON.stringify(trail)).not.toContain('AAAAAAAAAAAA');
      await claim(s, token, { code: issued.code, email: EMAIL }).expect(200);
    });

    it('right code, wrong email -> the same 409 invite_invalid (no hint which half was wrong) and the attempt counts', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      const wrongCode = await claim(s, token, { code: 'AAAAAAAAAAAA', email: EMAIL }).expect(409);
      const wrongEmail = await claim(s, token, { code: issued.code, email: 'neko@drugi.rs' }).expect(409);
      expect(wrongEmail.body).toEqual(wrongCode.body);
      expect(await attempts()).toBe(2);
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
    });

    it('the 5th failure voids the invite; afterwards even the right code -> 409 invite_locked', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      for (let i = 1; i <= 5; i++) {
        const r = await claim(s, token, { code: 'AAAAAAAAAAAA', email: EMAIL }).expect(409);
        expect(r.body.code).toBe('invite_invalid');
        expect(await attempts()).toBe(i);
      }
      expect((await db.select().from(schema.ownerInvite))[0].voidedAt).not.toBeNull();
      const right = await claim(s, token, { code: issued.code, email: EMAIL }).expect(409);
      expect(right.body.code).toBe('invite_locked');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await attempts()).toBe(5);
      // The operator recovers by issuing a new invite (another operator: a TOTP step is single-use).
      const fresh = (await issue(await operator('sales'), s.subscriptionId)).body;
      await claim(s, token, { code: fresh.code, email: EMAIL }).expect(200);
    });

    it('an expired invite -> 409 invite_expired, not marked used, the wrong-guess counter untouched', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      await db.update(schema.ownerInvite).set({ expiresAt: new Date(Date.now() - 1000) });

      const res = await claim(s, token, { code: issued.code, email: EMAIL }).expect(409);
      expect(res.body.code).toBe('invite_expired');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await attempts()).toBe(0);
      expect(await audits('owner_invite.claim')).toHaveLength(0);
    });

    it('a subscription that is no longer trial/active -> 409 subscription_not_live and the invite is not used', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      await db.update(schema.subscription).set({ status: 'suspended' }).where(eq(schema.subscription.id, s.subscriptionId));
      const res = await claim(s, token, { code: issued.code, email: EMAIL }).expect(409);
      expect(res.body.code).toBe('subscription_not_live');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await audits('owner_invite.claim')).toHaveLength(0);
    });

    it('an active subscription whose period has ended -> 409 subscription_not_live, invite unused, no attempt counted; the same code claims once the period is extended', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);
      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() - 3_600_000) }).where(eq(schema.subscription.id, s.subscriptionId));
      const res = await claim(s, token, { code: issued.code, email: EMAIL }).expect(409);
      expect(res.body.code).toBe('subscription_not_live');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await attempts()).toBe(0);
      expect(await audits('owner_invite.claim')).toHaveLength(0);

      await db.update(schema.subscription).set({ currentPeriodEnd: new Date(Date.now() + 3_600_000) }).where(eq(schema.subscription.id, s.subscriptionId));
      await claim(s, token, { code: issued.code, email: EMAIL }).expect(200);
    });

    it('a WRONG code on a lapsed period is subscription_not_live and does not count an attempt (period is judged before the code); trial and cancel_at lapse the same way', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      await invite(s);
      const set = (v: Partial<typeof schema.subscription.$inferInsert>) => db.update(schema.subscription).set(v).where(eq(schema.subscription.id, s.subscriptionId));

      for (const lapse of [{ currentPeriodEnd: new Date(Date.now() - 3_600_000) }, { status: 'trial', currentPeriodEnd: new Date(Date.now() - 3_600_000) }, { cancelAt: new Date(Date.now() - 3_600_000) }]) {
        await set({ status: 'active', currentPeriodEnd: new Date(Date.now() + 3_600_000), cancelAt: null });
        await set(lapse);
        const res = await claim(s, token, { code: 'AAAAAAAAAAAA', email: EMAIL }).expect(409);
        expect(res.body.code).toBe('subscription_not_live');
        expect(await attempts()).toBe(0);
      }

      // Control: once live again the same wrong code IS counted, so the zero above is the guard's doing.
      await set({ status: 'active', currentPeriodEnd: new Date(Date.now() + 3_600_000), cancelAt: null });
      expect((await claim(s, token, { code: 'AAAAAAAAAAAA', email: EMAIL }).expect(409)).body.code).toBe('invite_invalid');
      expect(await attempts()).toBe(1);
    });

    it('no invite -> 404; missing/ill-typed fields, unknown fields and the removed codeHash -> 422', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      expect((await claim(s, token, { code: 'ABC', email: EMAIL }).expect(404)).body.code).toBe('invite_not_found');
      const issued = await invite(s);
      for (const body of [{}, { code: issued.code }, { email: EMAIL }, { code: 5, email: EMAIL }, { code: issued.code, email: 5 }, { code: '', email: EMAIL }]) {
        expect((await claim(s, token, body).expect(422)).body.code).toBe('validation_error');
      }
      expect((await claim(s, token, { code: issued.code, email: EMAIL, codeHash: sha256hex(issued.code) }).expect(422)).body.code).toBe('unknown_field');
      expect((await db.select().from(schema.ownerInvite))[0].usedAt).toBeNull();
      expect(await attempts()).toBe(0);
    });

    it('two parallel correct claims: exactly one 200, the other 409 invite_used, one audit row', async () => {
      const s = await seedSubscription(db, { now: new Date() });
      const token = await tokenFor(s.productId);
      const issued = await invite(s);

      const results = await Promise.all([
        claim(s, token, { code: issued.code, email: EMAIL }),
        claim(s, token, { code: issued.code, email: EMAIL }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe('invite_used');
      expect(await audits('owner_invite.claim')).toHaveLength(1);
      expect(await attempts()).toBe(0);
    });
  });
});
