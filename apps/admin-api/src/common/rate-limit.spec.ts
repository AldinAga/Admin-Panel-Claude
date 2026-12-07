import { createHash } from 'node:crypto';
import { installationTracker, tokenTracker } from './rate-limit';
import { loginThrottlers } from '../operators/login-throttle';

const TOKEN = `pk_${'A'.repeat(43)}`;
const ID = '3f2b8a0e-1c4d-4e5f-8a6b-7c8d9e0f1a2b';

describe('throttle trackers', () => {
  it('token bucket is the SHA-256 of the token and never contains the token', async () => {
    const key = await tokenTracker({ headers: { authorization: `Bearer ${TOKEN}` }, ip: '1.2.3.4' });
    expect(key).toBe(`token:${createHash('sha256').update(TOKEN).digest('hex')}`);
    expect(key).not.toContain(TOKEN);
    expect(key).not.toContain('1.2.3.4');
  });

  it.each([undefined, '', 'Bearer', 'Bearer nope', `Basic ${TOKEN}`, `Bearer ${TOKEN}x`])(
    'a missing or malformed Authorization header (%p) falls back to the IP',
    async (authorization) => {
      expect(await tokenTracker({ headers: { authorization }, ip: '1.2.3.4' })).toBe('ip:1.2.3.4');
    },
  );

  it('installation bucket is the lower-cased uuid; anything else is the IP', async () => {
    expect(await installationTracker({ headers: { 'x-installation-id': ID.toUpperCase() }, ip: '1.2.3.4' })).toBe(`installation:${ID}`);
    for (const v of [undefined, '', 'abc', `${ID}0`, ['a', 'b']]) {
      expect(await installationTracker({ headers: { 'x-installation-id': v }, ip: '1.2.3.4' })).toBe('ip:1.2.3.4');
    }
  });
});

describe('crash report throttler', () => {
  it('is 30 per minute per installation, keyed on the installation id', () => {
    const crash = loginThrottlers().find((t) => t.name === 'crash');
    expect(crash).toMatchObject({ limit: 30, ttl: 60000, getTracker: installationTracker });
  });

  it('scales with the multiplier like every other limit', () => {
    expect(loginThrottlers({ crashLimit: 2, multiplier: 3 }).find((t) => t.name === 'crash')?.limit).toBe(6);
  });
});
