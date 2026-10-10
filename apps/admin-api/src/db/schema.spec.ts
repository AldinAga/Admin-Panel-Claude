import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import type { Pool } from 'pg';
import * as schema from './schema';
import { setupTestDb } from '../../test/db-harness';

// information_schema udt_name -> the SQL type name Drizzle reports.
const UDT_TO_DRIZZLE: Record<string, string> = {
  uuid: 'uuid',
  text: 'text',
  timestamptz: 'timestamp with time zone',
  citext: 'citext',
  bytea: 'bytea',
  jsonb: 'jsonb',
  int4: 'integer',
  int8: 'bigint',
  bool: 'boolean',
  _text: 'text[]',
};

describe('drizzle schema vs migrated database', () => {
  let pool: Pool;
  beforeAll(async () => {
    ({ pool } = await setupTestDb());
  });
  afterAll(async () => {
    await pool.end();
  });

  const drizzleTables = (Object.values(schema) as unknown[]).filter((v): v is PgTable => is(v, PgTable));

  it('declares a Drizzle table for every database table and nothing else', async () => {
    const { rows } = await pool.query(
      `select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE' and table_name <> 'schema_migrations'`,
    );
    expect(drizzleTables.map(getTableName).sort()).toEqual(rows.map((r) => r.table_name).sort());
  });

  it('matches column names, types and nullability for every table', async () => {
    const mismatches: string[] = [];
    for (const table of drizzleTables) {
      const name = getTableName(table);
      const { rows } = await pool.query(
        `select column_name, udt_name, is_nullable from information_schema.columns
          where table_schema = 'public' and table_name = $1`,
        [name],
      );
      const db = new Map(rows.map((r) => [r.column_name as string, r]));
      const cols = getTableColumns(table);
      const drizzleNames = Object.values(cols).map((c) => c.name);
      for (const n of db.keys()) if (!drizzleNames.includes(n)) mismatches.push(`${name}.${n} missing in Drizzle`);
      for (const col of Object.values(cols)) {
        const row = db.get(col.name);
        if (!row) {
          mismatches.push(`${name}.${col.name} missing in database`);
          continue;
        }
        const wantType = UDT_TO_DRIZZLE[row.udt_name] ?? row.udt_name;
        const haveType = col.getSQLType() === 'bigserial' ? 'bigint' : col.getSQLType();
        if (wantType !== haveType) mismatches.push(`${name}.${col.name} type db=${wantType} drizzle=${haveType}`);
        if ((row.is_nullable === 'NO') !== col.notNull) {
          mismatches.push(`${name}.${col.name} notNull db=${row.is_nullable === 'NO'} drizzle=${col.notNull}`);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });
});
