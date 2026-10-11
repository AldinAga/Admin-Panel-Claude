import { createHash } from 'node:crypto';
import { generateSigningKeyPair } from '@platform/licensing';
import { canonicalRequest, MAX_CLOCK_SKEW_MS, NONCE_RETENTION_MS, RequestParts, signRequest, verifyRequest } from './request-signature';

const parts = (over: Partial<RequestParts> = {}): RequestParts => ({
  method: 'POST',
  pathWithQuery: '/v1/heartbeat?a=1',
  timestamp: '2026-10-10T10:00:00.000Z',
  nonce: 'AAAAAAAAAAAAAAAAAAAAAA',
  body: Buffer.from('{"version":"1.2.3"}'),
  ...over,
});

describe('nonce retention', () => {
  // A request is valid from timestamp-skew to timestamp+skew, so it can be
  // replayed for 2 * skew; a nonce pruned earlier would let that replay through.
  it('outlives the whole replay span of a captured request', () => {
    expect(NONCE_RETENTION_MS).toBeGreaterThan(2 * MAX_CLOCK_SKEW_MS);
  });
});

describe('request signature', () => {
  const keys = generateSigningKeyPair();

  it('canonical string is METHOD, path+query, timestamp, nonce and body hash joined by newlines', () => {
    const p = parts();
    const hash = createHash('sha256').update('{"version":"1.2.3"}').digest('hex');
    expect(canonicalRequest(p)).toBe(`POST\n/v1/heartbeat?a=1\n2026-10-10T10:00:00.000Z\nAAAAAAAAAAAAAAAAAAAAAA\n${hash}`);
  });

  it('an empty body hashes as the SHA-256 of the empty string', () => {
    const last = canonicalRequest(parts({ body: Buffer.alloc(0) })).split('\n')[4];
    expect(last).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });

  it('the method is upper-cased in the canonical string', () => {
    expect(canonicalRequest(parts({ method: 'post' }))).toBe(canonicalRequest(parts()));
  });

  it('round trips: a signature made with the private key verifies with the public key', () => {
    const sig = signRequest(parts(), keys.privateKeyPem);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(verifyRequest(parts(), sig, keys.publicKey)).toBe(true);
  });

  it('a changed body byte fails verification', () => {
    const sig = signRequest(parts(), keys.privateKeyPem);
    expect(verifyRequest(parts({ body: Buffer.from('{"version":"1.2.4"}') }), sig, keys.publicKey)).toBe(false);
  });

  it.each([
    ['method', { method: 'GET' }],
    ['path', { pathWithQuery: '/v1/heartbeat?a=2' }],
    ['timestamp', { timestamp: '2026-10-10T10:00:01.000Z' }],
    ['nonce', { nonce: 'BBBBBBBBBBBBBBBBBBBBBB' }],
  ] as const)('a changed %s fails verification', (_label, over) => {
    const sig = signRequest(parts(), keys.privateKeyPem);
    expect(verifyRequest(parts(over), sig, keys.publicKey)).toBe(false);
  });

  it("another installation's key fails verification", () => {
    const other = generateSigningKeyPair();
    const sig = signRequest(parts(), other.privateKeyPem);
    expect(verifyRequest(parts(), sig, keys.publicKey)).toBe(false);
  });

  it.each([
    ['empty signature', ''],
    ['not base64url', '!!!'],
    ['short signature', 'AAAA'],
  ])('a malformed signature (%s) is false, not a throw', (_l, sig) => {
    expect(verifyRequest(parts(), sig, keys.publicKey)).toBe(false);
  });

  it('a malformed public key is false, not a throw', () => {
    const sig = signRequest(parts(), keys.privateKeyPem);
    expect(verifyRequest(parts(), sig, 'AAAA')).toBe(false);
  });
});
