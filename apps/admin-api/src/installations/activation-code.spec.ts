import { createHash } from 'node:crypto';
import { toBase64Url } from '@platform/licensing';
import { DomainError } from '../common/errors';
import { CODE_ALPHABET, CODE_LENGTH, hashCode, newActivationCode, normalizeCode, parsePublicKey } from './activation-code';

describe('newActivationCode', () => {
  it('is 10 characters from the unambiguous alphabet, over 10 000 codes', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 10_000; i++) {
      const code = newActivationCode();
      expect(code).toHaveLength(CODE_LENGTH);
      expect(code).not.toMatch(/[0OI1L]/);
      expect(code).toMatch(/^[A-HJKMNP-Z2-9]{10}$/);
      seen.add(code);
    }
    // Not a fixed value or a tiny pool: 31^10 possibilities make a repeat in 10 000 draws vanishingly unlikely.
    expect(seen.size).toBeGreaterThan(9_990);
  });

  it('uses every character of the alphabet (a short alphabet would hide a bias)', () => {
    const used = new Set<string>();
    for (let i = 0; i < 2_000; i++) for (const ch of newActivationCode()) used.add(ch);
    expect([...used].sort().join('')).toBe([...CODE_ALPHABET].sort().join(''));
  });
});

describe('normalizeCode / hashCode', () => {
  it('upper-cases and drops spaces and dashes', () => {
    expect(normalizeCode(' abcd-efgh 23 ')).toBe('ABCDEFGH23');
  });

  it('hashes the normalised form with SHA-256, so formatting never changes the hash', () => {
    expect(hashCode('abcd-efgh 23').equals(hashCode('ABCDEFGH23'))).toBe(true);
    expect(hashCode('ABCDEFGH23').equals(createHash('sha256').update('ABCDEFGH23').digest())).toBe(true);
    expect(hashCode('ABCDEFGH23').equals(hashCode('ABCDEFGH24'))).toBe(false);
  });
});

describe('parsePublicKey', () => {
  const key = toBase64Url(new Uint8Array(32).fill(7));
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as DomainError).code;
    }
    return null;
  };

  it('accepts a canonical base64url of 32 bytes', () => {
    expect(parsePublicKey(key)).toBe(key);
  });

  it.each([
    ['not a string', 42],
    ['empty', ''],
    ['31 bytes', toBase64Url(new Uint8Array(31))],
    ['33 bytes', toBase64Url(new Uint8Array(33))],
    ['standard base64 alphabet', Buffer.alloc(32, 0xfb).toString('base64')],
    ['padded', `${key}=`],
    // The last character of a 32-byte value only carries 2 bits; a final "B" has a spare bit set, a second spelling of bytes that already have one.
    ['non-canonical trailing bits', `${key.slice(0, -1)}B`],
  ])('rejects %s with invalid_public_key', (_label, value) => {
    expect(code(() => parsePublicKey(value))).toBe('invalid_public_key');
  });
});
