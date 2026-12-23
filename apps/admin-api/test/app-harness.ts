import { INestApplication, ModuleMetadata } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { eq, notLike } from 'drizzle-orm';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { DB, Db, PG_POOL } from '../src/db/database.module';
import * as schema from '../src/db/schema';
import { getOptionsToken } from '@nestjs/throttler';
import { ActivationThrottlerGuard } from '../src/installations/activation-throttle';
import { CrashReportThrottlerGuard, HostedThrottlerGuard, InstallationThrottlerGuard, KeysThrottlerGuard, PublisherThrottlerGuard } from '../src/common/rate-limit';
import { LoginThrottlerGuard, loginThrottlers, ThrottleLimits } from '../src/operators/login-throttle';
import { hashPassword } from '../src/operators/password';
import { generateTotp, newTotpSecret } from '../src/operators/totp';
import { BILLING_CONFIG } from '../src/billing/billing-tokens';
import { BillingConfig, parseBillingConfig } from '../src/config';
import { BILLING_ENV } from './billing-fixtures';
import { resetDb, setupTestDb } from './db-harness';

export interface TestApp {
  app: INestApplication;
  db: Db;
}

// Builds the real AppModule against the test database by swapping the two DB
// providers for the harness pool. The module's PoolCloser then ends that pool
// on app.close(), so callers must not end it themselves.
// By default the login throttle is switched off: most specs log in dozens of
// times from one IP. A spec that tests the throttle passes `throttle` to run
// the real guard with these limits against a fresh in-memory counter.
export async function createTestApp(
  extra: ModuleMetadata['imports'] = [],
  opts: { throttle?: ThrottleLimits; trustProxy?: number | string[]; trustCf?: boolean; billing?: Partial<BillingConfig> } = {},
): Promise<TestApp> {
  const { pool, db } = await setupTestDb();
  let builder = Test.createTestingModule({ imports: [AppModule, ...(extra ?? [])] })
    .overrideProvider(PG_POOL)
    .useValue(pool)
    .overrideProvider(DB)
    .useValue(db)
    // Billing settings never come from the test machine's environment; `billing` overrides single fields
    // (e.g. seller: null, or VAT 0) for a lane test.
    .overrideProvider(BILLING_CONFIG)
    .useValue(Object.freeze({ ...parseBillingConfig(BILLING_ENV), ...opts.billing }));
  builder = opts.throttle
    ? builder.overrideProvider(getOptionsToken()).useValue(loginThrottlers(opts.throttle))
    : builder.overrideGuard(LoginThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(ActivationThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(InstallationThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(KeysThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(HostedThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(PublisherThrottlerGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(CrashReportThrottlerGuard)
        .useValue({ canActivate: () => true });
  const mod = await builder.compile();
  const app = mod.createNestApplication<NestExpressApplication>({ rawBody: true });
  configureApp(app, opts.trustProxy ?? false, opts.trustCf ?? false);
  await app.init();
  // Listen once so supertest never owns the server: with no listener it starts one per request and closes it when
  // that request ends, so concurrent requests race (TypeError: reading 'address'). app.close() in afterAll stops it.
  await app.listen(0);
  await resetDb(db);
  harnessDb = db;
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

let harnessDb: Db | undefined;

// Returns the current code AND clears the operator's replay marker first.
// Codes are single-use now, but a spec routinely logs in and then makes a
// fresh-TOTP call inside the same 30 s step; specs that test replay itself
// call generateTotp directly instead.
export async function totpFor(secret: string): Promise<string> {
  await harnessDb!.update(schema.operator).set({ totpLastStep: null }).where(eq(schema.operator.totpSecret, secret));
  return generateTotp(secret, new Date());
}

// Every login writes an operator.login row (and a refused one operator.login_failed), so a spec that counts the
// audit rows of the changes it makes reads the trail through this instead of the whole table.
export const nonLoginAudit = (db: Db) =>
  db.select().from(schema.auditEvent).where(notLike(schema.auditEvent.action, 'operator.login%')).orderBy(schema.auditEvent.seq);

export async function loginToken(
  app: INestApplication,
  op: { email: string; totpSecret: string; password: string },
): Promise<string> {
  const res = await request(app.getHttpServer())
    .post('/admin/v1/auth/login')
    .send({ email: op.email, password: op.password, totp: await totpFor(op.totpSecret) })
    .expect(200);
  return res.body.token as string;
}
