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

  // The shapes errors really have: JSON bodies, escaped JSON inside a message, connection strings, cookie headers.
  const Q = '"';
  const BS = '\\';
  it.each([
    ['json', `{${Q}token${Q}:${Q}${'abc' + '12345'}${Q}}`, 'abc12345'],
    ['json with a comma in the value', `{${Q}password${Q}: ${Q}${'a,b' + ';c d12'}${Q}}`, 'a,b;c d12'],
    ['single-quoted object', `{'token': '${'abc' + '12345'}'}`, 'abc12345'],
    ['escaped json', `body ${BS}${Q}apiKey${BS}${Q}:${BS}${Q}${'abcd' + '1234efgh'}${BS}${Q} end`, 'abcd1234efgh'],
    ['postgres url', `connect postgres://admin:${'hunter' + '22pw'}@db:5432/x failed`, 'hunter22pw'],
    ['redis url without user', `redis://:${'hunter' + '22pw'}@cache:6379`, 'hunter22pw'],
    ['https url', `https://u:${'p4ss' + 'w0rd'}@host/path`, 'p4ssw0rd'],
    ['cookie with several values', `cookie: a=1; sid=${'SECRET' + 'VALUE9'}; theme=dark`, 'SECRETVALUE9'],
    ['set-cookie', `Set-Cookie: sid=${'SECRET' + 'VALUE9'}; Path=/`, 'SECRETVALUE9'],
  ])('removes %s', (_name, input, secret) => {
    const out = redactText(input);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
    expect(redactText(out)).toBe(out);
  });

  it('a cookie header is cleaned to the end of its line only', () => {
    expect(redactText('cookie: a=1; sid=xyz\nnext line stays')).toBe('cookie: [redacted]\nnext line stays');
  });

  it('keeps host and port of a url that carries no password', () => {
    expect(redactText('https://host:8080/path and http://a.rs:80')).toBe('https://host:8080/path and http://a.rs:80');
  });

  it('a 2000 character message of short tokens is cleaned without throwing (columns are text, the limit is on input only)', () => {
    const out = redactText(`token${EQ}abcd `.repeat(200));
    expect(out).not.toContain('abcd');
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
