import { isValidReference97, normaliseReference, reference97 } from './reference97';

describe('reference97 (NBS model 97)', () => {
  // Published example: NBS, "Odluka o ... platnim nalozima", Prilog 2, tacka 8
  // https://www.nbs.rs/export/sites/NBS_site/documents/propisi/propisi-ps/pp_instrumenti_prilog2.pdf
  // The digit string 567812154820012 gets "00" appended (56781215482001200); 98 minus its remainder
  // modulo 97 is the control number 54, written in front of the digits.
  it('matches the worked example of the NBS instruction', () => {
    expect(reference97('567812154820012')).toBe('54567812154820012');
  });

  // Recomputed by hand-run bigint script, remainder method; each (base + control) mod 97 is 1.
  it.each([
    ['123412', '14123412'], // NBS IPS QR example |RO:9714123412
    ['0', '980'],
    ['000000001', '95000000001'],
    ['202600042', '32202600042'],
  ])('real vector %s -> %s', (base, ref) => expect(reference97(base)).toBe(ref));

  // Control digits 02-09 start with a zero, the case a bank export loses when it stores a number.
  it.each([
    ['202600052', '02202600052'],
    ['202600084', '03202600084'],
    ['202600019', '04202600019'],
    ['202600051', '05202600051'],
    ['202600083', '06202600083'],
    ['202600018', '07202600018'],
    ['202600050', '08202600050'],
    ['202600082', '09202600082'],
  ])('keeps the leading zero of control digits: %s -> %s', (base, ref) => {
    expect(reference97(base)).toBe(ref);
    expect(isValidReference97(ref)).toBe(true);
  });

  it('keeps leading zeros of the base', () => {
    const ref = reference97('000000001');
    expect(ref).toHaveLength(11);
    expect(ref.slice(2)).toBe('000000001');
  });

  it('gives an 11-digit reference for an invoice number base, and every one passes the independent check', () => {
    const bases = ['202600001', '202600042', '202699999', '203000007', '202500100', '200000000'];
    expect(bases.length).toBeGreaterThanOrEqual(6);
    for (const base of bases) {
      const ref = reference97(base);
      expect(ref).toMatch(/^[0-9]{11}$/);
      expect(ref.slice(2)).toBe(base);
      // Independent oracle: digits followed by the control number leave remainder 1 modulo 97.
      expect(BigInt(ref.slice(2) + ref.slice(0, 2)) % 97n).toBe(1n);
      expect(isValidReference97(ref)).toBe(true);
    }
  });

  it('rejects a base that is not digits', () => {
    expect(() => reference97('2026A0042')).toThrow();
    expect(() => reference97('')).toThrow();
  });

  it('detects wrong control digits and wrong lengths', () => {
    const ref = reference97('202600042');
    const wrong = (Number(ref.slice(0, 2)) % 98) + 1;
    expect(isValidReference97(String(wrong).padStart(2, '0') + ref.slice(2))).toBe(false);
    expect(isValidReference97(ref.slice(1))).toBe(false);
    expect(isValidReference97('abc')).toBe(false);
  });
});

describe('normaliseReference', () => {
  it('strips spaces, dashes and the model prefix 97 when 13 digits remain', () => {
    const ref = reference97('202600042');
    expect(ref).toBe('32202600042');
    expect(normaliseReference(`97 ${ref.slice(0, 2)}-${ref.slice(2)}`)).toBe(ref);
    expect(normaliseReference('9732202600042')).toBe(ref);
  });

  it('keeps control digits 97 of an 11-digit reference', () => {
    expect(normaliseReference('97202600042')).toBe('97202600042');
    expect(normaliseReference('97 202600042')).toBe('97202600042');
  });

  it('leaves other digit strings alone', () => {
    expect(normaliseReference(' 32-202600042 ')).toBe('32202600042');
    expect(normaliseReference('')).toBe('');
  });
});
