import { Inject, Injectable } from '@nestjs/common';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Resolved lazily (a function, not a string): loadConfig also demands
// DATABASE_URL, and failing at module construction would break every spec and
// tool that builds the app without a signing directory. main.ts already
// loads the config at boot, so a production misconfiguration still fails fast.
export const SIGNING_KEYS_DIR = Symbol('SIGNING_KEYS_DIR');
export type KeysDirResolver = () => string;

// key_id becomes a file name, so anything that could walk out of the
// directory is refused rather than sanitised.
const SAFE_KEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

// Private signing keys live on disk, never in the database: a database dump or
// a SQL-injection read must not be enough to forge a licence.
@Injectable()
export class KeyStore {
  constructor(@Inject(SIGNING_KEYS_DIR) private readonly dir: KeysDirResolver) {}

  private pathFor(keyId: string): string {
    if (!SAFE_KEY_ID.test(keyId)) throw new Error(`Unsafe signing key id: ${JSON.stringify(keyId)}`);
    return join(this.dir(), `${keyId}.pem`);
  }

  async load(keyId: string): Promise<string> {
    return readFile(this.pathFor(keyId), 'utf8');
  }

  // 'wx' makes the open itself the guard: an existing file (even one that
  // appeared a moment ago) makes this throw EEXIST instead of silently
  // replacing a key that already signed licences. Mode 0o600 is honoured on
  // POSIX and ignored on Windows, where the directory ACL is the protection.
  async save(keyId: string, pem: string): Promise<void> {
    const path = this.pathFor(keyId);
    await mkdir(this.dir(), { recursive: true, mode: 0o700 });
    await writeFile(path, pem, { flag: 'wx', mode: 0o600 });
  }

  // Best effort: used to clean up the orphan of a rotation whose transaction
  // failed. A failure here must not mask the original error, so it is swallowed.
  async discard(keyId: string): Promise<void> {
    try {
      await rm(this.pathFor(keyId), { force: true });
    } catch {
      /* nothing more can be done; the orphan is unreferenced and harmless */
    }
  }
}
