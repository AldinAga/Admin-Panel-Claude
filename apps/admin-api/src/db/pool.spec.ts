import { Pool } from 'pg';
import { createPool } from './pool';
import { testDatabaseUrl } from '../../test/db-harness';

// Final-review minor 12: list cursors compare "created_at::text" strings with
// the database's own ordering. That is only stable while every connection
// renders timestamps the same way, whatever DateStyle the server, database or
// role defaults to.
describe('createPool pins DateStyle to ISO on every connection', () => {
  const url = testDatabaseUrl();
  const dbName = decodeURIComponent(new URL(url).pathname.slice(1));
  let admin: Pool;

  beforeAll(async () => {
    const adminUrl = new URL(url);
    adminUrl.pathname = '/postgres';
    admin = new Pool({ connectionString: adminUrl.toString(), max: 1 });
    // The database default is made hostile for the duration of this spec.
    await admin.query(`ALTER DATABASE "${dbName}" SET datestyle TO 'SQL, DMY'`);
  });
  afterAll(async () => {
    try {
      await admin.query(`ALTER DATABASE "${dbName}" RESET datestyle`);
    } finally {
      await admin.end();
    }
  });

  const style = async (pool: Pool) => (await pool.query<{ DateStyle: string }>('SHOW DateStyle')).rows[0].DateStyle;

  it('a plain pool inherits the hostile database default (so the test below proves something)', async () => {
    const plain = new Pool({ connectionString: url, max: 1 });
    try {
      expect(await style(plain)).toBe('SQL, DMY');
    } finally {
      await plain.end();
    }
  });

  it('createPool connections render ISO, on the first query and on every later connection', async () => {
    const pool = createPool(url);
    pool.options.max = 3;
    try {
      // Hold three connections open at once so three distinct clients are created.
      const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
      try {
        for (const c of clients) {
          const { rows } = await c.query<{ DateStyle: string }>('SHOW DateStyle');
          expect(rows[0].DateStyle).toMatch(/^ISO/);
          const ts = (await c.query<{ ts: string }>("SELECT '2030-01-02 03:04:05.678+00'::timestamptz::text AS ts")).rows[0].ts;
          expect(ts).toMatch(/^2030-01-02 \d\d:04:05\.678\+\d\d$/);
        }
      } finally {
        clients.forEach((c) => c.release());
      }
    } finally {
      await pool.end();
    }
  });
});
