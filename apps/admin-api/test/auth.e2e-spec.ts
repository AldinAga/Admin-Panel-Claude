import { createHash } from 'node:crypto';
import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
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
});
