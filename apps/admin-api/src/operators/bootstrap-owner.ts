import 'reflect-metadata';
import type { Readable, Writable } from 'node:stream';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { Db, withTransaction } from '../db/database.module';
import * as schema from '../db/schema';
import { hashPassword } from './password';
import { MIN_PASSWORD_LENGTH } from './operators.service';
import { newTotpSecret, otpauthUri } from './totp';

// Arbitrary constant; serialises concurrent bootstraps on one advisory lock.
export const BOOTSTRAP_LOCK_KEY = 7_301_001;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface BootstrapDeps {
  argv: string[];
  db: Db;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
}

function parseArgs(argv: string[]): { email?: string; name?: string } {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eqIdx = a.indexOf('=');
    const key = (eqIdx > 0 ? a.slice(0, eqIdx) : a).replace(/^--/, '');
    if (!a.startsWith('--') || !['email', 'name'].includes(key)) continue;
    out[key] = eqIdx > 0 ? a.slice(eqIdx + 1) : (argv[++i] ?? '');
  }
  return out;
}

// On a TTY the password is read in raw mode and never echoed; otherwise the
// first line of the piped input is used (that is how the tests supply it).
export async function readPassword(stdin: Readable, stdout: Writable): Promise<string> {
  const tty = stdin as Readable & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
  if (tty.isTTY && typeof tty.setRawMode === 'function') {
    stdout.write('Lozinka (ne prikazuje se): ');
    tty.setRawMode(true);
    tty.resume();
    return new Promise((resolve, reject) => {
      let value = '';
      const onData = (chunk: Buffer) => {
        for (const ch of chunk.toString('utf8')) {
          if (ch === '\r' || ch === '\n' || ch === '\u0004') {
            cleanup();
            stdout.write('\n');
            return resolve(value);
          }
          if (ch === '\u0003') {
            cleanup();
            return reject(new Error('Prekinuto.'));
          }
          if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
          else value += ch;
        }
      };
      const cleanup = () => {
        tty.setRawMode!(false);
        tty.pause();
        tty.off('data', onData);
      };
      tty.on('data', onData);
    });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0];
}

export async function runBootstrapOwner(deps: BootstrapDeps): Promise<number> {
  const { db, stdout, stderr } = deps;
  const fail = (msg: string): number => {
    stderr.write(`Greška: ${msg}\n`);
    return 1;
  };

  const { email: rawEmail, name: rawName } = parseArgs(deps.argv);
  const email = (rawEmail ?? '').trim();
  const name = (rawName ?? '').trim();
  if (!EMAIL.test(email) || email.length > 254) return fail('--email je obavezan i mora biti ispravna adresa.');
  if (!name) return fail('--name je obavezan.');

  let password: string;
  try {
    password = await readPassword(deps.stdin, stdout);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
    return fail(`lozinka mora imati najmanje ${MIN_PASSWORD_LENGTH} karaktera.`);
  }

  const passwordHash = await hashPassword(password);
  const totpSecret = newTotpSecret();
  const created = await withTransaction(db, async (tx) => {
    // The count is read only after the lock is held, so two simultaneous runs
    // cannot both see an empty table.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BOOTSTRAP_LOCK_KEY})`);
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(schema.operator);
    if (n > 0) return false;
    const [owner] = await tx.select({ id: schema.role.id }).from(schema.role).where(eq(schema.role.key, 'owner'));
    if (!owner) throw new Error('Uloga "owner" ne postoji: migracije nisu primenjene.');
    const [op] = await tx
      .insert(schema.operator)
      .values({ email, displayName: name, passwordHash, totpSecret })
      .returning({ id: schema.operator.id });
    await tx.insert(schema.operatorRole).values({ operatorId: op.id, roleId: owner.id });
    return true;
  });
  if (!created) return fail('operater već postoji; prvi vlasnik se pravi samo na praznoj bazi.');

  stdout.write(`Vlasnik ${email} je napravljen.\n`);
  stdout.write('Dodajte ovaj TOTP nalog u aplikaciju za autentifikaciju (prikazuje se samo jednom):\n');
  stdout.write(`${otpauthUri(totpSecret, email)}\n`);
  return 0;
}

async function main(): Promise<void> {
  // Only DATABASE_URL: loadConfig would also demand unrelated settings
  // (signing keys dir) that a one-off bootstrap has no use for.
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL nije podešen.');
  const pool = new Pool({ connectionString: databaseUrl });
  try {
    const code = await runBootstrapOwner({
      argv: process.argv.slice(2),
      db: drizzle(pool, { schema }),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    process.exitCode = code;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`Greška: ${(err as Error).message}\n`);
    process.exit(1);
  });
}
