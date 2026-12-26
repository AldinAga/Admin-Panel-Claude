import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { ROUTE_SCOPES } from '../src/operators/api-key-scopes';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

type Op = Awaited<ReturnType<typeof seedOperator>>;
const DAY = 24 * 60 * 60 * 1000;

describe('automation keys (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  async function operator(role: string, email = `${role}@example.com`) {
    const op = await seedOperator(db, { email, roles: [role] });
    return { op, session: await loginToken(app, op) };
  }
  // Resolves to the response; .expect(status) asserts the status and resolves to the same response.
  function makeKey(who: { op: Op; session: string }, body: Record<string, unknown> = {}) {
    const pending = (async () =>
      http()
        .post('/admin/v1/api-keys')
        .set(bearer(who.session))
        .set('X-TOTP', await totpFor(who.op.totpSecret))
        .send({ name: 'mcp', scope: ['read', 'write', 'sensitive'], ...body }))();
    return Object.assign(pending, {
      expect: async (status: number) => {
        const res = await pending;
        expect({ status: res.status, body: res.body }).toMatchObject({ status });
        return res;
      },
    });
  }
  async function keyOf(who: { op: Op; session: string }, scope: string[]): Promise<string> {
    const res = await makeKey(who, { scope }).expect(201);
    return res.body.key as string;
  }
  const audits = () => db.select().from(schema.auditEvent).orderBy(schema.auditEvent.seq);

  describe('making, listing and revoking (session + X-TOTP only)', () => {
    it('returns the key once, stores only its SHA-256, and keeps it out of every table and the audit trail', async () => {
      const who = await operator('owner');
      const res = await makeKey(who, { name: 'Claude', scope: ['read', 'write'] }).expect(201);
      expect(res.headers['cache-control']).toBe('no-store');
      const key: string = res.body.key;
      expect(key).toMatch(/^mk_[A-Za-z0-9_-]{43}$/);
      expect(res.body).toMatchObject({ name: 'Claude', scope: ['read', 'write'], status: 'active', revokedAt: null, lastUsedAt: null });
      expect(res.body.keyPrefix).toBe(key.slice(0, 11));

      const [row] = await db.select().from(schema.apiKey);
      expect(row.keyHash.equals(createHash('sha256').update(key).digest())).toBe(true);
      // The key text is nowhere: not in the row, not in an audit row, not in a later listing.
      expect(JSON.stringify(row)).not.toContain(key);
      const trail = JSON.stringify(await audits());
      expect(trail).not.toContain(key);
      expect(trail).not.toContain(row.keyHash.toString('hex'));
      expect(trail).not.toContain(row.keyHash.toString('base64'));
      const created = (await audits()).find((a) => a.action === 'api_key.create')!;
      expect(created).toMatchObject({ actorType: 'operator', actorId: who.op.id, entityType: 'api_key', entityId: row.id });
      const list = await http().get('/admin/v1/api-keys').set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).expect(200);
      expect(JSON.stringify(list.body)).not.toContain(key);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).not.toHaveProperty('key');
      expect(list.body.items[0]).not.toHaveProperty('keyHash');
    });

    it('expires in 90 days by default and takes 1 to 365', async () => {
      const who = await operator('owner');
      const def = (await makeKey(who).expect(201)).body;
      expect(Date.parse(def.expiresAt) - Date.now()).toBeGreaterThan(89.9 * DAY);
      expect(Date.parse(def.expiresAt) - Date.now()).toBeLessThan(90.1 * DAY);
      const max = (await makeKey(who, { expiresInDays: 365 }).expect(201)).body;
      expect(Date.parse(max.expiresAt) - Date.now()).toBeGreaterThan(364.9 * DAY);
      for (const bad of [0, 366, 1.5, '30', null, -1]) {
        expect((await makeKey(who, { expiresInDays: bad }).expect(422)).body.code).toBe('invalid_expiry');
      }
    });

    it.each([
      ['no scope', { scope: undefined }],
      ['an empty scope', { scope: [] }],
      ['an unknown scope', { scope: ['read', 'admin'] }],
      ['a scope that is not a list', { scope: 'read' }],
    ])('%s -> 422 invalid_scope and no key', async (_n, body) => {
      const who = await operator('owner');
      expect((await makeKey(who, body).expect(422)).body.code).toBe('invalid_scope');
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('refuses a missing name and an unknown field', async () => {
      const who = await operator('owner');
      await makeKey(who, { name: '' }).expect(422);
      expect((await makeKey(who, { operatorId: who.op.id }).expect(422)).body.code).toBe('unknown_field');
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('create, list and revoke each need a fresh X-TOTP, and a key made without one does not exist', async () => {
      const who = await operator('owner');
      const body = { name: 'x', scope: ['read'] };
      expect((await http().post('/admin/v1/api-keys').set(bearer(who.session)).send(body).expect(401)).body.code).toBe('totp_required');
      expect((await http().get('/admin/v1/api-keys').set(bearer(who.session)).expect(401)).body.code).toBe('totp_required');
      const key = await makeKey(who, { scope: ['read'] }).expect(201);
      const del = await http().delete(`/admin/v1/api-keys/${key.body.id}`).set(bearer(who.session)).expect(401);
      expect(del.body.code).toBe('totp_required');
      expect(await db.select().from(schema.apiKey)).toHaveLength(1);
      expect((await db.select().from(schema.apiKey))[0].revokedAt).toBeNull();
    });

    it('every operator role may keep keys; no session is a 401', async () => {
      await http().post('/admin/v1/api-keys').send({ name: 'x', scope: ['read'] }).expect(401);
      for (const role of ['readonly', 'sales', 'support', 'finance']) {
        await makeKey(await operator(role), { scope: ['read'] }).expect(201);
      }
    });

    it('lists only the caller own keys and cannot revoke another operator key (404)', async () => {
      const a = await operator('owner', 'a@example.com');
      const b = await operator('support', 'b@example.com');
      const ka = (await makeKey(a).expect(201)).body;
      await makeKey(b).expect(201);
      const list = await http().get('/admin/v1/api-keys').set(bearer(a.session)).set('X-TOTP', await totpFor(a.op.totpSecret)).expect(200);
      expect(list.body.items.map((k: { id: string }) => k.id)).toEqual([ka.id]);
      const res = await http().delete(`/admin/v1/api-keys/${ka.id}`).set(bearer(b.session)).set('X-TOTP', await totpFor(b.op.totpSecret)).expect(404);
      expect(res.body.code).toBe('api_key_not_found');
      expect((await db.select().from(schema.apiKey).where(eq(schema.apiKey.id, ka.id)))[0].revokedAt).toBeNull();
      await http().delete('/admin/v1/api-keys/not-a-uuid').set(bearer(a.session)).set('X-TOTP', await totpFor(a.op.totpSecret)).expect(404);
    });

    it('revoking stops the key at once, is audited, and a second revoke is a quiet no-op', async () => {
      const who = await operator('owner');
      const made = (await makeKey(who).expect(201)).body;
      await http().get('/admin/v1/auth/me').set(bearer(made.key)).expect(200);
      await http().delete(`/admin/v1/api-keys/${made.id}`).set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).expect(204);
      const res = await http().get('/admin/v1/auth/me').set(bearer(made.key)).expect(401);
      expect(res.body.code).toBe('api_key_invalid');
      await http().delete(`/admin/v1/api-keys/${made.id}`).set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).expect(204);
      expect((await audits()).filter((a) => a.action === 'api_key.revoke')).toHaveLength(1);
      const list = await http().get('/admin/v1/api-keys').set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).expect(200);
      expect(list.body.items[0].status).toBe('revoked');
    });

    it('holds at most 20 active keys per operator; a revoked one frees a place', async () => {
      const who = await operator('owner');
      let first = '';
      for (let i = 0; i < 20; i++) {
        const r = await makeKey(who, { name: `k${i}`, scope: ['read'] }).expect(201);
        if (i === 0) first = r.body.id;
      }
      expect((await makeKey(who).expect(409)).body.code).toBe('too_many_keys');
      await http().delete(`/admin/v1/api-keys/${first}`).set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).expect(204);
      await makeKey(who).expect(201);
    });
  });

  describe('authentication with a key', () => {
    it('acts as its operator', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read']);
      const me = await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
      expect(me.body).toMatchObject({ id: who.op.id, email: who.op.email, roles: ['owner'] });
    });

    it.each([
      ['an unknown key', `mk_${'A'.repeat(43)}`],
      ['a key that is too short', 'mk_short'],
      ['a key of the wrong length', `mk_${'A'.repeat(44)}`],
      ['the prefix alone', 'mk_'],
    ])('%s -> 401', async (_n, token) => {
      await http().get('/admin/v1/auth/me').set(bearer(token)).expect(401);
    });

    it('an expired key -> 401 api_key_invalid', async () => {
      const who = await operator('owner');
      const made = (await makeKey(who).expect(201)).body;
      await db.update(schema.apiKey).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(schema.apiKey.id, made.id));
      const res = await http().get('/admin/v1/auth/me').set(bearer(made.key)).expect(401);
      expect(res.body.code).toBe('api_key_invalid');
    });

    it('a key whose operator is not active -> 401', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read']);
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
      await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, who.op.id));
      expect((await http().get('/admin/v1/auth/me').set(bearer(key)).expect(401)).body.code).toBe('api_key_invalid');
    });

    it('disabling the operator through the API closes their keys for good: enabling them again revives nothing', async () => {
      const boss = await operator('owner', 'boss@example.com');
      const target = await operator('support', 'target@example.com');
      const key = await keyOf(target, ['read']);
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
      const patch = async (status: string) =>
        http()
          .patch(`/admin/v1/operators/${target.op.id}`)
          .set(bearer(boss.session))
          .set('X-TOTP', await totpFor(boss.op.totpSecret))
          .send({ status })
          .expect(200);
      await patch('disabled');
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(401);
      await patch('active');
      expect((await http().get('/admin/v1/auth/me').set(bearer(key)).expect(401)).body.code).toBe('api_key_invalid');
      expect((await db.select().from(schema.apiKey))[0].revokedAt).not.toBeNull();
    });

    it('a session token still works, and a bearer scheme other than Bearer is refused', async () => {
      const who = await operator('owner');
      await http().get('/admin/v1/auth/me').set(bearer(who.session)).expect(200);
      await http().get('/admin/v1/auth/me').set({ Authorization: `Basic ${who.session}` }).expect(401);
    });
  });

  describe('scopes', () => {
    it('a read key reads but cannot change anything (403 scope_insufficient, nothing written)', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read']);
      await http().get('/admin/v1/clients').set(bearer(key)).expect(200);
      const res = await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Hotel' }).expect(403);
      expect(res.body.code).toBe('scope_insufficient');
      expect(await db.select().from(schema.client)).toHaveLength(0);
      expect((await audits()).filter((a) => a.action.startsWith('client.'))).toHaveLength(0);
    });

    it('a write key changes a product but cannot do a sensitive thing (client, plan, subscription, operator)', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read', 'write']);
      await http().post('/admin/v1/products').set(bearer(key)).send({ key: 'motel', name: 'Motel' }).expect(201);
      const [p] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
      // A client's PIB, legal name and SEF id feed invoices, so creating and changing one is sensitive.
      const [c] = await db.insert(schema.client).values({ name: 'Hotel' }).returning();
      expect((await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Novi' }).expect(403)).body.code).toBe('scope_insufficient');
      expect((await http().patch(`/admin/v1/clients/${c.id}`).set(bearer(key)).send({ pib: '123456789' }).expect(403)).body.code).toBe('scope_insufficient');
      expect(await db.select().from(schema.client)).toHaveLength(1);
      expect((await db.select().from(schema.client))[0].pib).toBeNull();
      const sens = await keyOf(who, ['sensitive']);
      await http().patch(`/admin/v1/clients/${c.id}`).set(bearer(sens)).send({ pib: '123456789' }).expect(200);
      await http().post('/admin/v1/clients').set(bearer(sens)).send({ name: 'Novi' }).expect(201);
      const plan = await http().post(`/admin/v1/products/${p.id}/plans`).set(bearer(key)).send({ name: 'S', modules: [], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' }).expect(403);
      expect(plan.body.code).toBe('scope_insufficient');
      expect(await db.select().from(schema.plan)).toHaveLength(0);
      await http().post(`/admin/v1/clients/${c.id}/subscriptions`).set(bearer(key)).send({}).expect(403);
      await http().post('/admin/v1/operators').set(bearer(key)).set('X-TOTP', await totpFor(who.op.totpSecret)).send({}).expect(403);
      await http().post('/admin/v1/outbox/1/discard').set(bearer(key)).expect(403);
      await http().post('/admin/v1/installations/00000000-0000-4000-8000-000000000000/revoke').set(bearer(key)).expect(403);
    });

    it('release targets and the installation channel are sensitive: a write key gets 403, a sensitive key gets past the scope', async () => {
      const who = await operator('owner');
      const write = await keyOf(who, ['read', 'write']);
      const sens = await keyOf(who, ['sensitive']);
      const id = '00000000-0000-4000-8000-000000000000';
      const calls = [
        (t: string) => http().post('/admin/v1/release-targets').set(bearer(t)).send({}),
        (t: string) => http().delete(`/admin/v1/release-targets/${id}`).set(bearer(t)),
        (t: string) => http().patch(`/admin/v1/installations/${id}/channel`).set(bearer(t)).send({}),
      ];
      for (const call of calls) {
        const refused = await call(write);
        expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 403, code: 'scope_insufficient' });
        const passed = await call(sens);
        expect(passed.body.code).not.toBe('scope_insufficient');
        expect(passed.status).not.toBe(403);
      }
    });

    it('a sensitive key gets past the scope check (and meets the next rule)', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['sensitive']);
      // Past the scope: the next refusal is the validation of the body, not a 403.
      const res = await http().post('/admin/v1/clients/00000000-0000-4000-8000-000000000000/subscriptions').set(bearer(key)).send({}).expect(422);
      expect(res.body.code).not.toBe('scope_insufficient');
      // The scopes are separate: a key that holds only sensitive cannot read.
      expect((await http().get('/admin/v1/clients').set(bearer(key)).expect(403)).body.code).toBe('scope_insufficient');
    });

    it('a route missing from the classification table is closed to every key', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read', 'write', 'sensitive']);
      const table = ROUTE_SCOPES as Record<string, string>;
      const saved = table['ClientsController.list'];
      expect(saved).toBe('read');
      delete table['ClientsController.list'];
      try {
        const res = await http().get('/admin/v1/clients').set(bearer(key)).expect(403);
        expect(res.body.code).toBe('api_key_not_allowed');
      } finally {
        table['ClientsController.list'] = saved;
      }
      await http().get('/admin/v1/clients').set(bearer(key)).expect(200);
    });
  });

  describe('a key can never manage keys or sessions', () => {
    it('create, list and revoke are refused (403) even with every scope and a valid X-TOTP, and nothing changes', async () => {
      const who = await operator('owner');
      const made = (await makeKey(who).expect(201)).body;
      const key = made.key as string;
      const totp = () => totpFor(who.op.totpSecret);
      const post = await http().post('/admin/v1/api-keys').set(bearer(key)).set('X-TOTP', await totp()).send({ name: 'child', scope: ['read'] }).expect(403);
      expect(post.body.code).toBe('api_key_not_allowed');
      await http().get('/admin/v1/api-keys').set(bearer(key)).set('X-TOTP', await totp()).expect(403);
      await http().delete(`/admin/v1/api-keys/${made.id}`).set(bearer(key)).set('X-TOTP', await totp()).expect(403);
      await http().post('/admin/v1/auth/refresh').set(bearer(key)).expect(403);
      await http().post('/admin/v1/auth/logout').set(bearer(key)).expect(403);
      const rows = await db.select().from(schema.apiKey);
      expect(rows).toHaveLength(1);
      expect(rows[0].revokedAt).toBeNull();
      // The key is still good for what it may do.
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
    });
  });

  describe('X-TOTP is not weakened', () => {
    it('a key without X-TOTP on a route that asks for it -> 401 totp_required, nothing created; with a code it passes', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read', 'write', 'sensitive']);
      const body = { email: 'nova@example.com', name: 'Nova', password: 'privremena-lozinka-2', roles: ['finance'] };
      const res = await http().post('/admin/v1/operators').set(bearer(key)).send(body).expect(401);
      expect(res.body.code).toBe('totp_required');
      await http().post('/admin/v1/operators').set(bearer(key)).set('X-TOTP', '123456').send(body).expect(401);
      expect(await db.select().from(schema.operator).where(eq(schema.operator.email, body.email))).toHaveLength(0);
      await http().post('/admin/v1/operators').set(bearer(key)).set('X-TOTP', await totpFor(who.op.totpSecret)).send(body).expect(201);
    });

    it('a code is single-use for a key too', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read', 'write', 'sensitive']);
      const code = await totpFor(who.op.totpSecret);
      const body = (n: number) => ({ email: `n${n}@example.com`, name: 'N', password: 'privremena-lozinka-2', roles: ['finance'] });
      await http().post('/admin/v1/operators').set(bearer(key)).set('X-TOTP', code).send(body(1)).expect(201);
      expect((await http().post('/admin/v1/operators').set(bearer(key)).set('X-TOTP', code).send(body(2)).expect(401)).body.code).toBe('totp_required');
    });
  });

  describe('a key never holds more than its operator', () => {
    it('a readonly operator key with every scope still cannot write; an owner key can', async () => {
      const weak = await operator('readonly');
      const strong = await operator('owner');
      const weakKey = await keyOf(weak, ['read', 'write', 'sensitive']);
      const strongKey = await keyOf(strong, ['read', 'write', 'sensitive']);
      const res = await http().post('/admin/v1/clients').set(bearer(weakKey)).send({ name: 'Hotel' }).expect(403);
      expect(res.body.code).toBe('forbidden');
      expect(await db.select().from(schema.client)).toHaveLength(0);
      await http().post('/admin/v1/clients').set(bearer(strongKey)).send({ name: 'Hotel' }).expect(201);
      await http().post('/admin/v1/products').set(bearer(weakKey)).send({ key: 'x', name: 'X' }).expect(403);
    });

    it('a role taken from the operator after the key was made takes effect on the key at once', async () => {
      const who = await operator('owner');
      const key = await keyOf(who, ['read', 'write', 'sensitive']);
      await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Prvi' }).expect(201);
      await db.delete(schema.operatorRole).where(eq(schema.operatorRole.operatorId, who.op.id));
      expect((await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Drugi' }).expect(403)).body.code).toBe('forbidden');
      expect(await db.select().from(schema.client)).toHaveLength(1);
    });

    it('promoting the operator does not widen an older key; demoting still narrows it at once; neither revokes it', async () => {
      const boss = await operator('owner', 'boss@example.com');
      const target = await operator('sales', 'target@example.com');
      const oldKey = await keyOf(target, ['read', 'write', 'sensitive']);
      const setRoles = async (roles: string[]) =>
        http()
          .patch(`/admin/v1/operators/${target.op.id}`)
          .set(bearer(boss.session))
          .set('X-TOTP', await totpFor(boss.op.totpSecret))
          .send({ roles })
          .expect(200);
      const listOperators = (token: string) => http().get('/admin/v1/operators').set(bearer(token));

      // As a sales operator the key reads clients but cannot manage operators.
      await http().get('/admin/v1/clients').set(bearer(oldKey)).expect(200);
      expect((await listOperators(oldKey).expect(403)).body.code).toBe('forbidden');

      // Promotion to owner: the change is audited, the new session gets operator.manage, the old key does not.
      await setRoles(['owner']);
      const promoted = (await audits()).filter((a) => a.action === 'operator.update');
      expect(promoted).toHaveLength(1);
      expect(promoted[0].after).toMatchObject({ roles: ['owner'] });
      await listOperators(await loginToken(app, target.op)).expect(200);
      expect((await listOperators(oldKey).expect(403)).body.code).toBe('forbidden');
      await http().get('/admin/v1/clients').set(bearer(oldKey)).expect(200);
      expect((await db.select().from(schema.apiKey))[0].revokedAt).toBeNull();

      // A key made after the promotion holds the owner permissions; demoting the operator narrows it immediately.
      const newKey = await keyOf({ op: target.op, session: await loginToken(app, target.op) }, ['read', 'write', 'sensitive']);
      await listOperators(newKey).expect(200);
      await setRoles(['sales']);
      expect((await listOperators(newKey).expect(403)).body.code).toBe('forbidden');
      await http().get('/admin/v1/clients').set(bearer(newKey)).expect(200);
    });
  });

  describe('audit', () => {
    it('a change through a key leaves a row that names the channel and the key, next to the change own row', async () => {
      const who = await operator('owner');
      const made = (await makeKey(who).expect(201)).body;
      await http().post('/admin/v1/clients').set(bearer(made.key)).send({ name: 'Hotel' }).expect(201);
      const rows = await audits();
      const use = rows.filter((a) => a.action === 'api_key.use');
      expect(use).toHaveLength(1);
      expect(use[0]).toMatchObject({ actorType: 'operator', actorId: who.op.id, entityType: 'api_key', entityId: made.id });
      expect(use[0].after).toEqual({ channel: 'mcp', apiKeyId: made.id, route: 'ClientsController.create', method: 'POST', path: '/admin/v1/clients' });
      expect(rows.some((a) => a.action === 'client.create')).toBe(true);
      const trail = JSON.stringify(rows);
      expect(trail).not.toContain(made.key);
      const [row] = await db.select().from(schema.apiKey);
      expect(trail).not.toContain(row.keyHash.toString('hex'));
    });

    it('a sensitive key extends a subscription (the use row names the subscription in its path); a write key cannot', async () => {
      const who = await operator('owner');
      const [product] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
      await db.insert(schema.productModule).values({ productId: product.id, key: 'hotel.core', name: 'Core', core: true });
      const [plan] = await db
        .insert(schema.plan)
        .values({ productId: product.id, name: 'S', modules: [], limits: {}, priceMinor: 1, currency: 'RSD', period: 'month' })
        .returning();
      const [client] = await db.insert(schema.client).values({ name: 'Hotel Dunav' }).returning();
      const end = new Date(Date.now() + 30 * DAY);
      const [sub] = await db
        .insert(schema.subscription)
        .values({ clientId: client.id, productId: product.id, planId: plan.id, status: 'active', currentPeriodStart: new Date(end.getTime() - 30 * DAY), currentPeriodEnd: end })
        .returning();
      const weak = (await makeKey(who, { scope: ['read', 'write'] }).expect(201)).body;
      const strong = (await makeKey(who, { scope: ['read', 'sensitive'] }).expect(201)).body;
      const body = { days: 10, expectedPeriodEnd: end.toISOString() };
      expect((await http().post(`/admin/v1/subscriptions/${sub.id}/extend`).set(bearer(weak.key)).send(body).expect(403)).body.code).toBe('scope_insufficient');
      expect((await db.select().from(schema.subscription))[0].currentPeriodEnd.getTime()).toBe(end.getTime());
      await http().post(`/admin/v1/subscriptions/${sub.id}/extend`).set(bearer(strong.key)).send(body).expect(200);
      expect((await db.select().from(schema.subscription))[0].currentPeriodEnd.getTime()).toBe(end.getTime() + 10 * DAY);
      const use = (await audits()).filter((a) => a.action === 'api_key.use');
      expect(use).toHaveLength(1);
      expect(use[0].after).toMatchObject({ channel: 'mcp', apiKeyId: strong.id, path: `/admin/v1/subscriptions/${sub.id}/extend` });
    });

    it('a refused request writes no use row; a read writes none either but moves last_used_at', async () => {
      const who = await operator('owner');
      const made = (await makeKey(who, { scope: ['read'] }).expect(201)).body;
      await http().post('/admin/v1/clients').set(bearer(made.key)).send({ name: 'Hotel' }).expect(403);
      expect((await audits()).filter((a) => a.action === 'api_key.use')).toHaveLength(0);
      expect((await db.select().from(schema.apiKey))[0].lastUsedAt).toBeNull();
      await http().get('/admin/v1/clients').set(bearer(made.key)).expect(200);
      expect((await audits()).filter((a) => a.action === 'api_key.use')).toHaveLength(0);
      expect((await db.select().from(schema.apiKey))[0].lastUsedAt).not.toBeNull();
    });
  });
});
