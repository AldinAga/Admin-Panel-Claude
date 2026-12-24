import { parseApiKeyRateLimit } from '../config';
import { FixedWindowLimiter } from './api-key-rate-limit';

describe('FixedWindowLimiter', () => {
  it('lets `limit` requests through per window, refuses the next, and opens again with the next window', () => {
    let now = 1_000;
    const l = new FixedWindowLimiter(3, 60_000, () => now);
    expect([l.hit('a'), l.hit('a'), l.hit('a'), l.hit('a'), l.hit('a')]).toEqual([true, true, true, false, false]);
    now += 59_999;
    expect(l.hit('a')).toBe(false);
    now += 1;
    expect(l.hit('a')).toBe(true);
  });

  it('counts each key on its own', () => {
    const l = new FixedWindowLimiter(1, 60_000, () => 5);
    expect(l.hit('a')).toBe(true);
    expect(l.hit('a')).toBe(false);
    expect(l.hit('b')).toBe(true);
  });

  it('forgets ended windows so the map stays bounded', () => {
    let now = 0;
    const l = new FixedWindowLimiter(1, 1_000, () => now);
    for (let i = 0; i < 1_100; i++) l.hit(`k${i}`);
    now = 5_000;
    expect(l.size).toBe(1_100);
    l.hit('fresh');
    expect(l.size).toBe(1);
  });
});

describe('parseApiKeyRateLimit', () => {
  it('defaults to 120 a minute and takes a whole number from 1 up', () => {
    expect(parseApiKeyRateLimit({})).toBe(120);
    expect(parseApiKeyRateLimit({ API_KEY_RATE_LIMIT_PER_MINUTE: '5' })).toBe(5);
  });

  it.each(['0', '-1', '1.5', 'abc', '', '100001'])('refuses %j instead of guessing', (v) => {
    expect(() => parseApiKeyRateLimit({ API_KEY_RATE_LIMIT_PER_MINUTE: v })).toThrow(/API_KEY_RATE_LIMIT_PER_MINUTE/);
  });
});
