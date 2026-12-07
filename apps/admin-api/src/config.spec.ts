import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseSilentAfterMinutes } from './config';
import { generateSigningKeyPair } from '@platform/licensing';

const KEYS = join(tmpdir(), 'admin-panel-keys');
const base = { DATABASE_URL: 'postgres://x', SIGNING_KEYS_DIR: KEYS };

describe('loadConfig', () => {
  it('applies defaults for optional values', () => {
    expect(loadConfig({ ...base })).toEqual({
      port: 4100,
      databaseUrl: 'postgres://x',
      signingKeysDir: KEYS,
      trustProxy: false,
      throttleMultiplier: 1,
      silentAfterMinutes: 30,
    });
  });

  it('reads overrides from the environment', () => {
    expect(loadConfig({ ...base, ADMIN_API_PORT: '5000' }).port).toBe(5000);
  });

  it('no longer reads lease or grace from the environment (they are per product)', () => {
    const cfg = loadConfig({ ...base, LICENSE_LEASE_DAYS: '14', GRACE_DAYS: '3' });
    expect(cfg).not.toHaveProperty('licenseLeaseDays');
    expect(cfg).not.toHaveProperty('graceDays');
  });

  it('reads TRUST_PROXY, off by default, and refuses an invalid value naming it', () => {
    expect(loadConfig({ ...base, TRUST_PROXY: '1' }).trustProxy).toBe(1);
    expect(loadConfig({ ...base, TRUST_PROXY: '10.0.0.0/8' }).trustProxy).toEqual(['10.0.0.0/8']);
    expect(() => loadConfig({ ...base, TRUST_PROXY: 'yes' })).toThrow(/TRUST_PROXY/);
  });

  it('reads THROTTLE_MULTIPLIER (1 to 1000, default 1) and refuses anything else naming it', () => {
    expect(loadConfig({ ...base, THROTTLE_MULTIPLIER: '2' }).throttleMultiplier).toBe(2);
    expect(loadConfig({ ...base, THROTTLE_MULTIPLIER: '1000' }).throttleMultiplier).toBe(1000);
    for (const bad of ['0', '1001', '-1', '1.5', 'abc', '', '2x']) {
      expect(() => loadConfig({ ...base, THROTTLE_MULTIPLIER: bad })).toThrow(/THROTTLE_MULTIPLIER/);
    }
  });

  it('throws naming DATABASE_URL when it is missing', () => {
    expect(() => loadConfig({ SIGNING_KEYS_DIR: KEYS })).toThrow(/DATABASE_URL/);
  });

  it('throws naming SIGNING_KEYS_DIR when it is missing', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/SIGNING_KEYS_DIR/);
  });

  // The API and the worker are started from different working directories; a
  // relative path would resolve to two different directories and the worker
  // could never find the key the API generated (Ruling R15).
  it.each(['./.keys', '.keys', '../keys', 'keys/dir'])(
    'rejects the relative SIGNING_KEYS_DIR %p with a Serbian message naming the variable',
    (bad) => {
      expect(() => loadConfig({ ...base, SIGNING_KEYS_DIR: bad })).toThrow(/SIGNING_KEYS_DIR.*apsolutn/);
    },
  );

  it('accepts an absolute SIGNING_KEYS_DIR', () => {
    expect(loadConfig({ ...base, SIGNING_KEYS_DIR: KEYS }).signingKeysDir).toBe(KEYS);
  });

  it.each(['abc', '0', '65536', '-1', '1.5', '12abc', ''])(
    'throws naming ADMIN_API_PORT for %p',
    (bad) => {
      expect(() => loadConfig({ ...base, ADMIN_API_PORT: bad })).toThrow(/ADMIN_API_PORT/);
    },
  );

  it('accepts the port bounds 1 and 65535', () => {
    expect(loadConfig({ ...base, ADMIN_API_PORT: '1' }).port).toBe(1);
    expect(loadConfig({ ...base, ADMIN_API_PORT: '65535' }).port).toBe(65535);
  });
});

// Review M2: the API and the worker both start through loadConfig, so a bad value stops them at boot
// instead of answering 500 on every dashboard call and failing the silent sweep every minute.
describe('loadConfig SILENT_AFTER_MINUTES', () => {
  it('reads an override', () => {
    expect(loadConfig({ ...base, SILENT_AFTER_MINUTES: '45' }).silentAfterMinutes).toBe(45);
  });
  it.each(['3', '10081', 'abc', ''])('fails at start naming the variable for %p', (bad) => {
    expect(() => loadConfig({ ...base, SILENT_AFTER_MINUTES: bad })).toThrow(/SILENT_AFTER_MINUTES/);
  });
});

describe('parseSilentAfterMinutes', () => {
  it('defaults to 30 and reads an override', () => {
    expect(parseSilentAfterMinutes({})).toBe(30);
    expect(parseSilentAfterMinutes({ SILENT_AFTER_MINUTES: '45' })).toBe(45);
  });

  it.each(['', '4', '10081', '3x'])('throws naming SILENT_AFTER_MINUTES for %p', (bad) => {
    expect(() => parseSilentAfterMinutes({ SILENT_AFTER_MINUTES: bad })).toThrow(/SILENT_AFTER_MINUTES/);
  });
});

describe('@platform/licensing', () => {
  it('resolves from the registry and generates a 43-char base64url public key', () => {
    const pair = generateSigningKeyPair();
    expect(pair.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
