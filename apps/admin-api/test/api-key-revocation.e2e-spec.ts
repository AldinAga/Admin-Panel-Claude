import { INestApplication } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { ApiKeysService } from '../src/operators/api-keys.service';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

// What ends an automation key (or stops it being made), and that each of those happens in the same transaction as
// the change that causes it.
describe('automation keys follow their operator (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

  beforeAll(async () => {
    ({ app, db } = await createTestApp());
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function operator(role: string, email = `${role}@example.com`) {
    const op = await seedOperator(db, { email, roles: [role] });
    return { op, session: await loginToken(app, op) };
  }
  const sessionRow = async (operatorId: string) =>
    (await db.select().from(schema.operatorSession).where(eq(schema.operatorSession.operatorId, operatorId)))[0];
  async function keyFor(who: { op: { id: string; totpSecret: string }; session: string }): Promise<string> {
    const res = await http()
      .post('/admin/v1/api-keys')
      .set(bearer(who.session))
      .set('X-TOTP', await totpFor(who.op.totpSecret))
      .send({ name: 'mcp', scope: ['read', 'write', 'sensitive'] })
      .expect(201);
    return res.body.key as string;
  }

  describe('making a key needs a live session at the moment of the INSERT', () => {
    const attempt = (opId: string, sessionId: string) =>
      app.get(ApiKeysService).create({ name: 'late', scope: ['read'] }, { id: opId }, sessionId);

    it('a session revoked after the guard passed (written straight to the row) makes no key', async () => {
      const who = await operator('owner');
      const s = await sessionRow(who.op.id);
      await db.update(schema.operatorSession).set({ revokedAt: new Date() }).where(eq(schema.operatorSession.id, s.id));
      await expect(attempt(who.op.id, s.id)).rejects.toMatchObject({ code: 'session_invalid', status: 401 });
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it.each([
      ['idle-expired', { expiresAt: new Date(Date.now() - 1000) }],
      ['past its absolute deadline', { absoluteExpiresAt: new Date(Date.now() - 1000) }],
    ])('a session %s makes no key', async (_n, change) => {
      const who = await operator('owner');
      const s = await sessionRow(who.op.id);
      await db.update(schema.operatorSession).set(change).where(eq(schema.operatorSession.id, s.id));
      await expect(attempt(who.op.id, s.id)).rejects.toMatchObject({ code: 'session_invalid' });
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('an unknown session id, a malformed one and another operator session make no key', async () => {
      const a = await operator('owner', 'a@example.com');
      const b = await operator('support', 'b@example.com');
      const bSession = await sessionRow(b.op.id);
      for (const id of ['00000000-0000-4000-8000-000000000000', 'not-a-uuid', '', bSession.id]) {
        await expect(attempt(a.op.id, id)).rejects.toMatchObject({ code: 'session_invalid', status: 401 });
      }
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('a live session still makes the key', async () => {
      const who = await operator('owner');
      const made = await attempt(who.op.id, (await sessionRow(who.op.id)).id);
      expect(made.key).toMatch(/^mk_/);
      expect(await db.select().from(schema.apiKey)).toHaveLength(1);
    });

    it('a logout racing the creation never leaves a key made by the ended session without the creation having seen it live', async () => {
      const who = await operator('owner');
      const s = await sessionRow(who.op.id);
      for (let i = 0; i < 5; i++) {
        await db.delete(schema.apiKey);
        await db.update(schema.operatorSession).set({ revokedAt: null }).where(eq(schema.operatorSession.id, s.id));
        const [made] = await Promise.allSettled([
          attempt(who.op.id, s.id),
          db.update(schema.operatorSession).set({ revokedAt: new Date() }).where(eq(schema.operatorSession.id, s.id)),
        ]);
        // Either order is fine; what must hold is that a made key and a refusal are never both or neither.
        const keys = await db.select().from(schema.apiKey);
        expect(keys).toHaveLength(made.status === 'fulfilled' ? 1 : 0);
      }
    });
  });

  describe('what ends a key', () => {
    it('disabling the operator revokes their keys in the same transaction as the status change', async () => {
      const boss = await operator('owner', 'boss@example.com');
      const target = await operator('support', 'target@example.com');
      const key = await keyFor(target);
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
      await http()
        .patch(`/admin/v1/operators/${target.op.id}`)
        .set(bearer(boss.session))
        .set('X-TOTP', await totpFor(boss.op.totpSecret))
        .send({ status: 'disabled' })
        .expect(200);
      const keys = await db.select().from(schema.apiKey).where(eq(schema.apiKey.operatorId, target.op.id));
      expect(keys.every((k) => k.revokedAt !== null)).toBe(true);
      const sessions = await db.select().from(schema.operatorSession).where(eq(schema.operatorSession.operatorId, target.op.id));
      expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
    });

    it('a role changed through the API takes effect on the key at once (permissions are read per request)', async () => {
      const boss = await operator('owner', 'boss@example.com');
      const target = await operator('owner', 'target@example.com');
      const key = await keyFor(target);
      await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Prvi' }).expect(201);
      await http()
        .patch(`/admin/v1/operators/${target.op.id}`)
        .set(bearer(boss.session))
        .set('X-TOTP', await totpFor(boss.op.totpSecret))
        .send({ roles: ['readonly'] })
        .expect(200);
      expect((await http().post('/admin/v1/clients').set(bearer(key)).send({ name: 'Drugi' }).expect(403)).body.code).toBe('forbidden');
      await http().get('/admin/v1/clients').set(bearer(key)).expect(200);
    });

    it('an operator gone from the table of active operators stops the key on the next request (status is read per request)', async () => {
      const who = await operator('owner');
      const key = await keyFor(who);
      await db.update(schema.operator).set({ status: 'suspended' }).where(eq(schema.operator.id, who.op.id));
      expect((await http().get('/admin/v1/auth/me').set(bearer(key)).expect(401)).body.code).toBe('api_key_invalid');
    });

    it('logging out ends the session, not the keys: a key is its own credential (documented choice)', async () => {
      const who = await operator('owner');
      const key = await keyFor(who);
      await http().post('/admin/v1/auth/logout').set(bearer(who.session)).expect(204);
      await http().get('/admin/v1/auth/me').set(bearer(who.session)).expect(401);
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
      // The old token cannot make another key.
      await http().post('/admin/v1/api-keys').set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).send({ name: 'x', scope: ['read'] }).expect(401);
      expect(await db.select().from(schema.apiKey)).toHaveLength(1);
    });

    it('a refresh swaps the session; the token it replaced can no longer make a key, the new one can', async () => {
      const who = await operator('owner');
      const fresh = await http().post('/admin/v1/auth/refresh').set(bearer(who.session)).expect(200);
      const body = { name: 'x', scope: ['read'] };
      await http().post('/admin/v1/api-keys').set(bearer(who.session)).set('X-TOTP', await totpFor(who.op.totpSecret)).send(body).expect(401);
      await http().post('/admin/v1/api-keys').set(bearer(fresh.body.token)).set('X-TOTP', await totpFor(who.op.totpSecret)).send(body).expect(201);
    });
  });
});
