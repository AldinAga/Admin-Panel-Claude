import 'reflect-metadata';
import type { Readable, Writable } from 'node:stream';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { AuditService } from '../audit/audit.service';
import { Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { readPassword } from './bootstrap-owner';
import { verifyPassword } from './password';
import { newTotpSecret, otpauthUri } from './totp';

export interface ResetTotpDeps {
  argv: string[];
  db: Db;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

function emailArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--email') return (argv[i + 1] ?? '').trim();
    if (a.startsWith('--email=')) return a.slice('--email='.length).trim();
  }
  return '';
}

// Recovery for an operator who lost the TOTP device. It runs only inside the
// container (docker exec), so shell access to the host is the first factor and
// the operator's own password, typed on the TTY, is the second. One message for
// "no such operator", "inactive" and "wrong password", so it is not an oracle.
// The old secret, every session and every API key of that operator die in the
// same transaction as the new secret and the audit row.
export async function runResetTotp(deps: ResetTotpDeps): Promise<number> {
  const { db, stdout, stderr } = deps;
  const fail = (msg: string): number => {
    stderr.write(`Greška: ${msg}\n`);
    return 1;
  };
  const email = emailArg(deps.argv);
  if (!email) return fail('--email je obavezan.');

  let password: string;
  try {
    password = await readPassword(deps.stdin, stdout);
  } catch (err) {
    return fail((err as Error).message);
  }
  const refused = () => fail('operater ne postoji, nije aktivan ili lozinka nije tačna.');
  if (password === '' || password.length > 1024) return refused();

  const [op] = await db.select().from(schema.operator).where(eq(schema.operator.email, email));
  // Hash checked even for an unknown email would need a dummy hash; the
  // container shell is already the trust boundary, so a plain early exit is enough.
  if (!op || op.status !== 'active' || !(await verifyPassword(password, op.passwordHash))) return refused();

  const secret = newTotpSecret();
  let counts: { sessions: number; keys: number } | null;
  try {
    counts = await withTransaction(db, async (tx) => {
    // Re-checked under the lock: a disable or a password change that committed
    // after the first read must not be undone by a reset made with the old password.
    const [locked] = await tx
      .select({ status: schema.operator.status, hash: schema.operator.passwordHash })
      .from(schema.operator)
      .where(eq(schema.operator.id, op.id))
      .for('update');
    if (!locked || locked.status !== 'active' || locked.hash !== op.passwordHash) return null;
    await tx
      .update(schema.operator)
      .set({ totpSecret: secret, totpLastStep: null, totpFailCount: 0, totpFailWindowStart: null, totpLockedUntil: null })
      .where(eq(schema.operator.id, op.id));
    const sessions = await tx
      .update(schema.operatorSession)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(schema.operatorSession.operatorId, op.id), isNull(schema.operatorSession.revokedAt)))
      .returning({ id: schema.operatorSession.id });
    const keys = await tx
      .update(schema.apiKey)
      .set({ revokedAt: sql`now()` })
      .where(and(eq(schema.apiKey.operatorId, op.id), isNull(schema.apiKey.revokedAt)))
      .returning({ id: schema.apiKey.id });
    await new AuditService().record(tx, {
      // audit_event allows only operator|system|service, and a non-system actor needs an id;
      // the CLI has none, so it is a system event that says where it came from.
      actorType: 'system',
      actorId: null,
      action: 'operator.totp_reset',
      entityType: 'operator',
      entityId: op.id,
      before: null,
      after: { via: 'cli', revokedSessions: sessions.length, revokedApiKeys: keys.length },
    });
    return { sessions: sessions.length, keys: keys.length };
    });
  } catch {
    // Not the error itself: a drizzle error carries the query parameters, and one of them is the new secret.
    return fail('upis nije uspeo, ništa nije promenjeno. Pokušajte ponovo.');
  }
  if (!counts) return refused();

  stdout.write(`TOTP operatera ${email} je resetovan; opozvano sesija: ${counts.sessions}, API ključeva: ${counts.keys}.\n`);
  stdout.write('Dodajte ovaj TOTP nalog u aplikaciju za autentifikaciju (prikazuje se samo jednom):\n');
  stdout.write(`${otpauthUri(secret, email)}\n`);
  return 0;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL nije podešen.');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    process.exitCode = await runResetTotp({
      argv: process.argv.slice(2),
      db: drizzle(pool, { schema }),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    // Connection and config errors only; the write itself is handled (and kept generic) above.
    process.stderr.write(`Greška: ${(err as Error).message.split('\n')[0]}\n`);
    process.exit(1);
  });
}
