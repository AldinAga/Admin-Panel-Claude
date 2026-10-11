import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { SessionsService } from '../src/operators/sessions.service';
import { generateTotp } from '../src/operators/totp';
import * as passwordModule from '../src/operators/password';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

describe('operator auth (e2e)', () => {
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
  afterEach(() => jest.restoreAllMocks());

  it('logs in with correct credentials and the token works on /me', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['sales'], name: 'Ana' });
    const res = await http()
      .post('/admin/v1/auth/login')
      .send({ email: 'ana@example.com', password: op.password, totp: await totpFor(op.totpSecret) })
      .expect(200);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const ttl = new Date(res.body.expiresAt).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(12 * 3600_000 - 60_000);
    expect(ttl).toBeLessThanOrEqual(12 * 3600_000);

    const me = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${res.body.token}`).expect(200);
    expect(me.body).toMatchObject({ id: op.id, email: 'ana@example.com', name: 'Ana', roles: ['sales'] });
    expect(me.body.permissions).toContain('client.write');
    expect(me.body.permissions).not.toContain('operator.manage');
  });

  it('stores only the SHA-256 of the token', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    const rows = await db.select().from(schema.operatorSession);
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash.equals(createHash('sha256').update(token).digest())).toBe(true);
    expect(rows[0].tokenHash.toString('utf8')).not.toContain(token);
  });

  it('answers every wrong combination with the same 401 invalid_credentials', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const good = { email: op.email, password: op.password, totp: await totpFor(op.totpSecret) };
    const bodies = [];
    for (const bad of [
      { ...good, totp: good.totp === '000000' ? '111111' : '000000' },
      { ...good, password: 'pogresna-lozinka-1' },
      { ...good, email: 'niko@example.com' },
      { email: op.email },
      {},
      { ...good, totp: 123456 },
    ]) {
      const res = await http().post('/admin/v1/auth/login').send(bad).expect(401);
      bodies.push(res.body);
    }
    expect(bodies[0].code).toBe('invalid_credentials');
    for (const b of bodies) expect(b).toEqual(bodies[0]);
    expect(await db.select().from(schema.operatorSession)).toHaveLength(0);
  });

  it('refuses to log in a disabled operator, with the same answer', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'], status: 'disabled' });
    const res = await http()
      .post('/admin/v1/auth/login')
      .send({ email: op.email, password: op.password, totp: await totpFor(op.totpSecret) })
      .expect(401);
    expect(res.body.code).toBe('invalid_credentials');
  });

  it('verifies a password against a dummy hash when the email does not exist (timing parity)', async () => {
    const spy = jest.spyOn(passwordModule, 'verifyPassword');
    await http()
      .post('/admin/v1/auth/login')
      .send({ email: 'niko@example.com', password: 'bilo-sta-12345', totp: '123456' })
      .expect(401);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toMatch(/^scrypt\$32768\$8\$1\$/);
  });

  it('logout revokes the session', async () => {
    const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    await http().post('/admin/v1/auth/logout').set('Authorization', `Bearer ${token}`).expect(204);
    const res = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
    expect(res.body.code).toBe('session_invalid');
    const [row] = await db.select().from(schema.operatorSession);
    expect(row.revokedAt).not.toBeNull();
  });

  describe('TOTP replay', () => {
    it('the same code used for a second login -> 401 invalid_credentials', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const body = { email: op.email, password: op.password, totp: generateTotp(op.totpSecret, new Date()) };
      await http().post('/admin/v1/auth/login').send(body).expect(200);
      const res = await http().post('/admin/v1/auth/login').send(body).expect(401);
      expect(res.body.code).toBe('invalid_credentials');
      expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
    });

    it('a wrong password does not burn the current code', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const totp = generateTotp(op.totpSecret, new Date());
      await http().post('/admin/v1/auth/login').send({ email: op.email, password: 'pogresna-lozinka-1', totp }).expect(401);
      await http().post('/admin/v1/auth/login').send({ email: op.email, password: op.password, totp }).expect(200);
    });

    it('two simultaneous logins with one code: exactly one wins', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const body = { email: op.email, password: op.password, totp: generateTotp(op.totpSecret, new Date()) };
      const results = await Promise.all([
        http().post('/admin/v1/auth/login').send(body),
        http().post('/admin/v1/auth/login').send(body),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
    });
  });

  describe('session_invalid', () => {
    it.each([
      ['no header', undefined],
      ['wrong scheme', 'Basic abc'],
      ['empty bearer', 'Bearer '],
      ['garbage token', 'Bearer not-a-real-token'],
      ['well-formed unknown token', 'Bearer ' + 'A'.repeat(43)],
    ])('rejects %s', async (_name, header) => {
      const req = http().get('/admin/v1/auth/me');
      if (header !== undefined) req.set('Authorization', header);
      const res = await req.expect(401);
      expect(res.body.code).toBe('session_invalid');
    });

    it('rejects an expired session', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      await db.update(schema.operatorSession).set({ expiresAt: new Date(Date.now() - 1000) });
      const res = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
      expect(res.body.code).toBe('session_invalid');
    });

    it('rejects a session whose operator was disabled after login', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(200);
      await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, op.id));
      const res = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
      expect(res.body.code).toBe('session_invalid');
    });

    it('rejects a session whose operator has an unknown status (allow-list, not deny-list)', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      // The CHECK constraint forbids other values today; drop it for this
      // probe only, then restore it.
      await db.execute(sql.raw(`ALTER TABLE operator DROP CONSTRAINT IF EXISTS operator_status_check`));
      try {
        await db.update(schema.operator).set({ status: 'suspended' }).where(eq(schema.operator.id, op.id));
        await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
      } finally {
        await db.update(schema.operator).set({ status: 'active' }).where(eq(schema.operator.id, op.id));
        await db.execute(
          sql.raw(`ALTER TABLE operator ADD CONSTRAINT operator_status_check CHECK (status IN ('active', 'disabled'))`),
        );
      }
    });
  });

  describe('session renewal', () => {
    const refresh = (token: string) => http().post('/admin/v1/auth/refresh').set('Authorization', `Bearer ${token}`);

    it('login reports an absolute lifetime of 24 h', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const res = await http()
        .post('/admin/v1/auth/login')
        .send({ email: op.email, password: op.password, totp: await totpFor(op.totpSecret) })
        .expect(200);
      const abs = new Date(res.body.absoluteExpiresAt).getTime() - Date.now();
      expect(abs).toBeGreaterThan(24 * 3600_000 - 60_000);
      expect(abs).toBeLessThanOrEqual(24 * 3600_000);
      const [row] = await db.select().from(schema.operatorSession);
      expect(row.absoluteExpiresAt.toISOString()).toBe(res.body.absoluteExpiresAt);
    });

    it('issues a working new token and kills the old one', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const old = await loginToken(app, op);
      const res = await refresh(old).expect(200);
      expect(Object.keys(res.body).sort()).toEqual(['absoluteExpiresAt', 'expiresAt', 'token']);
      expect(res.body.token).not.toBe(old);
      await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${res.body.token}`).expect(200);
      const stale = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${old}`).expect(401);
      expect(stale.body.code).toBe('session_invalid');
      const again = await refresh(old).expect(401);
      expect(again.body.code).toBe('session_invalid');
    });

    // Best-effort: the HTTP requests may serialise. The service-level test below is the proof.
    it('lets exactly one of two parallel renewals with the same token win', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const old = await loginToken(app, op);
      const results = await Promise.all([refresh(old), refresh(old)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
      const live = (await db.select().from(schema.operatorSession)).filter((r) => r.revokedAt === null);
      expect(live).toHaveLength(1);
    });

    it('refuses renewal and /me once the absolute lifetime is over', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      await db.update(schema.operatorSession).set({ absoluteExpiresAt: new Date(Date.now() - 1000) });
      const me = await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${token}`).expect(401);
      expect(me.body.code).toBe('session_invalid');
      const res = await refresh(token).expect(401);
      expect(res.body.code).toBe('session_invalid');
      expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
    });

    it('never lets the renewed idle expiry pass the absolute one', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      const abs = new Date(Date.now() + 3600_000);
      await db.update(schema.operatorSession).set({ absoluteExpiresAt: abs });
      const res = await refresh(token).expect(200);
      expect(res.body.absoluteExpiresAt).toBe(abs.toISOString());
      expect(res.body.expiresAt).toBe(abs.toISOString());
      // Only the renewed row: the old one was rigged by the fixture above.
      const rows = (await db.select().from(schema.operatorSession)).filter((r) => r.revokedAt === null);
      expect(rows).toHaveLength(1);
      for (const r of rows) expect(r.expiresAt.getTime()).toBeLessThanOrEqual(r.absoluteExpiresAt.getTime());
    });

    it('keeps the absolute expiry across renewals and a fresh renewal extends idle expiry to 12 h', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      const [first] = await db.select().from(schema.operatorSession);
      const res = await refresh(token).expect(200);
      expect(res.body.absoluteExpiresAt).toBe(first.absoluteExpiresAt.toISOString());
      const ttl = new Date(res.body.expiresAt).getTime() - Date.now();
      expect(ttl).toBeGreaterThan(12 * 3600_000 - 60_000);
      expect(ttl).toBeLessThanOrEqual(12 * 3600_000);
    });

    // The guard already screens these, so the HTTP tests cannot tell whether the
    // UPDATE itself is conditional. Calling the service skips the guard, which
    // is what a session that dies between guard and UPDATE looks like.
    it('the renewal UPDATE itself refuses an absolute-expired, revoked or idle-expired session', async () => {
      const sessions = app.get(SessionsService);
      for (const dead of [
        { absoluteExpiresAt: new Date(Date.now() - 1000) },
        { revokedAt: new Date() },
        { expiresAt: new Date(Date.now() - 1000) },
      ]) {
        await resetDb(db);
        const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
        await loginToken(app, op);
        const [row] = await db.select().from(schema.operatorSession);
        await db.update(schema.operatorSession).set(dead);
        await expect(sessions.refresh(row.id)).rejects.toMatchObject({ code: 'session_invalid' });
        expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
      }
    });

    it('refuses to renew for an operator disabled without the sessions being revoked', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      await loginToken(app, op);
      const [row] = await db.select().from(schema.operatorSession);
      await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, op.id));
      await expect(app.get(SessionsService).refresh(row.id)).rejects.toMatchObject({ code: 'session_invalid' });
      const rows = await db.select().from(schema.operatorSession);
      expect(rows).toHaveLength(1);
      expect(rows[0].revokedAt).toBeNull();
    });

    it('answers the refresh of a disabled operator with 401 over HTTP', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const token = await loginToken(app, op);
      await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, op.id));
      const res = await refresh(token).expect(401);
      expect(res.body.code).toBe('session_invalid');
      expect(await db.select().from(schema.operatorSession)).toHaveLength(1);
    });

    it('logout with the renewed token revokes the new session', async () => {
      const op = await seedOperator(db, { email: 'ana@example.com', roles: ['owner'] });
      const fresh = (await refresh(await loginToken(app, op)).expect(200)).body.token as string;
      await http().post('/admin/v1/auth/logout').set('Authorization', `Bearer ${fresh}`).expect(204);
      await http().get('/admin/v1/auth/me').set('Authorization', `Bearer ${fresh}`).expect(401);
      expect((await db.select().from(schema.operatorSession)).filter((r) => r.revokedAt === null)).toHaveLength(0);
    });

    it('rejects a refresh without a token', async () => {
      await http().post('/admin/v1/auth/refresh').expect(401);
    });
  });
});
