import { INestApplication, ModuleMetadata } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { DB, Db, PG_POOL } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { hashPassword } from '../src/operators/password';
import { generateTotp, newTotpSecret } from '../src/operators/totp';
import { resetDb, setupTestDb } from './db-harness';

export interface TestApp {
  app: INestApplication;
  db: Db;
}

// Builds the real AppModule against the test database by swapping the two DB
// providers for the harness pool. The module's PoolCloser then ends that pool
// on app.close(), so callers must not end it themselves.
export async function createTestApp(extra: ModuleMetadata['imports'] = []): Promise<TestApp> {
  const { pool, db } = await setupTestDb();
  const mod = await Test.createTestingModule({ imports: [AppModule, ...(extra ?? [])] })
    .overrideProvider(PG_POOL)
    .useValue(pool)
    .overrideProvider(DB)
    .useValue(db)
    .compile();
  const app = mod.createNestApplication();
  await app.init();
  await resetDb(db);
  return { app, db };
}

export const PASSWORD = 'privremena-lozinka-1';

// Inserts an operator directly (bypassing the API) so a spec can set up any
// state, including ones the API refuses to create.
export async function seedOperator(
  db: Db,
  opts: { email: string; roles: string[]; status?: 'active' | 'disabled'; password?: string; name?: string },
): Promise<{ id: string; email: string; totpSecret: string; password: string }> {
  const totpSecret = newTotpSecret();
  const password = opts.password ?? PASSWORD;
  const [row] = await db
    .insert(schema.operator)
    .values({
      email: opts.email,
      displayName: opts.name ?? opts.email,
      passwordHash: await hashPassword(password),
      totpSecret,
      status: opts.status ?? 'active',
    })
    .returning({ id: schema.operator.id });
  for (const key of opts.roles) {
    const [r] = await db.select({ id: schema.role.id }).from(schema.role).where(eq(schema.role.key, key));
    await db.insert(schema.operatorRole).values({ operatorId: row.id, roleId: r.id });
  }
  return { id: row.id, email: opts.email, totpSecret, password };
}

export function totpFor(secret: string): string {
  return generateTotp(secret, new Date());
}

export async function loginToken(
  app: INestApplication,
  op: { email: string; totpSecret: string; password: string },
): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/admin/v1/auth/login')
    .send({ email: op.email, password: op.password, totp: totpFor(op.totpSecret) })
    .expect(200);
  return res.body.token as string;
}
