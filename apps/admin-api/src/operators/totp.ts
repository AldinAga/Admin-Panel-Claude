import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// RFC 6238 TOTP, SHA-1, 6 digits, 30 s step: the profile every authenticator
// app supports by default.
const STEP_SECONDS = 30;
const DIGITS = 6;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text: string): Buffer {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of text.replace(/=+$/, '').toUpperCase()) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) throw new Error('invalid base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// 160 bits, the size RFC 4226 recommends for an HMAC-SHA1 key.
export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function codeForCounter(key: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac('sha1', key).update(msg).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const bin = mac.readUInt32BE(offset) & 0x7fffffff;
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

export function generateTotp(secret: string, now: Date = new Date()): string {
  return codeForCounter(base32Decode(secret), Math.floor(now.getTime() / 1000 / STEP_SECONDS));
}

// Accepts the current step and one either side (clock drift, typing time) and
// returns the step that matched, or null. All three candidates are always
// compared so timing does not reveal which step matched. This function is
// stateless: callers must record the returned step (operator.totp_last_step)
// and refuse a step that is not newer, or a code can be replayed for ~90 s.
export function verifyTotp(secret: string, code: string, now: Date = new Date()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return null;
  }
  if (key.length === 0) return null;
  const counter = Math.floor(now.getTime() / 1000 / STEP_SECONDS);
  const given = Buffer.from(code);
  let matched: number | null = null;
  for (const delta of [-1, 0, 1]) {
    // Steps before the epoch do not exist; compute anyway (constant work) but never match.
    const step = counter + delta;
    const match = timingSafeEqual(given, Buffer.from(codeForCounter(key, Math.max(step, 0))));
    if (match && step >= 0) matched = step;
  }
  return matched;
}

export function otpauthUri(secret: string, email: string): string {
  const issuer = encodeURIComponent('Centralni admin');
  return `otpauth://totp/${issuer}:${encodeURIComponent(email)}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
}
