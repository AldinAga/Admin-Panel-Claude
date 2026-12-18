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
