import { existsSync, readFileSync } from 'fs';
import { builtinModules } from 'module';
import { dirname, join, relative, resolve } from 'path';

// The worker image is built from `pnpm install --prod` of apps/admin-worker/package.json only
// (infra/production/Dockerfile, stage "deps"), and the worker reuses admin-api code by relative
// path. Any package that code reaches and the worker does not list crashes the worker at start
// with "Cannot find module" (this happened with @nestjs/throttler via alerts.ts, after #127).
// Jest runs against the full workspace and never notices, so this test walks the import graph
// statically instead.
//
// Rule: shared code the worker reaches must not import API-only packages. Move what the worker
// needs into a module without framework imports (see operators/login-limits.ts).

const WORKER = resolve(__dirname, '..');
const ROOT = resolve(WORKER, '..', '..');
const ENTRIES = ['src/main.ts', 'src/jobs.ts'].map((f) => join(WORKER, f));
// No allowlist on purpose. Add a package here only with a comment saying why the image has it anyway.
const ALLOWED_EXTRA: string[] = [];

const pkgName = (spec: string) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

// `import type` / `export type` are erased and need nothing at runtime, so they are skipped.
// Imports TypeScript would elide because they are used only as types are still counted: write them as `import type`.
export function importSpecifiers(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
  const re = /(?:^|[;\s])(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  const out: string[] = [];
  for (let m = re.exec(code); m; m = re.exec(code)) if (!m[1]) out.push(m[2] ?? m[3]);
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(candidate)) return candidate;
  if (existsSync(base) && !base.endsWith('.json')) throw new Error(`Cannot follow ${spec} from ${from}`);
  if (!existsSync(base)) throw new Error(`Unresolved import ${spec} from ${from}`);
  return null;
}

// Every bare package reachable from the entries, with the files that import it.
export function reachedPackages(entries: string[]): Map<string, Set<string>> {
  const seen = new Set<string>();
  const packages = new Map<string, Set<string>>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of importSpecifiers(readFileSync(file, 'utf8'))) {
      if (spec.startsWith('.')) {
        const next = resolveRelative(file, spec);
        if (next) visit(next);
      } else {
        const name = pkgName(spec.replace(/^node:/, ''));
        if (!packages.has(name)) packages.set(name, new Set());
        packages.get(name)!.add(relative(ROOT, file).replace(/\\/g, '/'));
      }
    }
  };
  entries.forEach(visit);
  return packages;
}

describe('worker import graph', () => {
  it('parses the import forms the walk relies on', () => {
    const src = [
      "import 'reflect-metadata';",
      "import { a,\n  b } from '@nestjs/throttler';",
      "import * as s from '../x';",
      "import type { T } from 'type-only';",
      "export { c } from 'pkg/sub';",
      "const d = require('required');",
      "const e = await import('dynamic');",
      "// import { z } from 'commented';",
    ].join('\n');
    expect(importSpecifiers(src)).toEqual(['reflect-metadata', '@nestjs/throttler', '../x', 'pkg/sub', 'required', 'dynamic']);
  });

  it('reaches only packages the worker image installs', () => {
    const { dependencies } = JSON.parse(readFileSync(join(WORKER, 'package.json'), 'utf8'));
    const known = new Set([...Object.keys(dependencies), ...ALLOWED_EXTRA, ...builtinModules]);
    const reached = reachedPackages(ENTRIES);
    expect(reached.size).toBeGreaterThan(3); // a walk that finds nothing would pass vacuously
    expect(reached.has('drizzle-orm')).toBe(true);
    const missing = [...reached].filter(([name]) => !known.has(name)).map(([name, files]) => `${name} <- ${[...files].join(', ')}`);
    expect(missing).toEqual([]);
  });

  it('keeps the production image installing only the worker dependencies', () => {
    const dockerfile = readFileSync(join(ROOT, 'infra', 'production', 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/pnpm install --frozen-lockfile --prod/);
    expect(dockerfile).toMatch(/COPY --from=deps \/app\/apps\/admin-worker\/node_modules/);
  });
});
