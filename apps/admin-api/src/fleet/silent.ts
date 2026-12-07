import { SQL, sql } from 'drizzle-orm';

// The one definition of "silent" (D1), shared by the dashboard count, the fleet
// filter and the worker's sweep so the banner and the list it links to agree.
// `alias` is the SQL name of the installation table in the calling query
// (sql`installation` or sql`i`). Only active on-prem installations can be
// silent: hosted ones use a service token and never heartbeat. The reference
// time falls back to the first licence and then to creation, so a fresh
// activation is not silent at once. Time is the database clock.
export function silentPredicate(alias: SQL, minutes: number): SQL {
  return sql`(${alias}.status = 'active' AND ${alias}.kind = 'on_prem'
    AND coalesce(${alias}.last_heartbeat_at,
                 (SELECT min(l.issued_at) FROM license l WHERE l.installation_id = ${alias}.id),
                 ${alias}.created_at) < now() - make_interval(mins => ${minutes}::int))`;
}
