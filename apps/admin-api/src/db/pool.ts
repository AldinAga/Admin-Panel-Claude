import { Pool } from 'pg';

// The only place a Pool is built, so every connection is configured the same.
//
// DateStyle is pinned to ISO because list cursors compare "created_at::text"
// strings: with the server, database or role defaulting to another style the
// textual form changes (day/month order, no "T"/offset), and a cursor produced
// by one connection would no longer order or compare like the rows of another.
// A SET on connect (rather than the `options` startup parameter) also works
// behind poolers that reject unknown startup parameters. The SET is queued
// before the pool hands the connection out, so no query can run without it.
export function createPool(connectionString: string): Pool {
  const pool = new Pool({ connectionString });
  pool.on('connect', (client) => {
    client.query("SET DateStyle = 'ISO'").catch((err: unknown) => {
      // A connection that cannot be pinned must not be used silently.
      client.emit('error', err instanceof Error ? err : new Error(String(err)));
    });
  });
  return pool;
}
