import { Pool } from 'pg';
import { assertProductionConfig } from '../production-gate';
import { migrate } from './migrate';

// Command-line entry for applying the hand-written migrations (`pnpm migrate`).
// Only DATABASE_URL is read: loadConfig would also demand SIGNING_KEYS_DIR,
// which a database-only step has no use for. Safe to run repeatedly and
// concurrently; migrate() records applied files and serialises on an advisory lock.
async function main(): Promise<void> {
  // The container runs this before main.js; without the gate here a weak database would be migrated before the refusal.
  assertProductionConfig(process.env);
  const url = process.env.DATABASE_URL;
  if (url === undefined || url.trim() === '') {
    throw new Error('Nedostaje promenljiva okruženja DATABASE_URL.');
  }
  const pool = new Pool({ connectionString: url });
  try {
    const applied = await migrate(pool);
    console.log(applied.length === 0 ? 'Baza je već ažurna.' : `Primenjene migracije: ${applied.join(', ')}`);
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
