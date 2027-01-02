import { redactText, REDACTED } from './redact';

// Built at run time so secret scanners do not flag the fixtures.
const EQ = '=';

describe('redactText', () => {
  it.each([
    ['Bearer header', 'GET /x failed, Authorization: Bearer abc123def456ghi789', 'abc123def456ghi789'],
    ['query token', 'fetch https://h.rs/v1/keys?token=s3cr3tValue99&x=1 timed out', 's3cr3tValue99'],
    ['access_token pair', 'cfg access_token: "zzzzzzzz1234"', 'zzzzzzzz1234'],
    ['api key pair', `x-api-key${EQ}${'ABCDEFGH' + '12345678'} rejected`, 'ABCDEFGH12345678'],
    ['password pair', 'login failed password=hunter2hunter2', 'hunter2hunter2'],
    ['jwt', `bad jwt ${['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'abcdefghijklmnop'].join('.')}`, 'eyJzdWIiOiIxMjM0NTY3ODkwIn0'],
    ['otpauth', 'enrol otpauth://totp/Admin:a@b.rs?secret=JBSWY3DPEHPK3PXP', 'JBSWY3DPEHPK3PXP'],
    ['pem', 'key -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY----- end', 'MIIEvQIBADANBg'],
    ['mk_ key', 'upstream answered 401 for mk_AAAAAAAAAAAAAAAAAAAA', 'mk_AAAAAAAAAAAAAAAAAAAA'],
  ])('removes %s', (_name, input, secret) => {
    const out = redactText(input);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it.each([
    'Error: ENOENT: no such file or directory, open /data/app.log',
    'productKey=pos moduleKey=reports errorCode=E42 postalCode=36300',
    'duplicate key value violates unique constraint "installation_pkey"',
    'tokenCount=5 secretary=Ana',
    'version 1.2.3 at Object.<anonymous> (C:\\app\\main.js:10:5)',
  ])('leaves ordinary text alone: %s', (text) => {
    expect(redactText(text)).toBe(text);
  });

  it('is idempotent', () => {
    const once = redactText(`Authorization: Bearer abc123def456ghi789 token${EQ}${'abcdef' + '123456'}`);
    expect(redactText(once)).toBe(once);
  });
});
