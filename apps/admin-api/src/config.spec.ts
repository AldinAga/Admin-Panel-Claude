import { loadConfig } from './config';
import { generateSigningKeyPair } from '@platform/licensing';

const base = { DATABASE_URL: 'postgres://x', SIGNING_KEYS_DIR: './.keys' };

describe('loadConfig', () => {
  it('applies defaults for optional values', () => {
    expect(loadConfig({ ...base })).toEqual({
      port: 4100,
      databaseUrl: 'postgres://x',
      signingKeysDir: './.keys',
      licenseLeaseDays: 30,
      graceDays: 7,
    });
  });

  it('reads overrides from the environment', () => {
    const cfg = loadConfig({
      ...base,
      ADMIN_API_PORT: '5000',
      LICENSE_LEASE_DAYS: '14',
      GRACE_DAYS: '3',
    });
    expect(cfg.port).toBe(5000);
    expect(cfg.licenseLeaseDays).toBe(14);
    expect(cfg.graceDays).toBe(3);
  });

  it('throws naming DATABASE_URL when it is missing', () => {
    expect(() => loadConfig({ SIGNING_KEYS_DIR: './.keys' })).toThrow(/DATABASE_URL/);
  });

  it('throws naming SIGNING_KEYS_DIR when it is missing', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x' })).toThrow(/SIGNING_KEYS_DIR/);
  });

  it('throws when ADMIN_API_PORT is not a number', () => {
    expect(() => loadConfig({ ...base, ADMIN_API_PORT: 'abc' })).toThrow(/ADMIN_API_PORT/);
  });
});

describe('@platform/licensing', () => {
  it('resolves from the registry and generates a 43-char base64url public key', () => {
    const pair = generateSigningKeyPair();
    expect(pair.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
