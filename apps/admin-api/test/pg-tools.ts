// Chooses pg_dump / pg_restore binaries whose MAJOR version equals the server's. A newer client writes SQL the
// server does not know (pg 17 emits `SET transaction_timeout`, rejected by 16) and an older one refuses to dump.
export interface PgTools {
  dump: string;
  restore: string;
}

// "pg_dump (PostgreSQL) 17.2 (Debian 17.2-1.pgdg120+1)" -> 17; anything else -> null.
export function majorOf(versionOutput: string | null): number | null {
  const m = versionOutput ? /\(PostgreSQL\)\s+(\d+)/.exec(versionOutput) : null;
  return m ? Number(m[1]) : null;
}

// versionOf returns a binary's `--version` text, or null when it cannot be run.
// Candidates: the ones on PATH, then Debian/Ubuntu's versioned directory for the server's major.
export function pickPgTools(
  serverMajor: number,
  versionOf: (bin: string) => string | null,
  versionedDir = `/usr/lib/postgresql/${serverMajor}/bin`,
): { tools: PgTools | null; message: string } {
  const candidates: PgTools[] = [
    { dump: 'pg_dump', restore: 'pg_restore' },
    { dump: `${versionedDir}/pg_dump`, restore: `${versionedDir}/pg_restore` },
  ];
  const seen: string[] = [];
  for (const c of candidates) {
    const d = majorOf(versionOf(c.dump));
    const r = majorOf(versionOf(c.restore));
    seen.push(`${c.dump}=${d ?? 'absent'} ${c.restore}=${r ?? 'absent'}`);
    if (d === serverMajor && r === serverMajor) return { tools: c, message: `using ${c.dump} (major ${serverMajor})` };
  }
  return { tools: null, message: `no pg_dump/pg_restore matching server major ${serverMajor}; found ${seen.join('; ')}` };
}
