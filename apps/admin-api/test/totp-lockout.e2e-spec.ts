import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { ApiKeysService } from '../src/operators/api-keys.service';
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

  it.each(['session', 'key'] as const)('5 wrong codes lock TOTP checks for a %s: the 6th request is refused even with the right code', async (via) => {
    const who = await owner();
    const token = via === 'session' ? who.session : await keyFor(who);
    for (let i = 0; i < 5; i++) {
      const res = await createOperator(token, WRONG).expect(401);
      expect(res.body.code).toBe('totp_required');
    }
    const locked = await createOperator(token, await totpFor(who.op.totpSecret)).expect(429);
    expect(locked.body.code).toBe('totp_locked');
    expect(typeof locked.body.message).toBe('string');
    expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(locked.body.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
    expect(locked.headers['retry-after']).toBe(String(locked.body.retryAfterSeconds));
    expect(await db.select().from(schema.operator).where(eq(schema.operator.email, `n${n}@example.com`))).toHaveLength(0);
  });

  it('the lock belongs to the operator: a session and a key of the same operator are both blocked, another operator is not', async () => {
    const a = await owner('a@example.com');
    const b = await owner('b@example.com');
    const key = await keyFor(a);
    for (let i = 0; i < 5; i++) await createOperator(a.session, WRONG).expect(401);
    expect((await createOperator(key, await totpFor(a.op.totpSecret)).expect(429)).body.code).toBe('totp_locked');
    expect((await createOperator(a.session, await totpFor(a.op.totpSecret)).expect(429)).body.code).toBe('totp_locked');
    await createOperator(b.session, await totpFor(b.op.totpSecret)).expect(201);
    // Routes that need no code are not affected.
    await http().get('/admin/v1/auth/me').set(bearer(key)).expect(200);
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
      await expect(service.create({ name: 'late', scope: ['read'] }, { id: who.op.id })).rejects.toMatchObject({ code: 'operator_inactive', status: 403 });
      expect(await db.select().from(schema.apiKey)).toHaveLength(0);
    });

    it('a key made while the operator is being disabled is never left live', async () => {
      const boss = await owner('boss@example.com');
      const target = await seedOperator(db, { email: 'target@example.com', roles: ['support'] });
      const service = app.get(ApiKeysService);
      for (let i = 0; i < 5; i++) {
        await db.update(schema.operator).set({ status: 'active' }).where(eq(schema.operator.id, target.id));
        await db.delete(schema.apiKey);
        await Promise.all([
          service.create({ name: `k${i}`, scope: ['read'] }, { id: target.id }).catch(() => undefined),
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
