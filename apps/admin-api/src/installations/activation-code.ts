import { createHash, randomInt } from 'node:crypto';
import { fromBase64Url } from '@platform/licensing';
import { unprocessable } from '../common/validation';

// No 0, O, 1, I or L: the code is read aloud and typed from paper, and those
// characters are indistinguishable in most fonts.
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 10;
export const CODE_TTL_MS = 72 * 3_600_000;

// The length is a parameter so owner invites (12 characters, ~59 bits) draw
// from the same alphabet and generator as activation codes (10 by default).
export function newActivationCode(length: number = CODE_LENGTH): string {
  let out = '';
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

// Upper-case with spaces and dashes removed, so "abcd-efgh 23" typed from a
// printout matches. Applied before hashing on BOTH the issuing and the
// activating side, otherwise a formatted code would never match its hash.
export function normalizeCode(input: string): string {
  return input.toUpperCase().replace(/[\s-]/g, '');
}

export function hashCode(code: string): Buffer {
  return createHash('sha256').update(normalizeCode(code), 'utf8').digest();
}

// Same rule the licensing package applies to key-set entries: a canonical
// base64url encoding (re-encoding the decoded bytes gives the same text) of
// exactly 32 bytes. fromBase64Url throws on anything non-canonical.
export function parsePublicKey(value: unknown): string {
  const bad = () => unprocessable('Javni ključ mora biti kanonski base64url zapis od tačno 32 bajta.', 'invalid_public_key');
  if (typeof value !== 'string') throw bad();
  let bytes: Uint8Array;
  try {
    bytes = fromBase64Url(value);
  } catch {
    throw bad();
  }
  if (bytes.length !== 32) throw bad();
  return value;
}
