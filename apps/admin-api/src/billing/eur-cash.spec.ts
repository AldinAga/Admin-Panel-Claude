import { deriveRsdMinor, eurCashEnabled, parseNbsRate } from './eur-cash';

// Hand-computed expectations. The same table sits in apps/admin-web/lib/__tests__/eur-cash.test.ts:
// the two helpers are separate copies, and this is what keeps them in step.
export const VECTORS: Array<[eurMinor: number, rate: string, rsdMinor: number, why: string]> = [
  [10_000, '117.2000', 1_172_000, 'whole'],
  [1, '118.5000', 119, 'tie, floor is even: half-even would give 118'],
  [1, '117.5000', 118, 'tie, floor is odd'],
  [1, '117.4999', 117, 'just under a tie: ceil would give 118'],
  [15, '64.1000', 962, 'tie that a double product lands under (961.4999...)'],
  [3, '100.1667', 301, '300.5001'],
  [100, '117.2345', 11_723, '11723.45'],
  [123_456, '117.1234', 14_459_586, '14459586.4704'],
  [1, '50', 50, 'lowest rate, no decimals'],
  [1, '300.0000', 300, 'highest rate'],
  [99_999_999_999, '50.0001', 5_000_009_999_950, 'intermediate product is above 2^53'],
];

describe('parseNbsRate', () => {
  it.each(['50', '50.0000', '117.2', '117.2000', '299.9999', '300', '300.0000', '050.5'])('accepts %j', (v) => {
    expect(() => parseNbsRate(v)).not.toThrow();
  });
  it.each(['49.9999', '300.0001', '117.12345', '117,2', '', ' 117.2', '117.2 ', 'abc', '-117', '1e2', '0x75', '117.', '.5', '0117.2'])('refuses %j', (v) => {
    expect(() => parseNbsRate(v)).toThrow();
  });
  it.each([117.2, 117, null, undefined, {}, [], true])('refuses the non-string %j', (v) => {
    expect(() => parseNbsRate(v)).toThrow();
  });
  it('returns the rate as a 4-decimal string', () => {
    expect(parseNbsRate('117.2').text).toBe('117.2000');
    expect(parseNbsRate('50').text).toBe('50.0000');
  });
});

describe('deriveRsdMinor', () => {
  it.each(VECTORS)('%j EUR minor at %s is %j RSD minor (%s)', (eur, rate, rsd) => {
    expect(deriveRsdMinor(eur, parseNbsRate(rate).e4)).toBe(rsd);
  });
});

describe('eurCashEnabled', () => {
  it.each([[undefined, false], ['', false], ['false', false], ['yes', false], ['1', false], ['TRUE', false], ['true', true]])('%j -> %j', (v, want) => {
    expect(eurCashEnabled({ BILLING_EUR_CASH: v })).toBe(want);
  });
});
