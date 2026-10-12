import { PassThrough, Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { resetDb, setupTestDb } from '../../test/db-harness';
import * as schema from '../db/schema';
import { Db } from '../db/database.module';
import { runBootstrapOwner } from './bootstrap-owner';
import { verifyPassword } from './password';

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

describe('bootstrap-owner', () => {
  let pool: Pool;
  let db: Db;

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetDb(db);
  });

  const run = (argv: string[], stdin: string) => {
    const out = sink();
    const err = sink();
    return runBootstrapOwner({ argv, db, stdin: piped(stdin), stdout: out.stream, stderr: err.stream }).then((code) => ({
      code,
      out: out.text(),
      err: err.text(),
    }));
  };

  it('creates the first owner from a piped password and prints an otpauth URI', async () => {
    const r = await run(['--email', 'vlasnik@example.com', '--name', 'Vlasnik'], 'prva-lozinka-12345\n');
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/otpauth:\/\/totp\/Centralni%20admin:vlasnik%40example\.com\?secret=[A-Z2-7]{32}/);
    expect(r.out).not.toContain('prva-lozinka-12345');

    const [op] = await db.select().from(schema.operator).where(eq(schema.operator.email, 'vlasnik@example.com'));
    expect(op.displayName).toBe('Vlasnik');
    expect(await verifyPassword('prva-lozinka-12345', op.passwordHash)).toBe(true);
    expect(r.out).toContain(`secret=${op.totpSecret}`);
    const { rows } = await db.execute<{ key: string }>(
      (await import('drizzle-orm')).sql`SELECT r.key FROM operator_role orl JOIN role r ON r.id = orl.role_id WHERE orl.operator_id = ${op.id}`,
    );
    expect(rows.map((x) => x.key)).toEqual(['owner']);
  });

  it('refuses when any operator already exists, writing nothing', async () => {
    await run(['--email', 'a@example.com', '--name', 'A'], 'prva-lozinka-12345\n');
    const r = await run(['--email', 'b@example.com', '--name', 'B'], 'druga-lozinka-12345\n');
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/već postoji/i);
    expect(await db.select().from(schema.operator)).toHaveLength(1);
  });

  it('two concurrent bootstraps create exactly one owner', async () => {
    const results = await Promise.all([
      run(['--email', 'a@example.com', '--name', 'A'], 'prva-lozinka-12345\n'),
      run(['--email', 'b@example.com', '--name', 'B'], 'druga-lozinka-12345\n'),
    ]);
    expect(results.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(await db.select().from(schema.operator)).toHaveLength(1);
  });

  it.each([
    ['missing --email', ['--name', 'A'], 'prva-lozinka-12345\n'],
    ['missing --name', ['--email', 'a@example.com'], 'prva-lozinka-12345\n'],
    ['bad email', ['--email', 'nema-at', '--name', 'A'], 'prva-lozinka-12345\n'],
    ['empty stdin', ['--email', 'a@example.com', '--name', 'A'], ''],
    ['short password', ['--email', 'a@example.com', '--name', 'A'], 'kratka\n'],
  ])('exits 1 and creates nothing: %s', async (_n, argv, stdin) => {
    const r = await run(argv, stdin);
    expect(r.code).toBe(1);
    expect(await db.select().from(schema.operator)).toHaveLength(0);
  });

  it('strips the trailing CRLF of a piped password', async () => {
    await run(['--email', 'a@example.com', '--name', 'A'], 'prva-lozinka-12345\r\n');
    const [op] = await db.select().from(schema.operator);
    expect(await verifyPassword('prva-lozinka-12345', op.passwordHash)).toBe(true);
  });
});
