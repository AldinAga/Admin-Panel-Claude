import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { migrate } from '../src/db/migrate';
import { createPool } from '../src/db/pool';
import * as schema from '../src/db/schema';
import type { Db } from '../src/db/database.module';

const DEFAULT_URL = 'postgres://postgres:postgres@localhost:5432/admin_panel_test';

export interface TestDb {
  pool: Pool;
  db: Db;
}

function readEnvTestUrl(): string | undefined {
  for (const file of [join(__dirname, '..', '.env.test'), join(__dirname, '..', '..', '..', '.env.test')]) {
    if (!existsSync(file)) continue;
    const line = readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='));
    if (line) return line.slice('DATABASE_URL='.length).trim().replace(/^(["'])(.*)\1$/, '$2');
  }
  return undefined;
}

export function testDatabaseUrl(): string {
  // An explicit environment variable wins over the file, as with every other tool.
  return process.env.DATABASE_URL ?? readEnvTestUrl() ?? DEFAULT_URL;
}

// Destructive helpers call this first: the server's own answer to which
// database this connection is on, not anything parsed from a URL.
export async function assertTestDatabase(pool: Pool): Promise<void> {
  const { rows } = await pool.query('SELECT current_database() AS name');
  if (!String(rows[0].name).endsWith('_test')) {
    throw new Error(`Refusing destructive test helper on database "${rows[0].name}": name must end in _test`);
  }
}

// Creates the test database if missing (CREATE DATABASE needs a connection to
// another database, hence the "postgres" maintenance DB), applies migrations,
// and returns a pool plus a Drizzle instance. Refuses any database whose name
// does not end in _test because resetDb truncates everything.
export async function setupTestDb(): Promise<TestDb> {
  const url = new URL(testDatabaseUrl());
  const dbName = decodeURIComponent(url.pathname.slice(1));
  if (!dbName.endsWith('_test')) {
    throw new Error(`Refusing to use database "${dbName}" for tests: its name must end in _test`);
  }
  const admin = new URL(url.toString());
  admin.pathname = '/postgres';
  const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
  try {
    const exists = await adminPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
    if (exists.rowCount === 0) {
      // Identifier cannot be a bind parameter; the name was checked above and is quoted.
      await adminPool.query(`CREATE DATABASE "${dbName.replace(/"/g, '""')}"`);
    }
  } finally {
    await adminPool.end();
  }
  const pool = createPool(url.toString());
  try {
    // The URL check above is bypassable (e.g. a ?database= override), so ask the server.
    await assertTestDatabase(pool);
    await migrate(pool);
  } catch (err) {
    await pool.end();
    throw err;
  }
  return { pool, db: drizzle(pool, { schema }) };
}

// Drops and recreates the public schema so a test can watch a migration run
// from nothing. Only ever aimed at the _test database (see setupTestDb).
export async function rebuildSchema(pool: Pool): Promise<void> {
  await assertTestDatabase(pool);
  await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
}

// Truncates every table except schema_migrations and the seeded reference data
// (role, permission, role_permission). The seed is migration-owned: wiping it
// would force every test to re-insert it and a forgotten re-insert would
// surface as a confusing authorization failure. Nothing references those three
// from a table we truncate in the other direction, so CASCADE never reaches them.
export async function resetDb(db: Db): Promise<void> {
  const name = (await db.execute<{ name: string }>(sql`SELECT current_database() AS name`)).rows[0].name;
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing resetDb on database "${name}": name must end in _test`);
  }
  const keep = ['schema_migrations', 'role', 'permission', 'role_permission'];
  const { rows } = await db.execute<{ tablename: string }>(
    sql`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  const tables = rows.map((r) => r.tablename).filter((t) => !keep.includes(t));
  if (tables.length === 0) return;
  const list = tables.map((t) => `"${t}"`).join(', ');
  await db.execute(sql.raw(`TRUNCATE ${list} RESTART IDENTITY CASCADE`));
}
