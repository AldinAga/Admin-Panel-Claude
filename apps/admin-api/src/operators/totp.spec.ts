import { generateTotp, newTotpSecret, otpauthUri, verifyTotp } from './totp';

// RFC 6238 appendix B: ASCII secret "12345678901234567890", base32-encoded.
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const at = (seconds: number) => new Date(seconds * 1000);

describe('totp', () => {
  it('accepts the RFC 6238 test vector (T=59s -> 287082)', () => {
    expect(verifyTotp(RFC_SECRET, '287082', at(59))).toBe(1); // step = floor(59 / 30)
  });

  it('generates the RFC vector (so tests can mint codes)', () => {
    expect(generateTotp(RFC_SECRET, at(59))).toBe('287082');
  });

  it('tolerates one 30 s step either way', () => {
    // The matched step is the code's own step (1) whatever the clock says.
    expect(verifyTotp(RFC_SECRET, '287082', at(89))).toBe(1); // clock one step ahead
    expect(verifyTotp(RFC_SECRET, '287082', at(29))).toBe(1); // clock one step behind
  });

  it('rejects a code from two steps away', () => {
    expect(verifyTotp(RFC_SECRET, '287082', at(119))).toBeNull(); // code is 2 steps old
    expect(verifyTotp(RFC_SECRET, generateTotp(RFC_SECRET, at(1000)), at(1000 + 60))).toBeNull();
  });

  it.each(['', '12345', '1234567', 'abcdef', '28708 ', ' 287082'])('rejects malformed code %j', (code) => {
    expect(verifyTotp(RFC_SECRET, code, at(59))).toBeNull();
  });

  it('rejects a code made with another secret', () => {
    const other = newTotpSecret();
    expect(verifyTotp(other, '287082', at(59))).toBeNull();
  });

  it('creates 160-bit base32 secrets that verify their own codes', () => {
    const secret = newTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(newTotpSecret()).not.toBe(secret);
    expect(verifyTotp(secret, generateTotp(secret), new Date())).not.toBeNull();
  });

  it('builds an otpauth URI with issuer Centralni admin and the email as label', () => {
    const uri = otpauthUri(RFC_SECRET, 'ana@example.com');
    expect(uri).toBe(
      `otpauth://totp/Centralni%20admin:ana%40example.com?secret=${RFC_SECRET}&issuer=Centralni%20admin&algorithm=SHA1&digits=6&period=30`,
    );
  });
});
