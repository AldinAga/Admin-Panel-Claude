import { generateTotp, newTotpSecret, otpauthUri, verifyTotp } from './totp';

// RFC 6238 appendix B: ASCII secret "12345678901234567890", base32-encoded.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const at = (seconds: number) => new Date(seconds * 1000);

describe('totp', () => {
  it('accepts the RFC 6238 test vector (T=59s -> 287082)', () => {
    expect(verifyTotp(RFC_SECRET, '287082', at(59))).toBe(true);
  });

  it('generates the RFC vector (so tests can mint codes)', () => {
    expect(generateTotp(RFC_SECRET, at(59))).toBe('287082');
  });

  it('tolerates one 30 s step either way', () => {
    expect(verifyTotp(RFC_SECRET, '287082', at(89))).toBe(true); // step +1
    expect(verifyTotp(RFC_SECRET, '287082', at(29))).toBe(true); // step -1
  });

  it('rejects a code from two steps away', () => {
    expect(verifyTotp(RFC_SECRET, '287082', at(119))).toBe(false); // code is 2 steps old
    expect(verifyTotp(RFC_SECRET, generateTotp(RFC_SECRET, at(1000)), at(1000 + 60))).toBe(false);
  });

  it.each(['', '12345', '1234567', 'abcdef', '28708 ', ' 287082'])('rejects malformed code %j', (code) => {
    expect(verifyTotp(RFC_SECRET, code, at(59))).toBe(false);
  });

  it('rejects a code made with another secret', () => {
    const other = newTotpSecret();
    expect(verifyTotp(other, '287082', at(59))).toBe(false);
  });

  it('creates 160-bit base32 secrets that verify their own codes', () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(secret);
    expect(verifyTotp(secret, generateTotp(secret), new Date())).toBe(true);
  });

  it('builds an otpauth URI with issuer Admin Panel and the email as label', () => {
    const uri = otpauthUri(RFC_SECRET, 'ana@example.com');
    expect(uri).toBe(
      `otpauth://totp/Admin%20Panel:ana%40example.com?secret=${RFC_SECRET}&issuer=Admin%20Panel&algorithm=SHA1&digits=6&period=30`,
    );
  });
});
