import { randomBytes } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { eq, isNull } from 'drizzle-orm';
import { Pool } from 'pg';
import { resetDb, setupTestDb } from '../../test/db-harness';
import * as schema from '../db/schema';
import { Db } from '../db/database.module';
import { AuditService } from '../audit/audit.service';
import { LoginAuditService } from './login-audit';
import { hashPassword } from './password';
import * as passwordModule from './password';
import { runResetTotp } from './reset-totp';
import { SessionsService } from './sessions.service';
import { generateTotp, newTotpSecret } from './totp';

function sink(): { stream: Writable; text: () => string } {
  let buf = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buf += chunk.toString();
      cb();
    },
  });
  return { stream, text: () => buf };
}

function piped(text: string): PassThrough {
  const s = new PassThrough();
  s.end(text);
  return s;
}

describe('reset-totp', () => {
  let pool: Pool;
  let db: Db;
  // Random per run: a fixed literal here is what a secret scanner is meant to flag.
  const PASSWORD = randomBytes(12).toString('hex');
  const OLD_SECRET = newTotpSecret();

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  async function seedOperator(email: string) {
    const [op] = await db
      .insert(schema.operator)
      .values({
        email,
        displayName: email,
        passwordHash: await hashPassword(PASSWORD),
        totpSecret: OLD_SECRET,
        totpLastStep: 123,
        totpFailCount: 3,
        totpFailWindowStart: new Date(),
        totpLockedUntil: new Date(Date.now() + 600_000),
      })
      .returning();
    const future = new Date(Date.now() + 3_600_000);
    await db.insert(schema.operatorSession).values({ operatorId: op.id, tokenHash: Buffer.from(`s-${email}`), expiresAt: future, absoluteExpiresAt: future });
    await db.insert(schema.apiKey).values({ operatorId: op.id, name: 'k', keyHash: Buffer.from(`k-${email}`), keyPrefix: 'mk_abcd', scope: ['read'], expiresAt: future });
    return op;
  }

  const run = (argv: string[], stdin: string) => {
    const out = sink();
    const err = sink();
    return runResetTotp({ argv, db, stdin: piped(stdin), stdout: out.stream, stderr: err.stream }).then((code) => ({ code, out: out.text(), err: err.text() }));
  };

  it('replaces the secret, clears the lock and replay marker, revokes sessions and keys of that operator only, audits it, prints a new otpauth URI', async () => {
    const target = await seedOperator('a@example.com');
    const other = await seedOperator('b@example.com');

    const r = await run(['--email', 'a@example.com'], `${PASSWORD}\n`);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(PASSWORD);
    expect(r.out).not.toContain(OLD_SECRET);

    const [after] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(after.totpSecret).toMatch(/^[A-Z2-7]{32}$/);
    expect(after.totpSecret).not.toBe(OLD_SECRET);
    expect(r.out).toContain(`secret=${after.totpSecret}`);
    expect(after).toMatchObject({ totpLastStep: null, totpFailCount: 0, totpFailWindowStart: null, totpLockedUntil: null });
    expect(target.totpFailWindowStart).not.toBeNull();
    expect(target.totpLockedUntil).not.toBeNull();

    const liveSessions = await db.select().from(schema.operatorSession).where(isNull(schema.operatorSession.revokedAt));
    expect(liveSessions.map((s) => s.operatorId)).toEqual([other.id]);
    const liveKeys = await db.select().from(schema.apiKey).where(isNull(schema.apiKey.revokedAt));
    expect(liveKeys.map((k) => k.operatorId)).toEqual([other.id]);
    const [untouched] = await db.select().from(schema.operator).where(eq(schema.operator.id, other.id));
    expect(untouched.totpSecret).toBe(OLD_SECRET);

    const events = (await db.select().from(schema.auditEvent)).filter((e) => e.action === 'operator.totp_reset');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actorType: 'system', actorId: null, entityType: 'operator', entityId: target.id });
    expect(events[0].after).toEqual({ via: 'cli', revokedSessions: 1, revokedApiKeys: 1 });
    expect(JSON.stringify(events[0])).not.toContain(after.totpSecret!);
  });

  const REFUSAL = /operater ne postoji, nije aktivan ili lozinka nije tačna/;
  it.each([
    ['wrong password', ['--email', 'a@example.com'], 'pogresna-lozinka-123\n', REFUSAL],
    ['empty password', ['--email', 'a@example.com'], '', REFUSAL],
    ['unknown email', ['--email', 'nema@example.com'], '__PASSWORD__\n', REFUSAL],
    ['missing --email', [], '__PASSWORD__\n', /--email je obavezan/],
  ])('exits 1 with the expected message and changes nothing: %s', async (_n, argv, stdin, message) => {
    const target = await seedOperator('a@example.com');
    const r = await run(argv, stdin.replace('__PASSWORD__', PASSWORD));
    expect(r.code).toBe(1);
    expect(r.err).toMatch(message);
    expect(r.out).not.toContain('otpauth://');
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(row).toMatchObject({ totpSecret: OLD_SECRET, totpLastStep: 123, totpFailCount: 3 });
    expect(row.totpLockedUntil).not.toBeNull();
    expect(await db.select().from(schema.operatorSession).where(isNull(schema.operatorSession.revokedAt))).toHaveLength(1);
    expect(await db.select().from(schema.apiKey).where(isNull(schema.apiKey.revokedAt))).toHaveLength(1);
    expect((await db.select().from(schema.auditEvent)).filter((e) => e.action === 'operator.totp_reset')).toHaveLength(0);
  });

  it('a failed audit write rolls everything back and prints no database error (it would carry the new secret)', async () => {
    const target = await seedOperator('a@example.com');
    const spy = jest.spyOn(AuditService.prototype, 'record').mockRejectedValueOnce(new Error('insert failed, params: SECRET-IN-PARAMS'));
    try {
      const r = await run(['--email', 'a@example.com'], `${PASSWORD}\n`);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/upis nije uspeo, ništa nije promenjeno/);
      expect(r.err).not.toContain('SECRET-IN-PARAMS');
      expect(r.out).not.toContain('otpauth://');
    } finally {
      spy.mockRestore();
    }
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(row).toMatchObject({ totpSecret: OLD_SECRET, totpLastStep: 123, totpFailCount: 3 });
    expect(await db.select().from(schema.operatorSession).where(isNull(schema.operatorSession.revokedAt))).toHaveLength(1);
    expect(await db.select().from(schema.apiKey).where(isNull(schema.apiKey.revokedAt))).toHaveLength(1);
  });

  it('refuses when the operator is disabled or the password changed between the first read and the lock', async () => {
    const target = await seedOperator('a@example.com');
    // Runs right after the password check, before the transaction takes its lock.
    const changed = await hashPassword(`${PASSWORD}-new`);
    const verify = jest.spyOn(passwordModule, 'verifyPassword').mockImplementationOnce(async () => {
      await db.update(schema.operator).set({ passwordHash: changed }).where(eq(schema.operator.id, target.id));
      return true;
    });
    try {
      const r = await run(['--email', 'a@example.com'], `${PASSWORD}\n`);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(REFUSAL);
    } finally {
      verify.mockRestore();
    }
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(row.totpSecret).toBe(OLD_SECRET);
    expect(await db.select().from(schema.operatorSession).where(isNull(schema.operatorSession.revokedAt))).toHaveLength(1);
  });

  it('a login that read the old secret before the reset committed gets no session (the reset revoked them all)', async () => {
    const target = await seedOperator('a@example.com');
    await db.delete(schema.operatorSession);
    const audit = new AuditService();
    const service = new SessionsService(db, new LoginAuditService(db, audit), audit);
    // Between the login's read and its session insert the reset runs to completion.
    const consume = jest.spyOn(service, 'consumeTotpStep').mockImplementationOnce(async () => {
      expect((await run(['--email', 'a@example.com'], `${PASSWORD}\n`)).code).toBe(0);
      return true;
    });
    try {
      await expect(service.login('a@example.com', PASSWORD, generateTotp(OLD_SECRET))).rejects.toMatchObject({ code: 'invalid_credentials' });
    } finally {
      consume.mockRestore();
    }
    expect(await db.select().from(schema.operatorSession).where(isNull(schema.operatorSession.revokedAt))).toHaveLength(0);
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(row.totpSecret).not.toBe(OLD_SECRET);
  });

  it('refuses an inactive operator with the same message as a wrong password', async () => {
    const target = await seedOperator('a@example.com');
    await db.update(schema.operator).set({ status: 'disabled' }).where(eq(schema.operator.id, target.id));
    const wrong = await run(['--email', 'a@example.com'], 'pogresna-lozinka-123\n');
    const inactive = await run(['--email', 'a@example.com'], `${PASSWORD}\n`);
    expect(inactive.code).toBe(1);
    expect(inactive.err).toBe(wrong.err);
    const [row] = await db.select().from(schema.operator).where(eq(schema.operator.id, target.id));
    expect(row.totpSecret).toBe(OLD_SECRET);
  });
});
