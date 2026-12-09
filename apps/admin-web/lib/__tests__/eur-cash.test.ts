import { describe, expect, it } from 'vitest';
import { deriveRsdMinor, parseNbsRate } from '@/lib/eur-cash';

// The same hand-computed table sits in apps/admin-api/src/billing/eur-cash.spec.ts. The two helpers are separate
// copies (no shared package), so both suites must keep passing this exact table; it is what keeps the preview in the
// form equal to what the server books.
const VECTORS: Array<[eurMinor: number, rate: string, rsdMinor: number, why: string]> = [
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

function derive(eur: number, rate: string): number {
  const r = parseNbsRate(rate);
  if (!r.ok) throw new Error(r.error);
  return deriveRsdMinor(eur, r.e4);
}

describe('deriveRsdMinor', () => {
  it.each(VECTORS)('%j EUR minor at %s is %j RSD minor (%s)', (eur, rate, rsd) => {
    expect(derive(eur, rate)).toBe(rsd);
  });
});

describe('parseNbsRate', () => {
  it.each([
    ['117.2', '117.2000'],
    ['117,2', '117.2000'],
    [' 117,2345 ', '117.2345'],
    ['50', '50.0000'],
    ['300', '300.0000'],
  ])('reads %j as %j', (raw, text) => {
    const r = parseNbsRate(raw);
    expect(r.ok && r.text).toBe(text);
  });

  it.each(['', '  ', '49.9999', '300.0001', '117.12345', '117,2,3', '1e2', '-117', 'abc', '117.', '.5', '1.172,00', '0117.2'])('refuses %j in Serbian', (raw) => {
    const r = parseNbsRate(raw);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error.length).toBeGreaterThan(5);
  });
});
