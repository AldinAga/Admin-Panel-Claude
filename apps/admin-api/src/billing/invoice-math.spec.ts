import { creditVatOf, vatOf } from './invoice-math';

describe('creditVatOf (credit note VAT share)', () => {
  const inv = { total: 1200, vat: 200 };
  it('is proportional to the invoice, half up', () => {
    expect(creditVatOf(600, inv, { amount: 0, vat: 0 })).toBe(100);
    expect(creditVatOf(100, inv, { amount: 0, vat: 0 })).toBe(17); // 16.67
    expect(creditVatOf(1, inv, { amount: 0, vat: 0 })).toBe(0);
  });
  it('is zero for a non-payer invoice', () => {
    expect(creditVatOf(600, { total: 1000, vat: 0 }, { amount: 0, vat: 0 })).toBe(0);
  });
  it('twelve credits of 100 add up to exactly the invoice VAT (the last one takes the remainder)', () => {
    let amount = 0;
    let vat = 0;
    for (let i = 0; i < 12; i++) {
      vat += creditVatOf(100, inv, { amount, vat });
      amount += 100;
    }
    expect(vat).toBe(200);
  });
  it('never takes more VAT than the invoice has left', () => {
    expect(creditVatOf(600, inv, { amount: 600, vat: 195 })).toBe(5);
    expect(creditVatOf(100, inv, { amount: 900, vat: 200 })).toBe(0);
  });
});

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
