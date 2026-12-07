import { vatOf } from './invoice-math';

describe('vatOf (integer, half up)', () => {
  it.each([
    [1000, 2000, 200],
    [1, 2000, 0],
    [2, 2000, 0],
    [3, 2000, 1],
    [25, 2000, 5],
    [1, 5000, 1],
    [999, 1000, 100],
    [12345, 0, 0],
  ])('vatOf(%i, %i) = %i', (net, bp, expected) => {
    expect(vatOf(net, bp)).toBe(expected);
  });

  it('stays a safe integer for large nets', () => {
    const v = vatOf(10_000_000_000, 2000);
    expect(v).toBe(2_000_000_000);
    expect(Number.isSafeInteger(v)).toBe(true);
  });

  it('refuses an unsafe or invalid input instead of rounding it', () => {
    expect(() => vatOf(Number.MAX_SAFE_INTEGER + 1, 2000)).toThrow();
    expect(() => vatOf(1.5, 2000)).toThrow();
    expect(() => vatOf(100, -1)).toThrow();
  });
});
