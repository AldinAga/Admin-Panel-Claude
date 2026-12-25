import { randomBytes } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { ApiKeysService } from '../src/operators/api-keys.service';
import { SessionsService } from '../src/operators/sessions.service';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

type Op = Awaited<ReturnType<typeof seedOperator>>;
const WRONG = '000000';

describe('TOTP lockout (e2e)', () => {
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

  async function owner(email = 'owner@example.com') {
    const op = await seedOperator(db, { email, roles: ['owner'] });
    return { op, session: await loginToken(app, op) };
  }
  async function keyFor(who: { op: Op; session: string }): Promise<string> {
    const res = await http()
      .post('/admin/v1/api-keys')
      .set(bearer(who.session))
      .set('X-TOTP', await totpFor(who.op.totpSecret))
      .send({ name: 'mcp', scope: ['read', 'write', 'sensitive'] })
      .expect(201);
    return res.body.key as string;
  }
  // A route that asks for a fresh code and, with a good one, creates an operator.
  let n = 0;
  const createOperator = (token: string, code: string) =>
    http()
      .post('/admin/v1/operators')
      .set(bearer(token))
      .set('X-TOTP', code)
      .send({ email: `n${++n}@example.com`, name: 'N', password: 'privremena-lozinka-2', roles: ['finance'] });
  const lockAudits = () => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, 'operator.totp_locked'));

  const keyRow = async () => (await db.select().from(schema.apiKey))[0];
  const operatorRow = async (id: string) => (await db.select().from(schema.operator).where(eq(schema.operator.id, id)))[0];
  const keyAudits = () => db.select().from(schema.auditEvent).where(eq(schema.auditEvent.action, 'api_key.revoked_totp_failures'));

  describe('a session: misses lock the operator', () => {
    it('5 wrong codes lock TOTP checks: the 6th request is refused even with the right code', async () => {
      const who = await owner();
      for (let i = 0; i < 5; i++) {
        const res = await createOperator(who.session, WRONG).expect(401);
        expect(res.body.code).toBe('totp_required');
      }
      const locked = await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429);
      expect(locked.body.code).toBe('totp_locked');
      expect(typeof locked.body.message).toBe('string');
      expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
      expect(locked.body.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
      expect(locked.headers['retry-after']).toBe(String(locked.body.retryAfterSeconds));
      expect(await db.select().from(schema.operator).where(eq(schema.operator.email, `n${n}@example.com`))).toHaveLength(0);
    });

    it('a correct code is refused even when the lock lands after the request began: it is the UPDATE that consumes the code that tests the lock', async () => {
      const who = await owner();
      const sessions = app.get(SessionsService);
      // The lock is written straight to the row, so no earlier check can have seen it.
      await db.execute(sql`UPDATE operator SET totp_locked_until = now() + interval '10 minutes' WHERE id = ${who.op.id}`);
      const code = await totpFor(who.op.totpSecret);
      await expect(sessions.checkFreshTotp(who.op.id, who.op.totpSecret, code)).rejects.toMatchObject({ code: 'totp_locked', status: 429 });
      // totpFor cleared the replay marker, so a consumed code would leave a step behind.
      expect((await operatorRow(who.op.id)).totpLastStep).toBeNull();
    });

    it('while locked a correct code and a wrong one get the very same answer', async () => {
      const who = await owner();
      for (let i = 0; i < 5; i++) await createOperator(who.session, WRONG).expect(401);
      const good = await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429);
      const bad = await createOperator(who.session, WRONG).expect(429);
      expect({ code: good.body.code, message: good.body.message }).toEqual({ code: bad.body.code, message: bad.body.message });
    });
  });

  describe('a key: misses revoke the key and lock nobody', () => {
    it('the 5th wrong code revokes the key, writes an audit row without the code, and does not lock the operator', async () => {
      const who = await owner();
      const key = await keyFor(who);
      for (let i = 0; i < 4; i++) expect((await createOperator(key, WRONG).expect(401)).body.code).toBe('totp_required');
      expect(await keyAudits()).toHaveLength(0);
      expect((await createOperator(key, WRONG).expect(401)).body.code).toBe('totp_required');
      const row = await keyRow();
      expect(row.revokedAt).not.toBeNull();
      expect(row.totpFailCount).toBe(5);
      const audit = await keyAudits();
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ entityType: 'api_key', entityId: row.id, actorId: who.op.id });
      expect(JSON.stringify(audit[0])).not.toContain(WRONG);
      const op = await operatorRow(who.op.id);
      expect(op.totpLockedUntil).toBeNull();
      expect(op.totpFailCount).toBe(0);
      // The revoked key is dead, with a correct code too.
      const dead = await createOperator(key, await totpFor(who.op.totpSecret)).expect(401);
      expect(dead.body.code).toBe('api_key_invalid');
    });

    it('the owner session keeps working and can still revoke the other keys', async () => {
      const who = await owner();
      const stolen = await keyFor(who);
      const other = await keyFor(who);
      for (let i = 0; i < 5; i++) await createOperator(stolen, WRONG).expect(401);
      await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(201);
      const rows = await db.select().from(schema.apiKey);
      const live = rows.filter((r) => r.revokedAt === null);
      expect(live).toHaveLength(1);
      await http()
        .delete(`/admin/v1/api-keys/${live[0].id}`)
        .set(bearer(who.session))
        .set('X-TOTP', await totpFor(who.op.totpSecret))
        .expect(204);
      await http().get('/admin/v1/auth/me').set(bearer(other)).expect(401);
    });

    it('the count on the key is never reset: not by a correct code, not by time', async () => {
      const who = await owner();
      const key = await keyFor(who);
      for (let i = 0; i < 3; i++) await createOperator(key, WRONG).expect(401);
      await createOperator(key, await totpFor(who.op.totpSecret)).expect(201);
      expect((await keyRow()).totpFailCount).toBe(3);
      // Whatever the clock says, there is no window on the key: age the operator's window and the count stays.
      await db.execute(sql`UPDATE operator SET totp_fail_window_start = now() - interval '2 days' WHERE id = ${who.op.id}`);
      await createOperator(key, WRONG).expect(401);
      expect((await keyRow()).totpFailCount).toBe(4);
      await createOperator(key, await totpFor(who.op.totpSecret)).expect(201);
      expect((await keyRow()).totpFailCount).toBe(4);
      await createOperator(key, WRONG).expect(401);
      expect((await keyRow()).revokedAt).not.toBeNull();
    });

    it('a correct code is not consumed for a key that is revoked: the UPDATE tests the key', async () => {
      const who = await owner();
      await keyFor(who);
      const k = await keyRow();
      await db.update(schema.apiKey).set({ revokedAt: new Date() }).where(eq(schema.apiKey.id, k.id));
      const sessions = app.get(SessionsService);
      const code = await totpFor(who.op.totpSecret);
      await expect(sessions.checkKeyTotp(k.id, who.op.id, who.op.totpSecret, code)).rejects.toMatchObject({ code: 'api_key_invalid', status: 401 });
      // totpFor cleared the replay marker, so a consumed code would leave a step behind.
      expect((await operatorRow(who.op.id)).totpLastStep).toBeNull();
    });

    it('a locked operator session does not lock their keys, and a key does not use the operator count', async () => {
      const who = await owner();
      const key = await keyFor(who);
      for (let i = 0; i < 5; i++) await createOperator(who.session, WRONG).expect(401);
      await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429);
      await createOperator(key, await totpFor(who.op.totpSecret)).expect(201);
      await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
    });

    it('operators are independent: one locked operator does not block another', async () => {
      const a = await owner('a@example.com');
      const b = await owner('b@example.com');
      for (let i = 0; i < 5; i++) await createOperator(a.session, WRONG).expect(401);
      await createOperator(a.session, await totpFor(a.op.totpSecret)).expect(429);
      await createOperator(b.session, await totpFor(b.op.totpSecret)).expect(201);
    });
  });

  it('writes one operator.totp_locked audit row when the limit is reached, never the code', async () => {
    const who = await owner();
    for (let i = 0; i < 4; i++) await createOperator(who.session, WRONG).expect(401);
    expect(await lockAudits()).toHaveLength(0);
    await createOperator(who.session, WRONG).expect(401);
    await createOperator(who.session, WRONG).expect(429);
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429);
    const rows = await lockAudits();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actorType: 'system', entityType: 'operator', entityId: who.op.id });
    expect(rows[0].after).toEqual({ failures: 5, lockMinutes: 15 });
    expect(JSON.stringify(rows[0])).not.toContain(WRONG);
  });

  it('a missing X-TOTP is not a guess and is not counted; a correct code does not reset the count', async () => {
    const who = await owner();
    for (let i = 0; i < 10; i++) {
      await http()
        .post('/admin/v1/operators')
        .set(bearer(who.session))
        .send({ email: 'x@example.com', name: 'N', password: 'privremena-lozinka-2', roles: ['finance'] })
        .expect(401);
    }
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(201);
    // Four misses, one hit, then the fifth miss: the hit did not buy a fresh set of guesses.
    for (let i = 0; i < 4; i++) await createOperator(who.session, WRONG).expect(401);
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(201);
    await createOperator(who.session, WRONG).expect(401);
    expect((await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429)).body.code).toBe('totp_locked');
  });

  it('works again once the lock has run out, and misses older than the window are forgotten', async () => {
    const who = await owner();
    for (let i = 0; i < 5; i++) await createOperator(who.session, WRONG).expect(401);
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(429);
    await db.execute(
      sql`UPDATE operator SET totp_locked_until = now() - interval '1 second', totp_fail_window_start = now() - interval '16 minutes' WHERE id = ${who.op.id}`,
    );
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(201);
    // The old count is gone: it takes five new misses to lock again.
    for (let i = 0; i < 4; i++) await createOperator(who.session, WRONG).expect(401);
    await createOperator(who.session, await totpFor(who.op.totpSecret)).expect(201);
  });

  it('the count is kept in the database (it survives a restart)', async () => {
    const who = await owner();
    for (let i = 0; i < 3; i++) await createOperator(who.session, WRONG).expect(401);
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, who.op.id));
    expect(row.totpFailCount).toBe(3);
    expect(row.totpLockedUntil).toBeNull();
  });

  it('simultaneous wrong codes are all counted', async () => {
    const who = await owner();
    await Promise.all(Array.from({ length: 5 }, () => createOperator(who.session, WRONG).then((r) => r.status)));
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, who.op.id));
    expect(row.totpFailCount).toBe(5);
    expect(row.totpLockedUntil).not.toBeNull();
    expect(await lockAudits()).toHaveLength(1);
  });

  describe('making a key for an operator that is not active', () => {
    it('is refused and creates no key', async () => {
      const who = await owner();
      await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, who.op.id));
      const service = app.get(ApiKeysService);
      const [session] = await db.select().from(schema.operatorSession).where(eq(schema.operatorSession.operatorId, who.op.id));
      await expect(service.create({ name: 'late', scope: ['read'] }, { id: who.op.id }, session.id)).rejects.toMatchObject({ code: 'operator_inactive', status: 403 });
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('a key made while the operator is being disabled is never left live', async () => {
      const boss = await owner('boss@example.com');
      const target = await seedOperator(db, { email: 'target@example.com', roles: ['support'] });
      const service = app.get(ApiKeysService);
      for (let i = 0; i < 5; i++) {
        await db.update(schema.operator).set({ status: 'active' }).where(eq(schema.operator.id, target.id));
        await db.delete(schema.apiKey);
        // A live session each round: the disable revokes it, and without one the creation would be refused for that reason.
        const [session] = await db
          .insert(schema.operatorSession)
          .values({ operatorId: target.id, tokenHash: randomBytes(32), expiresAt: new Date(Date.now() + 3600_000), absoluteExpiresAt: new Date(Date.now() + 7200_000) })
          .returning({ id: schema.operatorSession.id });
        await Promise.all([
          service.create({ name: `k${i}`, scope: ['read'] }, { id: target.id }, session.id).catch(() => undefined),
          (async () =>
            http()
              .patch(`/admin/v1/operators/${target.id}`)
              .set(bearer(boss.session))
              .set('X-TOTP', await totpFor(boss.op.totpSecret))
              .send({ status: 'disabled' }))(),
        ]);
        const live = (await db.select().from(schema.apiKey)).filter((k) => k.revokedAt === null);
        expect(live).toHaveLength(0);
      }
    });
  });
});
