import { hashPassword, verifyPassword } from './password';

describe('password hashing', () => {
  it('round-trips a password and rejects a wrong one', async () => {
    const hash = await hashPassword('tačna lozinka 123');
    expect(await verifyPassword('tačna lozinka 123', hash)).toBe(true);
    expect(await verifyPassword('pogrešna', hash)).toBe(false);
  });

  it('uses the scrypt$N$r$p$salt$hash format with N=2^15, r=8, p=1 and a 16-byte salt', async () => {
    const hash = await hashPassword('x'.repeat(12));
    const [scheme, n, r, p, salt, key] = hash.split('$');
    expect([scheme, n, r, p]).toEqual(['scrypt', '32768', '8', '1']);
    expect(Buffer.from(salt, 'base64')).toHaveLength(16);
    expect(Buffer.from(key, 'base64').length).toBeGreaterThan(0);
  });

  it('salts every hash differently', async () => {
    const a = await hashPassword('same password 1');
    const b = await hashPassword('same password 1');
    expect(a).not.toBe(b);
  });

  it.each(['', 'plaintext', 'scrypt$1$2$3', 'bcrypt$32768$8$1$AAAA$AAAA', 'scrypt$x$8$1$AAAA$AAAA'])(
    'returns false (never throws) for a malformed stored value %j',
    async (stored) => {
      await expect(verifyPassword('anything', stored)).resolves.toBe(false);
    },
  );
});
