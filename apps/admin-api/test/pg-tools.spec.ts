import { majorOf, pickPgTools } from './pg-tools';

const out = (major: number) => `(PostgreSQL) ${major}.2 (Debian ${major}.2-1.pgdg120+1)`;
// Fake machine: bin name -> version output; anything else cannot run.
const machine = (m: Record<string, string>) => (bin: string) => m[bin] ?? null;

describe('pickPgTools (client/server major match)', () => {
  it('parses the major from real-looking --version output, and rejects junk', () => {
    expect(majorOf(`pg_dump ${out(17)}`)).toBe(17);
    expect(majorOf(`pg_restore ${out(9)}`)).toBe(9);
    expect(majorOf('garbage')).toBeNull();
    expect(majorOf(null)).toBeNull();
  });

  it('16 client, 16 server: uses the PATH tools', () => {
    const r = pickPgTools(16, machine({ pg_dump: `pg_dump ${out(16)}`, pg_restore: `pg_restore ${out(16)}` }));
    expect(r.tools).toEqual({ dump: 'pg_dump', restore: 'pg_restore' });
  });

  it('17 client, 16 server, no 16 tools installed: no tools and a one-line message with both versions', () => {
    const r = pickPgTools(16, machine({ pg_dump: `pg_dump ${out(17)}`, pg_restore: `pg_restore ${out(17)}` }));
    expect(r.tools).toBeNull();
    expect(r.message).toContain('server major 16');
    expect(r.message).toContain('pg_dump=17');
    expect(r.message).not.toContain('\n');
  });

  it('17 client on PATH, 16 tools in the versioned directory: uses the versioned ones', () => {
    const dir = '/usr/lib/postgresql/16/bin';
    const r = pickPgTools(
      16,
      machine({
        pg_dump: `pg_dump ${out(17)}`,
        pg_restore: `pg_restore ${out(17)}`,
        [`${dir}/pg_dump`]: `pg_dump ${out(16)}`,
        [`${dir}/pg_restore`]: `pg_restore ${out(16)}`,
      }),
    );
    expect(r.tools).toEqual({ dump: `${dir}/pg_dump`, restore: `${dir}/pg_restore` });
  });

  it('dump matches but restore does not: the pair is rejected', () => {
    const r = pickPgTools(16, machine({ pg_dump: `pg_dump ${out(16)}`, pg_restore: `pg_restore ${out(17)}` }));
    expect(r.tools).toBeNull();
  });

  it('a client older than the server is rejected too', () => {
    const r = pickPgTools(16, machine({ pg_dump: `pg_dump ${out(14)}`, pg_restore: `pg_restore ${out(14)}` }));
    expect(r.tools).toBeNull();
  });

  it('no client at all: no tools', () => {
    expect(pickPgTools(16, machine({})).tools).toBeNull();
  });
});
