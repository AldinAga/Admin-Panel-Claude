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

  it('rejects LICENSE_LEASE_DAYS=0 and accepts GRACE_DAYS=0', () => {
    expect(() => loadConfig({ ...base, LICENSE_LEASE_DAYS: '0' })).toThrow(/LICENSE_LEASE_DAYS/);
    expect(loadConfig({ ...base, GRACE_DAYS: '0' }).graceDays).toBe(0);
  });

  it('rejects values beyond the safe integer range', () => {
    expect(() => loadConfig({ ...base, GRACE_DAYS: '99999999999999999999' })).toThrow(/GRACE_DAYS/);
  });
});

describe('loadConfig upper bounds (Ruling R5)', () => {
  it('accepts the maxima 3650 and 365', () => {
    const cfg = loadConfig({ ...base, LICENSE_LEASE_DAYS: '3650', GRACE_DAYS: '365' });
    expect(cfg.licenseLeaseDays).toBe(3650);
    expect(cfg.graceDays).toBe(365);
  });

  it('rejects LICENSE_LEASE_DAYS=3651 and GRACE_DAYS=366', () => {
    expect(() => loadConfig({ ...base, LICENSE_LEASE_DAYS: '3651' })).toThrow(/LICENSE_LEASE_DAYS/);
    expect(() => loadConfig({ ...base, GRACE_DAYS: '366' })).toThrow(/GRACE_DAYS/);
  });
});

describe('@platform/licensing', () => {
  it('resolves from the registry and generates a 43-char base64url public key', () => {
    const pair = generateSigningKeyPair();
    expect(pair.publicKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
