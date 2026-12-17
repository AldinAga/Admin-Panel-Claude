import { describe, expect, it } from 'vitest';
import { formatMoney, formatRsd, toMinor } from '@/lib/money';

describe('toMinor', () => {
  it.each([
    ['1.234,56', 123456],
    ['1234,56', 123456],
    ['1234.56', 123456],
    ['1234', 123400],
    ['0,5', 50],
    ['1.234.567,8', 123456780],
  ])('parses %s', (input, expected) => {
    expect(toMinor(input)).toBe(expected);
  });

  it('rejects a lone dot followed by exactly three digits as ambiguous', () => {
    expect(() => toMinor('12.345')).toThrow();
  });

  it.each(['1,234', '1.234,567', '12.3456', '-5', '-0,50', '', '  ', 'abc', '1,2,3', '1234.', '1234,', '12.', ',5'])('rejects %j', (input) => {
    expect(() => toMinor(input)).toThrow();
  });
});

describe('formatMoney', () => {
  it('formats both plan currencies with Serbian grouping', () => {
    expect(formatMoney(123456, 'RSD')).toBe('1.234,56 RSD');
    expect(formatMoney(123456, 'EUR')).toBe('1.234,56 EUR');
    expect(formatMoney(-5, 'RSD')).toBe('-0,05 RSD');
    expect(formatMoney(0, 'EUR')).toBe('0,00 EUR');
  });
});

describe('formatRsd', () => {
  it('formats minor units with grouping and two decimals', () => {
    expect(formatRsd(123456)).toBe('1.234,56 RSD');
    expect(formatRsd(5)).toBe('0,05 RSD');
    expect(formatRsd(0)).toBe('0,00 RSD');
    expect(formatRsd(100000000)).toBe('1.000.000,00 RSD');
  });
});
