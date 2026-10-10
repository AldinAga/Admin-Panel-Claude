import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { fromBase64Url, toBase64Url } from '@platform/licensing';

// The request-signing scheme installations use towards the Admin Panel. It is
// documented in docs/installation-api.md because every product has to repeat
// it byte for byte; in phase 2 this file moves into @platform/licensing so the
// server and the product SDK share one implementation.

export const HEADER_INSTALLATION_ID = 'x-installation-id';
export const HEADER_TIMESTAMP = 'x-timestamp';
export const HEADER_NONCE = 'x-nonce';
export const HEADER_SIGNATURE = 'x-signature';

// A request is accepted only within this distance of the server's clock, in
// either direction, so a captured request stays replayable for up to twice
// this long (it is valid from timestamp-skew to timestamp+skew). The nonce
// table is pruned after NONCE_RETENTION_MS, which must therefore exceed
// 2 * MAX_CLOCK_SKEW_MS (unit-tested) or a replay near the end of that span
// would find its nonce already gone. 15 min leaves 5 min of margin over the 10.
export const MAX_CLOCK_SKEW_MS = 300_000;
export const NONCE_RETENTION_MS = 900_000;

// ISO 8601 UTC with a literal Z; fractional seconds optional. Anything else
// (offsets, local times, date-only) is refused rather than guessed at, since
// both sides sign the header text verbatim.
export const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
export const NONCE_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;

export interface RequestParts {
  method: string;
  // The raw request target exactly as sent: path plus query string, with no
  // normalisation (Express req.originalUrl).
  pathWithQuery: string;
  // The X-Timestamp header text, verbatim.
  timestamp: string;
  nonce: string;
  // The raw body bytes; empty for a request without a body.
  body: Buffer;
}

export function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

// Five lines joined by "\n", no trailing newline. The method is upper-cased so
// the string does not depend on how a client library spells it.
export function canonicalRequest(parts: RequestParts): string {
  return [parts.method.toUpperCase(), parts.pathWithQuery, parts.timestamp, parts.nonce, sha256Hex(parts.body)].join('\n');
}

// Ed25519 over the UTF-8 bytes of the canonical string, base64url without padding.
export function signRequest(parts: RequestParts, privateKeyPem: string): string {
  const signature = sign(null, Buffer.from(canonicalRequest(parts), 'utf8'), createPrivateKey(privateKeyPem));
  return toBase64Url(signature);
}

// DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow.
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// Never throws: a malformed signature or key just means "not valid".
export function verifyRequest(parts: RequestParts, signature: string, publicKey: string): boolean {
  try {
    const keyBytes = fromBase64Url(publicKey);
    const sigBytes = fromBase64Url(signature);
    if (keyBytes.length !== 32 || sigBytes.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(keyBytes)]), format: 'der', type: 'spki' });
    return verify(null, Buffer.from(canonicalRequest(parts), 'utf8'), key, Buffer.from(sigBytes));
  } catch {
    return false;
  }
}
