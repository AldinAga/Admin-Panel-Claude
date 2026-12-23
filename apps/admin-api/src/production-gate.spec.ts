import { randomBytes } from 'node:crypto';
import { assertProductionConfig, isExactProxyList, productionGateProblems } from './production-gate';

// What infra/production/docker-compose.yml plus app.env give the API and the worker. Built at run time, so no
// secret-like literal sits in the source. It is the positive control for every refusal below.
const goodEnv = (): NodeJS.ProcessEnv => ({
  NODE_ENV: 'production',
  ADMIN_DEPLOY_ENV: 'production',
  DATABASE_URL: `postgres://admin_panel:${randomBytes(24).toString('hex')}@postgres:5432/admin_panel`,
  SIGNING_KEYS_DIR: '/var/lib/admin-panel/keys',
  TRUST_PROXY: '172.30.98.10,172.30.98.11',
  TRUST_CF_CONNECTING_IP: 'true',
  ALERT_PROVIDER: 'noop',
  BILLING_AUTO_INVOICE: 'false',
});

// [rule, environment overrides, the variable the message must name, a value that must NOT appear in the message].
// Each row is also a mutant: removing the matching check in production-gate.ts turns that row red.
const RULES: Array<[string, NodeJS.ProcessEnv, string, string]> = [
  ['DATABASE_URL: .env.example default (postgres:postgres@localhost)', { DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/admin_panel' }, 'DATABASE_URL', 'postgres:postgres'],
  ['DATABASE_URL: short password', { DATABASE_URL: 'postgres://admin_panel:s3cretshort@postgres:5432/admin_panel' }, 'DATABASE_URL', 's3cretshort'],
  ['DATABASE_URL: default superuser with a long password', { DATABASE_URL: `postgres://postgres:${'a1b2c3d4'.repeat(4)}@postgres:5432/admin_panel` }, 'DATABASE_URL', 'a1b2c3d4a1b2c3d4'],
  ['DATABASE_URL: localhost', { DATABASE_URL: `postgres://admin_panel:${'f0e1d2c3'.repeat(4)}@localhost:5432/admin_panel` }, 'DATABASE_URL', 'f0e1d2c3f0e1d2c3'],
  ['DATABASE_URL: test database', { DATABASE_URL: `postgres://admin_panel:${'9a8b7c6d'.repeat(4)}@postgres:5432/admin_panel_test` }, 'DATABASE_URL', '9a8b7c6d9a8b7c6d'],
  ['DATABASE_URL: not a URL', { DATABASE_URL: 'not a url, hunter2hunter2' }, 'DATABASE_URL', 'hunter2hunter2'],
  ['DATABASE_URL: missing', { DATABASE_URL: undefined }, 'DATABASE_URL', 'undefined'],
  ['SIGNING_KEYS_DIR: .env.example Windows path', { SIGNING_KEYS_DIR: 'D:/admin-panel/keys' }, 'SIGNING_KEYS_DIR', 'admin-panel/keys'],
  ['SIGNING_KEYS_DIR: .env.test.example keys-test', { SIGNING_KEYS_DIR: '/srv/keys-test' }, 'SIGNING_KEYS_DIR', '/srv/keys-test'],
  ['THROTTLE_MULTIPLIER: loosened', { THROTTLE_MULTIPLIER: '50' }, 'THROTTLE_MULTIPLIER', '50'],
  ['ADMIN_WEB_INSECURE_COOKIES: staging switch', { ADMIN_WEB_INSECURE_COOKIES: '1' }, 'ADMIN_WEB_INSECURE_COOKIES', '=1'],
  ['BILLING_EUR_CASH: on', { BILLING_EUR_CASH: 'true' }, 'BILLING_EUR_CASH', 'BILLING_EUR_CASH=true is on'],
  ['TRUST_PROXY: hop count', { TRUST_PROXY: '1', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '"1"'],
  ['TRUST_PROXY: wide network', { TRUST_PROXY: '10.0.0.0/8', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '10.0.0.0/8'],
  ['TRUST_PROXY: wildcard word', { TRUST_PROXY: 'true', TRUST_CF_CONNECTING_IP: 'false' }, 'TRUST_PROXY', '"true"'],
  ['TRUST_CF_CONNECTING_IP: true without TRUST_PROXY', { TRUST_PROXY: undefined }, 'TRUST_CF_CONNECTING_IP', 'zzz-no-value'],
  ['TELEGRAM_BOT_TOKEN: empty with ALERT_PROVIDER=telegram', { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: '  ', TELEGRAM_CHAT_ID: '12345' }, 'TELEGRAM_BOT_TOKEN', '12345'],
  ['TELEGRAM_CHAT_ID: empty with ALERT_PROVIDER=telegram', { ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 'tok-abc-123', TELEGRAM_CHAT_ID: '' }, 'TELEGRAM_CHAT_ID', 'tok-abc-123'],
];

describe('production start gate (api, worker, migrate)', () => {
  it('passes a complete production configuration', () => {
    expect(productionGateProblems(goodEnv())).toEqual([]);
    expect(() => assertProductionConfig(goodEnv())).not.toThrow();
  });

  it('passes a production configuration with a working Telegram channel and exact /32 proxies', () => {
    const env = { ...goodEnv(), ALERT_PROVIDER: 'telegram', TELEGRAM_BOT_TOKEN: 'x', TELEGRAM_CHAT_ID: 'y', TRUST_PROXY: '172.30.98.10/32,fd00::1/128' };
    expect(productionGateProblems(env)).toEqual([]);
  });

  it.each(RULES)('refuses in production: %s', (_rule, overrides, name, secret) => {
    const env = { ...goodEnv(), ...overrides };
    const problems = productionGateProblems(env);
    expect(problems.some((p) => p.startsWith(name))).toBe(true);
    expect(() => assertProductionConfig(env)).toThrow(name);
    // The message names the variable and the rule, never the configured value.
    expect(problems.join('\n')).not.toContain(secret);
    const raw = overrides[name] ?? env.DATABASE_URL ?? '';
    if (raw.length >= 6) expect(problems.join('\n')).not.toContain(raw);
  });

  it.each(RULES)('does not touch a non-production start with the same bad value: %s', (_rule, overrides) => {
    for (const nodeEnv of ['test', 'development', undefined]) {
      expect(productionGateProblems({ ...goodEnv(), ...overrides, NODE_ENV: nodeEnv })).toEqual([]);
    }
  });

  it.each(RULES)('staging (ADMIN_DEPLOY_ENV=staging) is not gated: %s', (_rule, overrides) => {
    expect(productionGateProblems({ ...goodEnv(), ...overrides, ADMIN_DEPLOY_ENV: 'staging' })).toEqual([]);
  });

  it('only the exact word "staging" lifts the gate', () => {
    for (const v of ['Staging', 'true', '1', '', undefined]) {
      expect(productionGateProblems({ ...goodEnv(), ADMIN_DEPLOY_ENV: v, THROTTLE_MULTIPLIER: '50' }).length).toBeGreaterThan(0);
    }
  });

  it('reports every problem at once, not one per restart', () => {
    const env = {
      ...goodEnv(),
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/admin_panel_test',
      SIGNING_KEYS_DIR: 'D:/admin-panel/keys-test',
      THROTTLE_MULTIPLIER: '50',
      ADMIN_WEB_INSECURE_COOKIES: '1',
      BILLING_EUR_CASH: 'true',
      TRUST_PROXY: '1',
    };
    let message = '';
    try {
      assertProductionConfig(env);
    } catch (err) {
      message = (err as Error).message;
    }
    for (const name of ['DATABASE_URL', 'SIGNING_KEYS_DIR', 'THROTTLE_MULTIPLIER', 'ADMIN_WEB_INSECURE_COOKIES', 'BILLING_EUR_CASH', 'TRUST_PROXY']) {
      expect(message).toContain(name);
    }
    expect(message).not.toContain('postgres:postgres');
  });

  it('isExactProxyList accepts exact addresses and "off", refuses counts and networks', () => {
    for (const ok of [undefined, '', 'off', '172.30.98.10', '172.30.98.10, 172.30.98.11', '10.0.0.1/32', 'fd00::1/128']) expect(isExactProxyList(ok)).toBe(true);
    for (const bad of ['1', '10', '10.0.0.0/8', '172.30.98.0/24', '::/0', 'true', '*', '172.30.98.10,', 'a.b.c.d']) expect(isExactProxyList(bad)).toBe(false);
  });
});
