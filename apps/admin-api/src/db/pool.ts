import { Pool } from 'pg';

// The only place a Pool is built, so every connection is configured the same.
//
// DateStyle is pinned to ISO because list cursors compare "created_at::text"
// strings: with the server, database or role defaulting to another style the
// textual form changes (day/month order, no "T"/offset), and a cursor produced
// by one connection would no longer order or compare like the rows of another.
//
// Sent as a startup parameter, so it is in force before the first query on
// every connection. (A SET issued from pool.on('connect') cannot be awaited:
// the first real query then runs while it is still in flight, which pg
// already warns is deprecated.) A pooler in front of the database that rejects
// startup options must be told to ignore this one (pgbouncer:
// ignore_startup_parameters = options).
export function createPool(connectionString: string): Pool {
  return new Pool({ connectionString, options: '-c DateStyle=ISO' });
}
