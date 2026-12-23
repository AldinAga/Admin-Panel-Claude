// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const { stripClientAddressHeaders } = createRequire(import.meta.url)('../server.js') as {
  stripClientAddressHeaders: (req: { headers: Record<string, string | string[] | undefined> }) => void;
};

describe('server.js stripClientAddressHeaders', () => {
  it('removes browser-supplied x-forwarded-for and x-real-ip so Next fills the former from the socket', () => {
    const req = { headers: { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8', cookie: 'ap_session=T', host: 'h' } };
    stripClientAddressHeaders(req);
    expect(req.headers).toEqual({ cookie: 'ap_session=T', host: 'h' });
  });

  it('is a no-op when neither header is present', () => {
    const req = { headers: { host: 'h' } };
    stripClientAddressHeaders(req);
    expect(req.headers).toEqual({ host: 'h' });
  });
});

const server = createRequire(import.meta.url)('../server.js') as {
  stripClientAddressHeaders: (req: unknown, trust?: (a: string, i: number) => boolean) => void;
  parseTrustedProxies: (raw?: string) => (a: string, i: number) => boolean;
};

function resolve(raw: string | undefined, peer: string, xff?: string | string[]) {
  const req = { socket: { remoteAddress: peer }, headers: { 'x-real-ip': '9.9.9.9', ...(xff ? { 'x-forwarded-for': xff } : {}) } as Record<string, unknown> };
  server.stripClientAddressHeaders(req, server.parseTrustedProxies(raw));
  expect(req.headers['x-real-ip']).toBeUndefined();
  return req.headers['x-forwarded-for'];
}

describe('server.js trusted proxies', () => {
  it('ignores X-Forwarded-For from an untrusted peer and by default', () => {
    // undefined = header deleted, so Next fills it from the socket as before
    expect(resolve(undefined, '198.51.100.7', '1.2.3.4')).toBeUndefined();
    expect(resolve('off', '198.51.100.7', '1.2.3.4')).toBeUndefined();
    expect(resolve('172.30.98.10', '198.51.100.7', '1.2.3.4')).toBeUndefined();
  });

  it('honours the header from a trusted peer', () => {
    expect(resolve('172.30.98.10', '172.30.98.10', '203.0.113.9')).toBe('203.0.113.9');
    expect(resolve('172.30.98.0/24', '172.30.98.10', '203.0.113.9')).toBe('203.0.113.9');
    expect(resolve('172.30.98.10', '172.30.98.10')).toBe('172.30.98.10');
  });

  it('takes the rightmost untrusted hop, so a client-prepended value cannot win', () => {
    expect(resolve('172.30.98.10', '172.30.98.10', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
    expect(resolve('172.30.98.10,10.0.0.0/8', '172.30.98.10', ['6.6.6.6', '203.0.113.9, 10.1.2.3'])).toBe('203.0.113.9');
    expect(resolve('2', '172.30.98.10', '6.6.6.6, 203.0.113.9')).toBe('6.6.6.6');
    expect(resolve('1', '172.30.98.10', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('handles IPv6 and IPv4-mapped addresses', () => {
    expect(resolve('172.30.98.10', '::ffff:172.30.98.10', '2001:db8::5')).toBe('2001:db8::5');
    expect(resolve('fd00::/8', 'fd00::1', '203.0.113.9')).toBe('203.0.113.9');
    expect(resolve('fd00::/8', '2001:db8::1', '203.0.113.9')).toBeUndefined();
  });

  it('falls back to the peer when the chosen entry is not an address', () => {
    expect(resolve('172.30.98.10', '172.30.98.10', 'garbage')).toBe('172.30.98.10');
  });

  it('refuses a malformed setting at start-up', () => {
    for (const bad of ['yes', '0', '11', '10.0.0.0/33', 'fe80::1%eth0', '1.2.3.4,']) {
      expect(() => server.parseTrustedProxies(bad)).toThrow(/TRUSTED_PROXY_ADDRESSES/);
    }
  });
});

// Production start gate of admin-web (the web half of apps/admin-api/src/production-gate.ts).
const gate = createRequire(import.meta.url)('../server.js') as {
  productionWebProblems: (env: Record<string, string | undefined>) => string[];
  assertProductionWeb: (env: Record<string, string | undefined>) => void;
};
// What infra/production/docker-compose.yml gives admin-web. The token is a filler of 40 characters, not a real value.
const goodWebEnv = (): Record<string, string | undefined> => ({
  NODE_ENV: 'production',
  ADMIN_DEPLOY_ENV: 'production',
  ADMIN_API_URL: 'http://admin-api:4100',
  TRUSTED_PROXY_ADDRESSES: '172.30.98.10',
  DEMO_API_URL: 'http://cloud-api:3000/api/v1',
  DEMO_ADMIN_TOKEN: 'k'.repeat(40),
});
// [rule, overrides, variable named, value that must not appear]. Each row is a mutant: delete its check in server.js and it goes red.
const WEB_RULES: Array<[string, Record<string, string | undefined>, string, string]> = [
  ['ADMIN_WEB_INSECURE_COOKIES set', { ADMIN_WEB_INSECURE_COOKIES: '1' }, 'ADMIN_WEB_INSECURE_COOKIES', '=1'],
  ['ADMIN_API_URL missing (BFF falls back to localhost)', { ADMIN_API_URL: undefined }, 'ADMIN_API_URL', 'undefined'],
  ['ADMIN_API_URL localhost', { ADMIN_API_URL: 'http://localhost:4100' }, 'ADMIN_API_URL', 'localhost:4100'],
  ['ADMIN_API_URL not a URL', { ADMIN_API_URL: 'not-a-url-secretish' }, 'ADMIN_API_URL', 'secretish'],
  ['DEMO_ADMIN_TOKEN too short', { DEMO_ADMIN_TOKEN: 'short-token-value' }, 'DEMO_ADMIN_TOKEN', 'short-token-value'],
  ['TRUSTED_PROXY_ADDRESSES hop count', { TRUSTED_PROXY_ADDRESSES: '2' }, 'TRUSTED_PROXY_ADDRESSES', '"2"'],
  ['TRUSTED_PROXY_ADDRESSES network', { TRUSTED_PROXY_ADDRESSES: '172.30.98.0/24' }, 'TRUSTED_PROXY_ADDRESSES', '172.30.98.0/24'],
];

describe('server.js production start gate', () => {
  it('passes a complete production configuration, with or without the demo pair', () => {
    expect(gate.productionWebProblems(goodWebEnv())).toEqual([]);
    expect(gate.productionWebProblems({ ...goodWebEnv(), DEMO_API_URL: '', DEMO_ADMIN_TOKEN: '', TRUSTED_PROXY_ADDRESSES: '' })).toEqual([]);
    expect(() => gate.assertProductionWeb(goodWebEnv())).not.toThrow();
  });

  it.each(WEB_RULES)('refuses in production: %s', (_rule, overrides, name, secret) => {
    const env = { ...goodWebEnv(), ...overrides };
    const problems = gate.productionWebProblems(env);
    expect(problems.some((p) => p.startsWith(name))).toBe(true);
    expect(() => gate.assertProductionWeb(env)).toThrow(name);
    expect(problems.join('\n')).not.toContain(secret);
  });

  it.each(WEB_RULES)('does not touch a non-production start or staging with the same bad value: %s', (_rule, overrides) => {
    for (const nodeEnv of ['test', 'development', undefined]) {
      expect(gate.productionWebProblems({ ...goodWebEnv(), ...overrides, NODE_ENV: nodeEnv })).toEqual([]);
    }
    expect(gate.productionWebProblems({ ...goodWebEnv(), ...overrides, ADMIN_DEPLOY_ENV: 'staging' })).toEqual([]);
  });

  it('reports every problem at once', () => {
    const problems = gate.productionWebProblems({ ...goodWebEnv(), ADMIN_WEB_INSECURE_COOKIES: '1', ADMIN_API_URL: undefined, DEMO_ADMIN_TOKEN: 'x', TRUSTED_PROXY_ADDRESSES: '1' });
    expect(problems).toHaveLength(4);
  });
});
