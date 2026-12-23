import { INestApplication } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { createTestApp, loginToken, nonLoginAudit, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';

describe('GET /admin/v1/audit (e2e)', () => {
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

  async function login(roles: string[], email = 'op@example.com') {
    const op = await seedOperator(db, { email, roles });
    return { op, token: await loginToken(app, op) };
  }

  async function seedEvents(n: number, over: Partial<typeof schema.auditEvent.$inferInsert> = {}) {
    const actorId = randomUUID();
    // Distinct created_at so ordering by time is observable.
    const rows = Array.from({ length: n }, (_, i) => ({
      actorType: 'operator',
      actorId,
      action: 'client.update',
      entityType: 'client',
      entityId: 'c-1',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)),
      after: { n: i },
      ...over,
    }));
    await db.insert(schema.auditEvent).values(rows);
  }
  const get = (token: string, qs = '') => http().get(`/admin/v1/audit${qs}`).set('Authorization', `Bearer ${token}`);

  it('without a token -> 401', async () => {
    await http().get('/admin/v1/audit').expect(401);
  });

  it('an operator lacking audit.read -> 403 (a role with the permission revoked)', async () => {
    const { token, op } = await login(['readonly']);
    // Revoke the permission from the role so the 403 path is real, not assumed.
    await db.execute(
      sql`DELETE FROM role_permission WHERE role_id = (SELECT id FROM role WHERE key = 'readonly') AND permission_id = (SELECT id FROM permission WHERE key = 'audit.read')`,
    );
    try {
      const res = await get(token).expect(403);
      expect(op.id).toBeTruthy();
      expect(res.body.code).toBeDefined();
    } finally {
      await db.execute(
        sql`INSERT INTO role_permission (role_id, permission_id) SELECT r.id, p.id FROM role r, permission p WHERE r.key = 'readonly' AND p.key = 'audit.read'`,
      );
    }
  });

  it('returns newest first and defaults to 50 rows', async () => {
    // Logged in first: the login's own audit row is then older than every seeded event.
    const { token } = await login(['readonly']);
    await seedEvents(60);
    const res = await get(token).expect(200);
    expect(res.body.items).toHaveLength(50);
    expect(res.body.items[0].after).toEqual({ n: 59 });
    expect(res.body.items[49].after).toEqual({ n: 10 });
    expect(typeof res.body.nextCursor).toBe("string");
  });

  it("the last page has nextCursor null (exactly one page of rows is not a next page)", async () => {
    await seedEvents(3);
    const { token } = await login(["readonly"]);
    const res = await get(token, "?limit=3&entityType=client").expect(200);
    expect(res.body.items).toHaveLength(3);
    expect(res.body.nextCursor).toBeNull();
  });

  it("pages through 7 rows in 3 pages of 3, every row exactly once, newest first", async () => {
    await seedEvents(7);
    const { token } = await login(["readonly"]);
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: { body: { items: { after: { n: number } }[]; nextCursor: string | null } } = await get(token, "?limit=3&entityType=client" + (cursor ? "&cursor=" + cursor : "")).expect(200);
      pages++;
      seen.push(...res.body.items.map((i: { after: { n: number } }) => i.after.n));
      cursor = res.body.nextCursor;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0]);
  });

  it("pages stay exact for events sharing one created_at (the cursor is seq, not time)", async () => {
    await db.transaction(async (tx) => {
      for (let i = 0; i < 7; i++) {
        await tx.insert(schema.auditEvent).values({ actorType: "system", action: "client.update", entityType: "client", entityId: "c-1", after: { n: i } });
      }
    });
    const { token } = await login(["readonly"]);
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: { body: { items: { after: { n: number } }[]; nextCursor: string | null } } = await get(token, "?limit=3&entityType=client" + (cursor ? "&cursor=" + cursor : "")).expect(200);
      pages++;
      seen.push(...res.body.items.map((i: { after: { n: number } }) => i.after.n));
      cursor = res.body.nextCursor;
    } while (cursor && pages < 10);
    expect(seen).toEqual([6, 5, 4, 3, 2, 1, 0]);
  });

  it("paging keeps the entity filters", async () => {
    await seedEvents(4, { entityType: "client", entityId: "c-1" });
    await seedEvents(4, { entityType: "plan", entityId: "p-1" });
    const { token } = await login(["readonly"]);
    const first = await get(token, "?entityType=client&limit=3").expect(200);
    const second = await get(token, "?entityType=client&limit=3&cursor=" + first.body.nextCursor).expect(200);
    expect(first.body.items).toHaveLength(3);
    expect(second.body.items).toHaveLength(1);
    expect(second.body.nextCursor).toBeNull();
    expect(second.body.items[0].entityType).toBe("client");
  });

  it("a malformed cursor -> 400 validation_error", async () => {
    const { token } = await login(["readonly"]);
    const forged = Buffer.from(JSON.stringify({ seq: "1; drop" }), "utf8").toString("base64url");
    for (const bad of ["not-a-cursor", forged, Buffer.from("{}").toString("base64url")]) {
      const res = await get(token, "?cursor=" + bad).expect(400);
      expect(res.body.code).toBe("validation_error");
    }
  });

  it('events written in one transaction come back in reverse insert order', async () => {
    await db.transaction(async (tx) => {
      // Same transaction => identical created_at; only seq can order them.
      // Many rows so a uuid-order fallback would not pass by luck.
      for (let i = 0; i < 12; i++) {
        await tx.insert(schema.auditEvent).values({
          actorType: 'system',
          action: 'client.update',
          entityType: 'client',
          entityId: 'c-1',
          after: { n: i },
        });
      }
    });
    const { token } = await login(['readonly']);
    const res = await get(token, '?entityType=client').expect(200);
    expect(res.body.items.map((i: { after: { n: number } }) => i.after.n)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  });

  it('limit=500 returns at most 200 rows', async () => {
    await seedEvents(230);
    const { token } = await login(['readonly']);
    const res = await get(token, '?limit=500').expect(200);
    expect(res.body.items).toHaveLength(200);
  });

  it('limit=3 returns 3; limit=0, limit=abc and limit=1.5 -> 400', async () => {
    await seedEvents(5);
    const { token } = await login(['readonly']);
    expect((await get(token, '?limit=3').expect(200)).body.items).toHaveLength(3);
    for (const bad of ['0', 'abc', '1.5', '-2']) {
      const res = await get(token, `?limit=${bad}`).expect(400);
      expect(res.body.code).toBe('validation_error');
    }
  });

  it('filters by entityType and entityId, and rejects entityId alone', async () => {
    await seedEvents(2, { entityType: 'client', entityId: 'c-1' });
    await seedEvents(3, { entityType: 'client', entityId: 'c-2' });
    await seedEvents(4, { entityType: 'plan', entityId: 'c-1' });
    const { token } = await login(['readonly']);
    expect((await get(token, '?entityType=client').expect(200)).body.items).toHaveLength(5);
    expect((await get(token, '?entityType=client&entityId=c-2').expect(200)).body.items).toHaveLength(3);
    expect((await get(token, '?entityType=plan&entityId=c-1').expect(200)).body.items).toHaveLength(4);
    expect((await get(token, '?entityType=plan&entityId=nope').expect(200)).body.items).toHaveLength(0);
    const res = await get(token, '?entityId=c-1').expect(400);
    expect(res.body.code).toBe('validation_error');
  });

  it('item shape exposes who, what, when and before/after', async () => {
    await seedEvents(1, { ip: '10.1.2.3', before: { a: 1 } });
    const { token } = await login(['readonly']);
    const [item] = (await get(token, '?entityType=client').expect(200)).body.items;
    expect(item).toMatchObject({
      actorType: 'operator',
      action: 'client.update',
      entityType: 'client',
      entityId: 'c-1',
      before: { a: 1 },
      after: { n: 0 },
      ip: '10.1.2.3',
    });
    expect(item.id).toBeDefined();
    expect(item.createdAt).toBe('2026-01-01T00:00:00.000Z');
  });
});

describe('operator mutations are audited (e2e)', () => {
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

  const SECRET_KEYS = ['password_hash', 'passwordHash', 'totp_secret', 'totpSecret', 'totp_last_step', 'totpLastStep'];
  const containsSecretKey = (v: unknown): boolean =>
    Array.isArray(v)
      ? v.some(containsSecretKey)
      : v !== null && typeof v === 'object'
        ? Object.entries(v).some(([k, x]) => SECRET_KEYS.includes(k) || containsSecretKey(x))
        : false;

  it('create and patch each write one operator.* audit row with actor and ip, and no secrets', async () => {
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    const created = await http()
      .post('/admin/v1/operators')
      .set('Authorization', `Bearer ${token}`)
      .set('X-TOTP', await totpFor(op.totpSecret))
      .send({ email: 'nova@example.com', name: 'Nova', password: 'privremena-lozinka-2', roles: ['finance'] })
      .expect(201);
    await http()
      .patch(`/admin/v1/operators/${created.body.id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-TOTP', await totpFor(op.totpSecret))
      .send({ roles: ['sales'], status: 'disabled' })
      .expect(200);

    // The owner's login wrote its own operator.login row; this test is about the two changes.
    const rows = await nonLoginAudit(db);
    const byAction = Object.fromEntries(rows.map((r) => [r.action, r]));
    expect(rows).toHaveLength(2);
    expect(byAction['operator.create']).toMatchObject({
      actorType: 'operator',
      actorId: op.id,
      entityType: 'operator',
      entityId: created.body.id,
      before: null,
      after: { email: 'nova@example.com', name: 'Nova', status: 'active', roles: ['finance'] },
    });
    expect(byAction['operator.update']).toMatchObject({
      actorId: op.id,
      entityId: created.body.id,
      before: { status: 'active', roles: ['finance'] },
      after: { status: 'disabled', roles: ['sales'] },
    });
    expect(byAction['operator.create'].ip).toBeTruthy();
    for (const r of rows) {
      expect(containsSecretKey(r.before)).toBe(false);
      expect(containsSecretKey(r.after)).toBe(false);
      const text = JSON.stringify([r.before, r.after]);
      expect(text).not.toContain('privremena-lozinka-2');
      expect(text).not.toContain('$argon2');
    }
  });

  it('a refused change (last owner) leaves no audit row', async () => {
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    await http()
      .patch(`/admin/v1/operators/${op.id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-TOTP', await totpFor(op.totpSecret))
      .send({ roles: ['sales'] })
      .expect(409);
    expect(await nonLoginAudit(db)).toHaveLength(0);
  });
});
