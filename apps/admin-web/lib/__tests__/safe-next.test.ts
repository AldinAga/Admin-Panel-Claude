import { safeNext } from '@/lib/safe-next';

describe('safeNext', () => {
  it.each([
    ['/clients', '/clients'],
    ['/clients/abc?tab=x#y', '/clients/abc?tab=x#y'],
    ['/dashboard', '/dashboard'],
  ])('keeps the same-origin path %s', (input, expected) => {
    expect(safeNext(input)).toBe(expected);
  });

  it.each([
    ['https://evil.com'],
    ['http://evil.com/x'],
    ['//evil.com'],
    ['/\\evil.com'],
    ['javascript:alert(1)'],
    ['clients'],
    [''],
    ['/\tevil.com'],
    ['/\n/evil.com'],
  ])('falls back to /dashboard for %j', (input) => {
    expect(safeNext(input)).toBe('/dashboard');
  });

  it('falls back for a missing value', () => {
    expect(safeNext(null)).toBe('/dashboard');
    expect(safeNext(undefined)).toBe('/dashboard');
  });
});
