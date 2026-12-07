import { Controller, Get, INestApplication, Module, UseGuards } from '@nestjs/common';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { Db } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { OperatorAuthGuard } from '../src/operators/operator-auth.guard';
import { OperatorsModule } from '../src/operators/operators.module';
import { PermissionKey, RequirePermission } from '../src/operators/permissions';
import { createTestApp, loginToken, seedOperator, totpFor } from './app-harness';
import { resetDb } from './db-harness';
import { seedInstallation, seedSubscription } from './license-fixtures';

// Transcribed from permissions-table.md, deliberately not imported from the
// code under test: if the seed or the guard drifts this table still says what
// the spec demands.
const READ = ['client.read', 'subscription.read', 'installation.read', 'product.read', 'plan.read', 'audit.read'];
const SALES_WRITE = ['client.write', 'subscription.write', 'installation.create'];
const TABLE: Record<string, string[]> = {
  owner: [...READ, ...SALES_WRITE, 'installation.revoke', 'release.target', 'invoice.write', 'product.write', 'plan.write', 'service_token.manage', 'key.rotate', 'operator.manage', 'outbox.manage'],
  sales: [...READ, ...SALES_WRITE],
  support: [...READ, 'installation.revoke', 'release.target'],
  finance: [...READ, 'invoice.write'],
  readonly: [...READ],
};
const ALL_PERMISSIONS = TABLE.owner;
const ROLES = Object.keys(TABLE);

// One representative route per permission. Later tasks add their real
// endpoints; this probe proves the guard enforces the whole matrix now.
function probeFor(key: string) {
  @Controller(`probe/${key}`)
  @UseGuards(OperatorAuthGuard)
  class Probe {
    @Get()
    @RequirePermission(key as PermissionKey)
    get(): { ok: true } {
      return { ok: true };
    }
  }
  return Probe;
}

@Controller('probe-undecorated')
@UseGuards(OperatorAuthGuard)
class UndecoratedProbe {
  @Get()
  get(): { ok: true } {
    return { ok: true };
  }
}

@Module({ imports: [OperatorsModule], controllers: [...ALL_PERMISSIONS.map(probeFor), UndecoratedProbe] })
class ProbeModule {}

describe('permissions (e2e)', () => {
  let app: INestApplication;
  let db: Db;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    ({ app, db } = await createTestApp([ProbeModule]));
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  it('the migration seed grants exactly the documented matrix', async () => {
    const { rows } = await db.execute<{ role: string; permission: string }>(
      sql`SELECT r.key AS role, p.key AS permission FROM role_permission rp
          JOIN role r ON r.id = rp.role_id JOIN permission p ON p.id = rp.permission_id`,
    );
    const actual = rows.map((r) => `${r.role}:${r.permission}`).sort();
    const expected = ROLES.flatMap((r) => TABLE[r].map((p) => `${r}:${p}`)).sort();
    expect(actual).toEqual(expected);
  });

  const cases = ROLES.flatMap((role) => ALL_PERMISSIONS.map((perm) => [role, perm, TABLE[role].includes(perm)] as const));
  it.each(cases)('%s on %s -> allowed=%s', async (role, perm, allowed) => {
    const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
    const token = await loginToken(app, op);
    const res = await http().get(`/probe/${perm}`).set('Authorization', `Bearer ${token}`);
    if (allowed) {
      expect(res.status).toBe(200);
    } else {
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('forbidden');
    }
  });

  it('denies a route that declares no permission (fails closed), even for an owner', async () => {
    const op = await seedOperator(db, { email: 'owner@example.com', roles: ['owner'] });
    const token = await loginToken(app, op);
    const res = await http().get('/probe-undecorated').set('Authorization', `Bearer ${token}`).expect(403);
    expect(res.body.code).toBe('forbidden');
  });

  it('combines permissions of every role an operator holds', async () => {
    const op = await seedOperator(db, { email: 'both@example.com', roles: ['support', 'sales'] });
    const token = await loginToken(app, op);
    await http().get('/probe/installation.revoke').set('Authorization', `Bearer ${token}`).expect(200);
    await http().get('/probe/client.write').set('Authorization', `Bearer ${token}`).expect(200);
    await http().get('/probe/key.rotate').set('Authorization', `Bearer ${token}`).expect(403);
  });

  describe.each([
    ['client.write', '/admin/v1/clients', { name: 'Kafe Centar' }, schema.client],
    ['product.write', '/admin/v1/products', { key: 'hotel', name: 'Hotelski sistem' }, schema.product],
  ] as const)('POST %s route %s', (perm, path, body, table) => {
    it.each(ROLES)('role %s: allowed only when the matrix grants it, nothing written otherwise', async (role) => {
      const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
      const token = await loginToken(app, op);
      const res = await http().post(path).set('Authorization', `Bearer ${token}`).send(body);
      const rows = await db.select().from(table);
      const audits = await db.select().from(schema.auditEvent);
      if (TABLE[role].includes(perm)) {
        expect(res.status).toBe(201);
        expect(rows).toHaveLength(1);
        expect(audits).toHaveLength(1);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('forbidden');
        expect(rows).toHaveLength(0);
        expect(audits).toHaveLength(0);
      }
    });
  });

  describe('POST /admin/v1/operators', () => {
    const body = {
      email: 'nova@example.com',
      name: 'Nova Osoba',
      password: 'privremena-lozinka-2',
      roles: ['support'],
    };

    it.each(ROLES)('role %s: only owner may create operators, and nothing is written otherwise', async (role) => {
      const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
      const token = await loginToken(app, op);
      const res = await http()
        .post('/admin/v1/operators')
        .set('Authorization', `Bearer ${token}`)
        .set('X-TOTP', await totpFor(op.totpSecret))
        .send(body);
      const rows = await db.select().from(schema.operator).where(eq(schema.operator.email, body.email));
      if (role === 'owner') {
        expect(res.status).toBe(201);
        expect(rows).toHaveLength(1);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('forbidden');
        expect(rows).toHaveLength(0);
      }
    });

    it('answers 403 before totp_required when the role lacks the permission', async () => {
      const op = await seedOperator(db, { email: 'sales@example.com', roles: ['sales'] });
      const token = await loginToken(app, op);
      const res = await http().post('/admin/v1/operators').set('Authorization', `Bearer ${token}`).send(body).expect(403);
      expect(res.body.code).toBe('forbidden');
    });
  });

  describe('service tokens (service_token.manage)', () => {
    it.each(ROLES)('POST role %s: only owner may mint a token, nothing is written otherwise', async (role) => {
      const [product] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
      const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
      const token = await loginToken(app, op);
      const res = await http()
        .post(`/admin/v1/products/${product.id}/service-tokens`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-TOTP', await totpFor(op.totpSecret))
        .send({ role: 'product_publisher', name: 'ci' });
      const rows = await db.select().from(schema.serviceToken);
      const audits = await db.select().from(schema.auditEvent);
      if (TABLE[role].includes('service_token.manage')) {
        expect(res.status).toBe(201);
        expect(rows).toHaveLength(1);
        expect(audits).toHaveLength(1);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('forbidden');
        expect(rows).toHaveLength(0);
        expect(audits).toHaveLength(0);
      }
    });

    it.each(ROLES)('DELETE role %s: only owner may revoke; the token stays active otherwise', async (role) => {
      const [product] = await db.insert(schema.product).values({ key: 'hotel', name: 'Hotel' }).returning();
      const [tok] = await db
        .insert(schema.serviceToken)
        .values({ productId: product.id, role: 'product_publisher', name: 'ci', tokenHash: Buffer.from(role) })
        .returning();
      const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
      const token = await loginToken(app, op);
      const res = await http()
        .delete(`/admin/v1/products/${product.id}/service-tokens/${tok.id}`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-TOTP', await totpFor(op.totpSecret));
      const [after] = await db.select().from(schema.serviceToken);
      if (TABLE[role].includes('service_token.manage')) {
        expect(res.status).toBe(200);
        expect(after.revokedAt).not.toBeNull();
      } else {
        expect(res.status).toBe(403);
        expect(after.revokedAt).toBeNull();
        expect(await db.select().from(schema.auditEvent)).toHaveLength(0);
      }
    });
  });

  describe('installation revoke (installation.revoke)', () => {
    it.each(ROLES)('POST role %s: only owner and support may revoke; otherwise nothing changes', async (role) => {
      const seed = await seedSubscription(db, { now: new Date() });
      const installationId = await seedInstallation(db, seed.subscriptionId);
      const op = await seedOperator(db, { email: `${role}@example.com`, roles: [role] });
      const token = await loginToken(app, op);
      const res = await http()
        .post(`/admin/v1/installations/${installationId}/revoke`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-TOTP', await totpFor(op.totpSecret))
        .send({ reason: 'Test' });
      const [after] = await db.select().from(schema.installation);
      const audits = await db.select().from(schema.auditEvent);
      const outbox = await db.select().from(schema.outboxEvent);
      if (TABLE[role].includes('installation.revoke')) {
        expect(res.status).toBe(200);
        expect(after.status).toBe('revoked');
        expect(audits).toHaveLength(1);
        expect(outbox).toHaveLength(1);
      } else {
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('forbidden');
        expect(after.status).toBe('active');
        expect(audits).toHaveLength(0);
        expect(outbox).toHaveLength(0);
      }
    });
  });
});
