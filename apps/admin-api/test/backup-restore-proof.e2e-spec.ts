import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import {
  acceptKeySet,
  EMPTY_MEMORY,
  evaluateLicense,
  type KeySet,
  type LicenseEnvelope,
  type SignedKeySet,
} from '@platform/licensing';
import { AuditService } from '../src/audit/audit.service';
import { DomainError } from '../src/common/errors';
import { Db, withTransaction } from '../src/db/database.module';
import { migrate } from '../src/db/migrate';
import { createPool } from '../src/db/pool';
import * as schema from '../src/db/schema';
import { KeyStore } from '../src/keys/key-store';
import { KeysService } from '../src/keys/keys.service';
import { issueLicense } from '../src/licenses/license-issuer';
import { activatedInstallation } from './installation-fixtures';
import { resetDb, setupTestDb, testDatabaseUrl } from './db-harness';
import { pickPgTools, type PgTools } from './pg-tools';

// End-to-end proof of the backup claim: a licence signed BEFORE the backup, and the key set, still verify
// AFTER a restore from the backup artefacts alone, and the restored keys can sign again.
//
// What this reproduces of infra/production/backup/backup.sh (read from it, not guessed):
//  - the keys directory is archived as `tar` of a directory literally named `keys` (docker cp <c>:<KEYS_PATH> -),
//    so members are `keys/<key_id>.pem` (lib.sh keys_member_re) and modes travel in the archive;
//  - the database is a full dump restored into an empty database (pg_dump -Fc / pg_restore). pg_dump needs a client
//    on the runner, so the always-on variant copies the rows the licence depends on at SQL level (json round trip).
//    The pg_dump variant runs when pg_dump/pg_restore of the SERVER's major version exist (PATH, then
//    /usr/lib/postgresql/<major>/bin); otherwise it logs one SKIPPED line, or fails with REQUIRE_PG_DUMP=1.
// Not covered here: age encryption (infra/production/backup/test.sh, with a fake age), Drive upload, the NAS.
//
// Everything is generated at test time in temp dirs and thrown away; no key in the repo.

const actor = { id: '00000000-0000-4000-8000-000000000001', ip: '10.0.0.1' };
// Tables an issued licence and its verification depend on, parents first.
const TABLES = [
  'client',
  'product',
  'product_module',
  'product_limit_type',
  'plan',
  'subscription',
  'installation',
  'signing_key',
  'key_set',
  'license',
] as const;
// Same pattern as keys_member_re in infra/production/backup/lib.sh for KEYS_PATH=.../keys
const memberRe = (keyId: string) => new RegExp(`^(\\./)?keys/${keyId}\\.pem$`);
const UNAVAILABLE = 'signing_key_unavailable';

function run(cmd: string, args: string[], opts: { cwd?: string; input?: Buffer } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (c: Buffer) => out.push(c));
    p.stderr.on('data', (c: Buffer) => err.push(c));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}: ${Buffer.concat(err).toString()}`)),
    );
    p.stdin.on('error', () => undefined);
    p.stdin.end(opts.input);
  });
}

const urlFor = (name: string) => {
  const u = new URL(testDatabaseUrl());
  u.pathname = `/${name}`;
  return u.toString();
};

async function recreateDb(name: string): Promise<void> {
  if (!name.endsWith('_test')) throw new Error(`refusing scratch database ${name}`);
  const admin = new Pool({ connectionString: urlFor('postgres'), max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
}

async function dropDb(name: string): Promise<void> {
  const admin = new Pool({ connectionString: urlFor('postgres'), max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

type RowDump = Record<(typeof TABLES)[number], string>;

async function dumpRows(pool: Pool): Promise<RowDump> {
  const out = {} as RowDump;
  for (const t of TABLES) {
    out[t] = (await pool.query(`SELECT coalesce(json_agg(x), '[]'::json)::text AS j FROM "${t}" x`)).rows[0].j as string;
  }
  return out;
}

async function loadRows(pool: Pool, dump: RowDump, skip: readonly string[] = []): Promise<void> {
  for (const t of TABLES) {
    if (skip.includes(t)) continue;
    await pool.query(`INSERT INTO "${t}" SELECT * FROM json_populate_recordset(null::"${t}", $1::json)`, [dump[t]]);
  }
}

describe('backup and restore: a licence signed before the backup verifies after the restore (proof)', () => {
  let pool: Pool;
  let db: Db;
  const toClean: string[] = [];
  const scratchDbs: string[] = [];
  const openPools: Pool[] = [];
  let stem: string;

  // Snapshot taken before the backup, from the live system.
  let keyA: string;
  let keyB: string;
  let inst1: string;
  let inst2: string;
  let root: KeySet;
  let trustedBefore: KeySet;
  let licencesBefore: { id: string; installationId: string; revision: number; keyId: string; envelope: LicenseEnvelope }[];
  let countsBefore: Record<string, number>;
  let modesBefore: Record<string, number>;
  // The backup artefacts: the keys tar stream and the database dump.
  let archive: Buffer;
  let listing: string[];
  let rowDump: RowDump;
  let pgDumpFile: string | null = null;
  let pgTools: PgTools | null = null;
  let pgDumpProblem: string | null = null;

  const mkTmp = async (prefix: string) => {
    const d = await mkdtemp(join(tmpdir(), prefix));
    toClean.push(d);
    return d;
  };
  const keysAt = (d: Db, dir: string) => new KeysService(d, new AuditService(), new KeyStore(() => dir));
  const countOf = async (p: Pool, t: string) => Number((await p.query(`SELECT count(*) AS n FROM "${t}"`)).rows[0].n);
  const evalAt = (envelope: unknown, installationId: string, keySet: KeySet) =>
    evaluateLicense({ envelope, installationId, keySet, memory: EMPTY_MEMORY, now: new Date() });

  async function trustedFrom(d: Db, from: KeySet): Promise<KeySet> {
    const rows = await d.select().from(schema.keySet).orderBy(schema.keySet.issuedAt);
    let t = from;
    for (const r of rows) {
      const env = r.envelope as SignedKeySet;
      if (Date.parse(env.payload.issued_at) <= Date.parse(t.issued_at)) continue;
      const a = acceptKeySet(env, t);
      if (!a.ok) throw new Error(`restored key set refused: ${a.reason}`);
      t = a.keySet;
    }
    return t;
  }

  // tar -x semantics: a fresh parent dir (the parent of KEYS_PATH), keys/ appears inside it.
  async function extract(): Promise<string> {
    const parent = await mkTmp('restored-keys-');
    await run('tar', ['-xpf', '-'], { cwd: parent, input: archive });
    return parent;
  }

  async function restoreViaSql(name: string, skip: readonly string[] = []): Promise<{ pool: Pool; db: Db }> {
    scratchDbs.push(name);
    await recreateDb(name);
    const p = createPool(urlFor(name));
    openPools.push(p);
    await migrate(p);
    await loadRows(p, rowDump, skip);
    return { pool: p, db: drizzle(p, { schema }) };
  }

  const ROLLBACK = new Error('rollback');
  // Issues inside a transaction that is always rolled back, so a probe leaves the database untouched.
  async function probeIssue(d: Db, keys: KeysService, installationId: string) {
    let envelope: LicenseEnvelope | undefined;
    try {
      await withTransaction(d, async (tx) => {
        envelope = (await issueLicense(tx, installationId, keys)).envelope;
        throw ROLLBACK;
      });
    } catch (e) {
      if (e !== ROLLBACK) throw e;
    }
    return envelope!;
  }
  async function expectCode(p: Promise<unknown>, code: string) {
    const e = await p.then(
      () => null,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(DomainError);
    expect((e as DomainError).code).toBe(code);
  }

  beforeAll(async () => {
    ({ pool, db } = await setupTestDb());
    await resetDb(db);
    stem = new URL(testDatabaseUrl()).pathname.slice(1).replace(/_test$/, '');

    // --- the live system: two key generations, licences signed by each ---
    const origParent = await mkTmp('live-keys-');
    const origDir = join(origParent, 'keys'); // the directory must be named `keys`, as in the container
    const keys = keysAt(db, origDir);
    keyA = (await keys.rotate(actor)).newKeyId;
    inst1 = (await activatedInstallation(db, keys)).installationId; // revision 1, signed by A
    keyB = (await keys.rotate(actor)).newKeyId;
    inst2 = (await activatedInstallation(db, keys)).installationId; // revision 1, signed by B
    await withTransaction(db, (tx) => issueLicense(tx, inst1, keys)); // inst1 revision 2, signed by B

    const sets = (await db.select().from(schema.keySet).orderBy(schema.keySet.issuedAt)).map((r) => r.envelope as SignedKeySet);
    root = { issued_at: sets[0].payload.issued_at, keys: sets[0].payload.keys }; // what a product pins
    trustedBefore = await trustedFrom(db, root);
    licencesBefore = (await db.select().from(schema.license).orderBy(schema.license.installationId, schema.license.revision)).map((r) => ({
      id: r.id,
      installationId: r.installationId,
      revision: r.revision,
      keyId: r.keyId,
      envelope: r.envelope as LicenseEnvelope,
    }));
    countsBefore = {};
    for (const t of TABLES) countsBefore[t] = await countOf(pool, t);
    modesBefore = {};
    for (const id of [keyA, keyB]) modesBefore[id] = (await stat(join(origDir, `${id}.pem`))).mode & 0o777;

    // --- backup: keys as a tar stream, database as rows (and as a pg_dump file when the tools work) ---
    archive = await run('tar', ['-cf', '-', 'keys'], { cwd: origParent });
    listing = (await run('tar', ['-tf', '-'], { input: archive })).toString().split(/\r?\n/).filter(Boolean);
    rowDump = await dumpRows(pool);
    // Client and server must share a major version (pg 17 client against a 16 server writes SQL 16 rejects).
    const serverMajor = Math.floor(Number((await pool.query('SHOW server_version_num')).rows[0].server_version_num) / 10000);
    const picked = pickPgTools(serverMajor, (bin) => {
      try {
        return execFileSync(bin, ['--version'], { stdio: 'pipe' }).toString();
      } catch {
        return null;
      }
    });
    pgTools = picked.tools;
    if (!pgTools) pgDumpProblem = picked.message;
    else {
      // The tools match the server, so a failure here is a real failure of the dump, not a skip.
      pgDumpFile = join(await mkTmp('pgdump-'), 'admin.dump');
      execFileSync(pgTools.dump, ['--format=custom', '--no-owner', '--no-privileges', '--file', pgDumpFile, testDatabaseUrl()], { stdio: 'pipe' });
    }

    // --- disaster: the live database is emptied and the live keys directory is gone ---
    await resetDb(db);
    await rm(origParent, { recursive: true, force: true });
  }, 120_000);

  afterAll(async () => {
    for (const p of openPools) await p.end().catch(() => undefined);
    for (const n of scratchDbs) await dropDb(n).catch(() => undefined);
    await pool.end();
    for (const d of toClean) await rm(d, { recursive: true, force: true });
  }, 60_000);

  it('the backup artefacts are what backup.sh archives: keys/<key_id>.pem for every signing_key row, the live system is really gone', async () => {
    const ids = [keyA, keyB].sort();
    for (const id of ids) expect(listing.filter((l) => memberRe(id).test(l))).toHaveLength(1);
    // The same rows the dump holds, and nothing left behind in the live database.
    expect(JSON.parse(rowDump.signing_key).map((r: { key_id: string }) => r.key_id).sort()).toEqual(ids);
    expect(JSON.parse(rowDump.license)).toHaveLength(licencesBefore.length);
    expect(licencesBefore.length).toBe(3);
    expect(new Set(licencesBefore.map((l) => l.keyId))).toEqual(new Set([keyA, keyB]));
    expect(await countOf(pool, 'signing_key')).toBe(0);
    expect(await countOf(pool, 'license')).toBe(0);
    expect(await countOf(pool, 'key_set')).toBe(0);
  });

  describe('mutants: a restore that is missing something must fail (SQL-level restore, fresh extraction each time)', () => {
    let restored: { pool: Pool; db: Db };
    let activeKey: string;
    beforeAll(async () => {
      restored = await restoreViaSql(`${stem}_rpmut_test`);
      const probe = keysAt(restored.db, '/nonexistent');
      activeKey = (await probe.listKeys()).keys.find((k) => k.status === 'active')!.keyId;
    }, 60_000);

    it('control: an untouched extraction signs (so the failures below are caused by the mutation)', async () => {
      const dir = join(await extract(), 'keys');
      const env = await probeIssue(restored.db, keysAt(restored.db, dir), inst2);
      expect(env.key_id).toBe(activeKey);
      expect(activeKey).toBe(keyB);
    });

    it('missing active key file: signing fails with signing_key_unavailable', async () => {
      const dir = join(await extract(), 'keys');
      await rm(join(dir, `${activeKey}.pem`));
      await expectCode(probeIssue(restored.db, keysAt(restored.db, dir), inst2), UNAVAILABLE);
    });

    it('empty keys directory: signing fails', async () => {
      const dir = join(await extract(), 'keys');
      for (const f of await readdir(dir)) await rm(join(dir, f), { recursive: true, force: true });
      await expectCode(probeIssue(restored.db, keysAt(restored.db, dir), inst2), UNAVAILABLE);
    });

    it('no keys directory at all: signing fails', async () => {
      const dir = join(await mkTmp('no-keys-'), 'keys');
      await expectCode(probeIssue(restored.db, keysAt(restored.db, dir), inst2), UNAVAILABLE);
    });

    it('zero-byte key file: signing fails', async () => {
      const dir = join(await extract(), 'keys');
      await writeFile(join(dir, `${activeKey}.pem`), '');
      await expectCode(probeIssue(restored.db, keysAt(restored.db, dir), inst2), UNAVAILABLE);
    });

    it('a valid but wrong key under the active key_id (stale or swapped archive): signing fails', async () => {
      const dir = join(await extract(), 'keys');
      await writeFile(join(dir, `${activeKey}.pem`), await readFile(join(dir, `${keyA}.pem`)));
      await expectCode(probeIssue(restored.db, keysAt(restored.db, dir), inst2), UNAVAILABLE);
    });

    it('rotation with the active key file missing fails and writes no new key row or key set', async () => {
      const dir = join(await extract(), 'keys');
      await rm(join(dir, `${activeKey}.pem`));
      const before = [await countOf(restored.pool, 'signing_key'), await countOf(restored.pool, 'key_set')];
      await expectCode(keysAt(restored.db, dir).rotate(actor), UNAVAILABLE);
      expect([await countOf(restored.pool, 'signing_key'), await countOf(restored.pool, 'key_set')]).toEqual(before);
    });

    it('database restored without key_set: the key set cannot be served and nothing can be verified', async () => {
      const partial = await restoreViaSql(`${stem}_rpmut2_test`, ['key_set']);
      const dir = join(await extract(), 'keys');
      await expectCode(keysAt(partial.db, dir).latestKeySet(), 'no_key_set');
      // control: the full restore does have one
      await expect(keysAt(restored.db, dir).latestKeySet()).resolves.toBeDefined();
    });
  });

  // The whole claim, run once per restore method.
  async function proveRestore(restoredPool: Pool, restoredDb: Db) {
    const parent = await extract();
    const dir = join(parent, 'keys');
    const keys = keysAt(restoredDb, dir);

    // 1. rows are back, byte for byte where it matters
    for (const t of TABLES) expect(await countOf(restoredPool, t)).toBe(countsBefore[t]);
    const rows = await restoredDb.select().from(schema.license).orderBy(schema.license.installationId, schema.license.revision);
    expect(rows.map((r) => ({ id: r.id, installationId: r.installationId, revision: r.revision, keyId: r.keyId, envelope: r.envelope }))).toEqual(licencesBefore);

    // 2. file layout and modes survived the tar round trip
    for (const id of [keyA, keyB]) {
      const mode = (await stat(join(dir, `${id}.pem`))).mode & 0o777;
      expect(mode).toBe(modesBefore[id]);
      if (process.platform !== 'win32') expect(mode).toBe(0o600);
    }

    // 3. the key set chain from the pin taken BEFORE the backup, walked over the RESTORED rows, is the one that was trusted before
    const trusted = await trustedFrom(restoredDb, root);
    expect(trusted).toEqual(trustedBefore);
    expect(trusted.keys.map((k) => k.key_id).sort()).toEqual([keyA, keyB].sort());

    // 4. every licence signed before the backup (by A and by B), read from the restored table, verifies
    for (const l of rows) expect(evalAt(l.envelope, l.installationId, trusted).state).toBe('VALID');

    // 5. the restored key signs a NEW licence that chains (next revision) and verifies
    const { revision, envelope } = await withTransaction(restoredDb, (tx) => issueLicense(tx, inst1, keys));
    expect(revision).toBe(3);
    expect(envelope.key_id).toBe(keyB);
    expect(evalAt(envelope, inst1, trusted).state).toBe('VALID');

    // 6. a rotation with the restored keys: the new key set is signed by the restored B and accepted by a gateway that trusted the old set
    const { newKeyId } = await keys.rotate(actor);
    const latest = await keys.latestKeySet();
    expect(latest.key_id).toBe(keyB);
    const accepted = acceptKeySet(latest, trusted);
    if (!accepted.ok) throw new Error(`gateway refused the post-restore key set: ${accepted.reason}`);
    expect(accepted.keySet.keys.map((k) => k.key_id)).toContain(newKeyId);
    const fresh = await withTransaction(restoredDb, (tx) => issueLicense(tx, inst2, keys));
    expect(fresh.envelope.key_id).toBe(newKeyId);
    expect(fresh.revision).toBe(2);
    expect(evalAt(fresh.envelope, inst2, accepted.keySet).state).toBe('VALID');
    // and the licences from before the backup still verify under the extended set
    for (const l of licencesBefore) expect(evalAt(l.envelope, l.installationId, accepted.keySet).state).toBe('VALID');
  }

  it('SQL-level restore (rows into an empty migrated database) + tar-restored keys: old licences and key set verify, new ones sign and chain', async () => {
    const r = await restoreViaSql(`${stem}_rpsql_test`);
    await proveRestore(r.pool, r.db);
  }, 60_000);

  it('pg_dump / pg_restore of the whole database + tar-restored keys: same proof', async () => {
    if (!pgDumpFile || !pgTools) {
      if (process.env.REQUIRE_PG_DUMP === '1') throw new Error(`pg_dump variant required but not runnable: ${pgDumpProblem}`);
      // One visible line in the CI log; the SQL-level variant above still ran.
      console.warn(`pg_dump variant SKIPPED (REQUIRE_PG_DUMP=1 makes this a failure): ${pgDumpProblem}`);
      return;
    }
    const name = `${stem}_rppg_test`;
    scratchDbs.push(name);
    await recreateDb(name);
    execFileSync(pgTools.restore, ['--no-owner', '--no-privileges', '--exit-on-error', '--dbname', urlFor(name), pgDumpFile], { stdio: 'pipe' });
    const p = createPool(urlFor(name));
    openPools.push(p);
    await proveRestore(p, drizzle(p, { schema }));
  }, 90_000);
});
