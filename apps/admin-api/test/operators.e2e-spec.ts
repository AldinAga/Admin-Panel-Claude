import { INestApplication } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { OperatorsService } from '../src/operators/operators.service';
import { verifyPassword } from '../src/operators/password';
import { generateTotp } from '../src/operators/totp';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

describe('operator management (e2e)', () => {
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

  async function owner(email = 'owner@example.com') {
    const op = await seedOperator(db, { email, roles: ['owner'] });
    const token = await loginToken(app, op);
    return { op, token };
  }
  const create = (token: string, totp: string | undefined, body: object) => {
    const req = http().post('/admin/v1/operators').set('Authorization', `Bearer ${token}`);
    if (totp !== undefined) req.set('X-TOTP', totp);
    return req.send(body);
  };
  const patch = (token: string, totp: string | undefined, id: string, body: object) => {
    const req = http().patch(`/admin/v1/operators/${id}`).set('Authorization', `Bearer ${token}`);
    if (totp !== undefined) req.set('X-TOTP', totp);
    return req.send(body);
  };
  const newOp = { email: 'nova@example.com', name: 'Nova', password: 'privremena-lozinka-2', roles: ['finance'] };

  describe('fresh TOTP', () => {
    it('POST without X-TOTP -> 401 totp_required and nothing is created', async () => {
      const { token } = await owner();
      const res = await create(token, undefined, newOp).expect(401);
      expect(res.body.code).toBe('totp_required');
      expect(await db.select().from(schema.operator).where(eq(schema.operator.email, newOp.email))).toHaveLength(0);
    });

    it('POST with a wrong code -> 401 totp_required', async () => {
      const { op, token } = await owner();
      const good = await totpFor(op.totpSecret);
      // A code from far in the past is wrong whatever the clock does.
      const stale = generateTotp(op.totpSecret, new Date(Date.now() - 10 * 60_000));
      expect(stale).not.toBe(good);
      const res = await create(token, stale, newOp).expect(401);
      expect(res.body.code).toBe('totp_required');
      await create(token, '12ab56', newOp).expect(401);
    });

    it("rejects another operator's valid code", async () => {
      const { token } = await owner();
      const other = await seedOperator(db, { email: 'other@example.com', roles: ['readonly'] });
      const res = await create(token, generateTotp(other.totpSecret, new Date()), newOp).expect(401);
      expect(res.body.code).toBe('totp_required');
    });

    it('POST with the right code -> 201', async () => {
      const { op, token } = await owner();
      await create(token, await totpFor(op.totpSecret), newOp).expect(201);
    });

    it('PATCH also needs a fresh code', async () => {
      const { token } = await owner();
      const target = await seedOperator(db, { email: 'sales@example.com', roles: ['sales'] });
      const res = await patch(token, undefined, target.id, { status: 'disabled' }).expect(401);
      expect(res.body.code).toBe('totp_required');
      const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
      expect(row.status).toBe('active');
    });
  });

  describe('fresh TOTP is single-use', () => {
    it('the same code twice on POST -> second is 401 totp_required, nothing created', async () => {
      const { op, token } = await owner();
      const code = await totpFor(op.totpSecret);
      await create(token, code, newOp).expect(201);
      const res = await create(token, code, { ...newOp, email: 'druga@example.com' }).expect(401);
      expect(res.body.code).toBe('totp_required');
      expect(await db.select().from(schema.operator).where(eq(schema.operator.email, 'druga@example.com'))).toHaveLength(0);
    });

    it('the code that just logged the operator in cannot also authorise a change', async () => {
      const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
      const code = generateTotp(op.totpSecret, new Date());
      const login = await request(app.getHttpServer())
        .post('/admin/v1/auth/login')
        .send({ email: op.email, password: op.password, totp: code })
        .expect(200);
      const res = await create(login.body.token, code, newOp).expect(401);
      expect(res.body.code).toBe('totp_required');
    });

    it('a code from an older step is refused once a newer step was used', async () => {
      const { op, token } = await owner();
      const older = generateTotp(op.totpSecret, new Date(Date.now() - 30_000));
      const newer = generateTotp(op.totpSecret, new Date());
      expect(older).not.toBe(newer);
      await db.update(schema.operator).set({ totpLastStep: null }).where(eq(schema.operator.id, op.id));
      await create(token, newer, newOp).expect(201);
      await create(token, older, { ...newOp, email: 'druga@example.com' }).expect(401);
    });
  });

  describe('create', () => {
    it('returns the otpauth URI once, hashes the password, assigns roles', async () => {
      const { op, token } = await owner();
      const res = await create(token, await totpFor(op.totpSecret), newOp).expect(201);
      expect(res.body).toMatchObject({ email: newOp.email, name: 'Nova', status: 'active', roles: ['finance'] });
      expect(res.body.otpauthUri).toMatch(
        /^otpauth:\/\/totp\/Centralni%20admin:nova%40example\.com\?secret=[A-Z2-7]{32}&issuer=Centralni%20admin/,
      );
      expect(JSON.stringify(res.body)).not.toContain(newOp.password);
      expect(JSON.stringify(res.body)).not.toContain('scrypt$');

      const [row] = await db.select().from(schema.operator).where(eq(schema.operator.email, newOp.email));
      expect(row.passwordHash).not.toContain(newOp.password);
      expect(await verifyPassword(newOp.password, row.passwordHash)).toBe(true);
      expect(res.body.otpauthUri).toContain(`secret=${row.totpSecret}`);

      // The new operator can really log in with the password and the TOTP secret from the URI.
      await http()
        .post('/admin/v1/auth/login')
        .send({ email: newOp.email, password: newOp.password, totp: generateTotp(row.totpSecret!, new Date()) })
        .expect(200);
    });

    it('409 email_taken for a duplicate email (case-insensitive)', async () => {
      const { op, token } = await owner();
      await create(token, await totpFor(op.totpSecret), newOp).expect(201);
      const res = await create(token, await totpFor(op.totpSecret), { ...newOp, email: 'NOVA@example.com' }).expect(409);
      expect(res.body.code).toBe('email_taken');
    });

    it.each([
      ['missing email', { name: 'N', password: 'privremena-lozinka-2', roles: ['sales'] }],
      ['bad email', { email: 'nema-at', name: 'N', password: 'privremena-lozinka-2', roles: ['sales'] }],
      ['empty name', { email: 'a@b.rs', name: ' ', password: 'privremena-lozinka-2', roles: ['sales'] }],
      ['short password', { email: 'a@b.rs', name: 'N', password: 'kratka', roles: ['sales'] }],
      ['no roles', { email: 'a@b.rs', name: 'N', password: 'privremena-lozinka-2', roles: [] }],
      ['unknown role', { email: 'a@b.rs', name: 'N', password: 'privremena-lozinka-2', roles: ['god'] }],
      ['roles not array', { email: 'a@b.rs', name: 'N', password: 'privremena-lozinka-2', roles: 'sales' }],
    ])('400 validation_error: %s, nothing written', async (_n, body) => {
      const { op, token } = await owner();
      const res = await create(token, await totpFor(op.totpSecret), body).expect(400);
      expect(res.body.code).toBe('validation_error');
      expect(await db.select().from(schema.operator)).toHaveLength(1);
    });
  });

  describe('patch', () => {
    it('replaces roles and sets status', async () => {
      const { op, token } = await owner();
      const target = await seedOperator(db, { email: 'sales@example.com', roles: ['sales'] });
      const res = await patch(token, await totpFor(op.totpSecret), target.id, { roles: ['support', 'finance'], status: 'disabled' }).expect(200);
      expect(res.body).toMatchObject({ id: target.id, status: 'disabled' });
      expect([...res.body.roles].sort()).toEqual(['finance', 'support']);
      const links = await db.select().from(schema.operatorRole).where(eq(schema.operatorRole.operatorId, target.id));
      expect(links).toHaveLength(2);
    });

    it('PATCH with passwordHash and POST with an unknown field -> 422 unknown_field; nothing changes', async () => {
      const { op, token } = await owner();
      const target = await seedOperator(db, { email: 'victim@example.com', roles: ['finance'] });
      const [before] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
      const res = await patch(token, await totpFor(op.totpSecret), target.id, { passwordHash: 'x', roles: ['support'] }).expect(422);
      expect(res.body).toEqual({ code: 'unknown_field', message: 'Nepoznato polje: passwordHash.' });
      const [after] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
      expect(after.passwordHash).toBe(before.passwordHash);
      expect(await db.select().from(schema.auditEvent)).toHaveLength(0);
      const created = await create(token, await totpFor(op.totpSecret), { ...newOp, status: 'disabled' }).expect(422);
      expect(created.body.code).toBe('unknown_field');
      expect(await db.select().from(schema.operator).where(eq(schema.operator.email, newOp.email))).toHaveLength(0);
    });

    it('a patch that changes nothing writes no audit row', async () => {
      const { op, token } = await owner();
      const target = await seedOperator(db, { email: 'same@example.com', roles: ['finance'] });
      await patch(token, await totpFor(op.totpSecret), target.id, { roles: ['finance'], status: 'active' }).expect(200);
      expect(await db.select().from(schema.auditEvent)).toHaveLength(0);
      // Control: a real change does write one, so the zero above is not vacuous.
      await patch(token, await totpFor(op.totpSecret), target.id, { roles: ['support'] }).expect(200);
      expect(await db.select().from(schema.auditEvent)).toHaveLength(1);
    });

    it('404 for an unknown operator, 400 for an empty or invalid patch', async () => {
      const { op, token } = await owner();
      const missing = '00000000-0000-4000-8000-000000000000';
      expect((await patch(token, await totpFor(op.totpSecret), missing, { status: 'disabled' }).expect(404)).body.code).toBe('operator_not_found');
      expect((await patch(token, await totpFor(op.totpSecret), 'not-a-uuid', { status: 'disabled' }).expect(404)).body.code).toBe('operator_not_found');
      await patch(token, await totpFor(op.totpSecret), op.id, {}).expect(400);
      await patch(token, await totpFor(op.totpSecret), op.id, { status: 'banned' }).expect(400);
      await patch(token, await totpFor(op.totpSecret), op.id, { roles: ['god'] }).expect(400);
    });

    it('disabling revokes every session: re-enabling does not revive an old token', async () => {
      const { op, token } = await owner();
      const target = await seedOperator(db, { email: 'sales@example.com', roles: ['sales'] });
      const old = await loginToken(app, target);
      await request(app.getHttpServer()).get('/admin/v1/auth/me').set('Authorization', `Bearer ${old}`).expect(200);

      await patch(token, await totpFor(op.totpSecret), target.id, { status: 'disabled' }).expect(200);
      await request(app.getHttpServer()).get('/admin/v1/auth/me').set('Authorization', `Bearer ${old}`).expect(401);
      await patch(token, await totpFor(op.totpSecret), target.id, { status: 'active' }).expect(200);

      const res = await request(app.getHttpServer()).get('/admin/v1/auth/me').set('Authorization', `Bearer ${old}`).expect(401);
      expect(res.body.code).toBe('session_invalid');
      const sessions = await db.select().from(schema.operatorSession).where(eq(schema.operatorSession.operatorId, target.id));
      expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
      // A fresh login after re-enabling works.
      await loginToken(app, target);
    });

    it('409 last_owner when the only owner drops their own owner role; roles unchanged', async () => {
      const { op, token } = await owner();
      const res = await patch(token, await totpFor(op.totpSecret), op.id, { roles: ['sales'] }).expect(409);
      expect(res.body.code).toBe('last_owner');
      const links = await db.select().from(schema.operatorRole).where(eq(schema.operatorRole.operatorId, op.id));
      expect(links).toHaveLength(1);
    });

    it('409 last_owner when the only owner is disabled', async () => {
      const { op, token } = await owner();
      const res = await patch(token, await totpFor(op.totpSecret), op.id, { status: 'disabled' }).expect(409);
      expect(res.body.code).toBe('last_owner');
      const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, op.id));
      expect(row.status).toBe('active');
    });

    it('a disabled owner does not count: the last ACTIVE owner is protected', async () => {
      const { op, token } = await owner();
      await seedOperator(db, { email: 'old@example.com', roles: ['owner'], status: 'disabled' });
      await patch(token, await totpFor(op.totpSecret), op.id, { roles: ['sales'] }).expect(409);
    });

    it('allows an owner to step down when another active owner exists', async () => {
      const { op, token } = await owner();
      await seedOperator(db, { email: 'second@example.com', roles: ['owner'] });
      await patch(token, await totpFor(op.totpSecret), op.id, { roles: ['sales'] }).expect(200);
    });

    it('two owners demoting each other concurrently cannot leave zero owners', async () => {
      // Calls the service directly: through HTTP the loser is usually stopped
      // earlier by the guard (its role was already removed), which would hide
      // the race this test exists for. Repeated because a single attempt can
      // serialise by luck; without the owner-role lock a few rounds are enough
      // to leave zero owners.
      const service = app.get(OperatorsService, { strict: false });
      const [ownerRole] = await db.select().from(schema.role).where(eq(schema.role.key, 'owner'));
      for (let round = 0; round < 25; round++) {
        await resetDb(db);
        const ids: string[] = [];
        for (const email of ['a@example.com', 'b@example.com']) {
          const [op] = await db
            .insert(schema.operator)
            .values({ email, displayName: email, passwordHash: 'x', totpSecret: 'AAAAAAAAAAAAAAAA' })
            .returning({ id: schema.operator.id });
          await db.insert(schema.operatorRole).values({ operatorId: op.id, roleId: ownerRole.id });
          ids.push(op.id);
        }
        const results = await Promise.allSettled([
          service.patch(ids[1], { roles: ['readonly'] }, { id: ids[0] }),
          service.patch(ids[0], { roles: ['readonly'] }, { id: ids[1] }),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
        const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        expect(rejected.reason).toMatchObject({ code: 'last_owner', status: 409 });
        const { rows } = await db.execute<{ n: number }>(
          sql`SELECT count(*)::int AS n FROM operator_role WHERE role_id = ${ownerRole.id}`,
        );
        expect(rows[0].n).toBe(1);
      }
    }, 60_000);
  });
});
