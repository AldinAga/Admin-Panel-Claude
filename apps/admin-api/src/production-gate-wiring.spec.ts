import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// production-gate.spec.ts proves the rules; this file proves the gate is actually CALLED, and early enough.
// The entry files cannot be imported in a test (they open a port, a pool, a loop), so the source text is read
// and the order of statements is checked, the way the backup scripts' tests check the order of their steps.
// Each test names its mutant: the edit that must turn it red.

const read = (...parts: string[]): string => readFileSync(join(__dirname, ...parts), 'utf8');

// Comments out of the way, so a commented-out call or a call named in a comment does not count.
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

// Index of the first statement that STARTS a line with `needle` (a regex source), or -1.
const at = (text: string, needle: string): number => text.search(new RegExp(`^\\s*${needle}`, 'm'));

function expectCallBefore(file: string, text: string, call: string, later: string[]): void {
  const c = at(text, call);
  expect({ file, call, found: c >= 0 }).toEqual({ file, call, found: true });
  for (const l of later) {
    const i = text.indexOf(l);
    expect({ file, later: l, present: i >= 0 }).toEqual({ file, later: l, present: true });
    expect({ file, call, before: l, ok: c < i }).toEqual({ file, call, before: l, ok: true });
  }
}

describe('the production gate is wired into every entry point', () => {
  // Mutant: delete `assertProductionConfig(process.env);` from main.ts, move it under loadConfig, or comment it out.
  it('admin-api main.ts calls the gate before the configuration is loaded and before the app is created or listens', () => {
    expectCallBefore('main.ts', code(read('main.ts')), 'assertProductionConfig\\(process\\.env\\);', ['loadConfig(process.env)', 'NestFactory.create', '.listen(']);
  });

  // Mutant: delete the call from migrate-cli.ts. The container runs this BEFORE main.js, so a weak database would be migrated first.
  it('migrate-cli.ts calls the gate before DATABASE_URL is read, the pool is created and migrations run', () => {
    expectCallBefore('migrate-cli.ts', code(read('db', 'migrate-cli.ts')), 'assertProductionConfig\\(process\\.env\\);', ['process.env.DATABASE_URL', 'new Pool(', 'migrate(pool)']);
  });

  // Mutant: delete the call from the worker main(), or move it below loadConfig / createPool.
  it('admin-worker main.ts calls the gate before the configuration is loaded and the database pool is created', () => {
    expectCallBefore('worker main.ts', code(read('..', '..', 'admin-worker', 'src', 'main.ts')), 'assertProductionConfig\\(process\\.env\\);', ['loadConfig(process.env)', 'createPool(', 'tick(']);
  });

  // Mutant: delete the call from the `require.main === module` block of server.js, or move it below the NODE_ENV assignment
  // (server.js forces production there, so a later call would see the forced value and gate a developer's `node server.js`).
  it('admin-web server.js calls the gate first, before NODE_ENV is forced, Next is loaded and the port is opened', () => {
    const text = code(read('..', '..', 'admin-web', 'server.js'));
    const main = text.slice(text.indexOf('require.main === module'));
    expectCallBefore('server.js', main, 'assertProductionWeb\\(process\\.env\\);', ["process.env.NODE_ENV = 'production'", "require('next')", '.listen(']);
  });
});

// The compose files are read as text: no YAML parser is a dependency of any package here (only transitive), and the files
// use merge keys (<<: *app) that the checks below follow by hand. Blocks are cut by indentation.
const compose = (name: string): string => readFileSync(join(__dirname, '..', '..', '..', 'infra', name, 'docker-compose.yml'), 'utf8');

// The lines of the top-level block `key:` (no indent) or the service `key:` (2 spaces) up to the next key of the same level.
function block(text: string, key: string, indent: number): string {
  const lines = text.split('\n');
  const pad = ' '.repeat(indent);
  const start = lines.findIndex((l) => l.startsWith(`${pad}${key}:`) && !l.startsWith(`${pad} `));
  expect({ key, found: start >= 0 }).toEqual({ key, found: true });
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.trim() !== '' && l.search(/\S/) <= indent);
  return rest.slice(0, end < 0 ? undefined : end).join('\n');
}

const pin = (value: string) => new RegExp(`^\\s+ADMIN_DEPLOY_ENV: ${value}(?: #.*)?\\s*$`, 'm');

describe('compose files pin ADMIN_DEPLOY_ENV where the gate reads it', () => {
  // Mutant: delete the `ADMIN_DEPLOY_ENV: production` line under x-app / environment (&app-env), or change its value.
  it('production: the shared app environment carries ADMIN_DEPLOY_ENV: production, inherited by admin-api (merge) and admin-worker (<<: *app)', () => {
    const text = compose('production');
    expect(block(text, 'x-app', 0)).toMatch(pin('production'));
    const api = block(text, 'admin-api', 2);
    expect(api).toMatch(/^\s+<<: \*app\s*$/m);
    expect(api).toMatch(/^\s+<<: \*app-env\s*$/m);
    // admin-api runs migrate-cli.js and main.js from this one service, so the pin covers the migrate step too.
    expect(api).toContain('node dist/db/migrate-cli.js');
    expect(api).not.toMatch(/ADMIN_DEPLOY_ENV/);
    const worker = block(text, 'admin-worker', 2);
    expect(worker).toMatch(/^\s+<<: \*app\s*$/m);
    // Mutant: give the worker its own `environment:` without the merge, and the pin is silently lost.
    expect(worker).not.toMatch(/^\s+environment:/m);
    expect(worker).not.toMatch(/ADMIN_DEPLOY_ENV/);
  });

  // Mutant: delete the `ADMIN_DEPLOY_ENV: production` line from the admin-web service.
  it('production: admin-web has its own ADMIN_DEPLOY_ENV: production (it does not use the shared environment)', () => {
    expect(block(compose('production'), 'admin-web', 2)).toMatch(pin('production'));
  });

  // Mutant: delete the line under x-app, or write "production" there: staging would be gated (or the gate would never be lifted).
  it('staging: the shared app environment carries ADMIN_DEPLOY_ENV: staging, inherited by admin-api-claude and admin-worker-claude', () => {
    const text = compose('staging');
    expect(block(text, 'x-app', 0)).toMatch(pin('staging'));
    const api = block(text, 'admin-api-claude', 2);
    expect(api).toMatch(/^\s+<<: \*app\s*$/m);
    expect(api).toMatch(/^\s+<<: \*app-env\s*$/m);
    expect(api).toContain('node dist/db/migrate-cli.js');
    const worker = block(text, 'admin-worker-claude', 2);
    expect(worker).toMatch(/^\s+<<: \*app\s*$/m);
    expect(worker).not.toMatch(/^\s+environment:/m);
  });

  // Mutant: delete the line from admin-web-claude.
  it('staging: admin-web-claude has its own ADMIN_DEPLOY_ENV: staging', () => {
    expect(block(compose('staging'), 'admin-web-claude', 2)).toMatch(pin('staging'));
  });

  // Mutant: put ADMIN_DEPLOY_ENV: staging into the production compose (anywhere): the gate would never run on the live server.
  it('production compose never says staging, staging compose never says production', () => {
    expect(compose('production')).not.toMatch(/ADMIN_DEPLOY_ENV: staging/);
    expect(compose('staging')).not.toMatch(/ADMIN_DEPLOY_ENV: production/);
  });
});
