import { DomainError } from '../common/errors';
import { decodeBankCsvBytes, parseAmountMinor, parseBankCsv } from './bank-csv';

const HEAD = 'datum;iznos;valuta;uplatilac;racun;poziv_na_broj;svrha;id_transakcije';

function csvError(content: string): DomainError {
  try {
    parseBankCsv(content);
  } catch (e) {
    expect(e).toBeInstanceOf(DomainError);
    return e as DomainError;
  }
  throw new Error('expected parseBankCsv to throw');
}

describe('parseBankCsv', () => {
  it('gives two identical lines two rows with different fingerprints', () => {
    const line = '05.12.2026;1.234,56;RSD;Pera;160-1-00;9712-2026-00042;Faktura;';
    const { rows } = parseBankCsv([HEAD, line, line].join('\n'));
    expect(rows).toHaveLength(2);
    expect(rows[0].fingerprint).not.toBe(rows[1].fingerprint);
    expect(rows.map((r) => r.lineNo)).toEqual([1, 2]);
    expect(rows[0]).toMatchObject({ bookedOn: '2026-12-05', amountMinor: 123456, currency: 'RSD', payerName: 'Pera', reference: '9712-2026-00042' });
  });

  const fp = (line: string) => parseBankCsv([HEAD, line].join('\n')).rows[0];

  it('keeps one fingerprint for the same bank id, date, amount and currency, whatever the free text says', () => {
    const a = fp('05.12.2026;10,00;RSD;A;1;1;x;TX-1');
    const b = fp('2026-12-05;10,00;RSD;B;2;2;y;TX-1');
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.bankTxId).toBe('TX-1');
  });

  it('does not treat a reused bank id with another date, amount or currency as the same line', () => {
    const base = fp('05.12.2026;10,00;RSD;A;1;1;x;1').fingerprint;
    expect(fp('06.12.2026;10,00;RSD;A;1;1;x;1').fingerprint).not.toBe(base);
    expect(fp('05.12.2026;11,00;RSD;A;1;1;x;1').fingerprint).not.toBe(base);
    expect(fp('05.12.2026;10,00;EUR;A;1;1;x;1').fingerprint).not.toBe(base);
  });

  it('cannot collide through a delimiter inside a text field', () => {
    const a = fp('05.12.2026;10,00;RSD;A;1;"a|b";c;');
    const b = fp('05.12.2026;10,00;RSD;A;1;a;"b|c";');
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it('accepts a comma delimiter, a BOM and CRLF', () => {
    const content = '﻿datum,iznos,valuta,poziv_na_broj\r\n2026-12-05,1234.56,EUR,111\r\n';
    const { rows } = parseBankCsv(content);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amountMinor: 123456, currency: 'EUR', reference: '111', bookedOn: '2026-12-05' });
  });

  it('reads quoted fields with the delimiter and a doubled quote inside', () => {
    const { rows } = parseBankCsv([HEAD, '05.12.2026;10,00;RSD;"Pera; ""Mika"" Peric";1;2;"Faktura; 2026";'].join('\n'));
    expect(rows[0].payerName).toBe('Pera; "Mika" Peric');
    expect(rows[0].purpose).toBe('Faktura; 2026');
  });

  it('skips and counts debits, keeps credits', () => {
    const { rows, skippedDebits } = parseBankCsv([HEAD, '05.12.2026;-500,00;RSD;;;;;', '05.12.2026;500,00;RSD;;;;;'].join('\n'));
    expect(skippedDebits).toBe(1);
    expect(rows).toHaveLength(1);
    expect(rows[0].lineNo).toBe(2);
  });

  it('treats (100,00) and 100,00- as debits like -100,00', () => {
    expect(parseAmountMinor('(100,00)')).toBe(-10000);
    expect(parseAmountMinor('100,00-')).toBe(-10000);
    expect(parseAmountMinor('-100,00')).toBe(-10000);
    const { rows, skippedDebits } = parseBankCsv([HEAD, '05.12.2026;(100,00);RSD;;;;;', '05.12.2026;100,00-;RSD;;;;;', '05.12.2026;100,00;RSD;;;;;'].join('\n'));
    expect(skippedDebits).toBe(2);
    expect(rows).toHaveLength(1);
    expect(() => parseAmountMinor('(100,00')).toThrow();
  });

  it('decodes valid UTF-8 as UTF-8 and anything else as Windows-1250, never as U+FFFD', () => {
    expect(decodeBankCsvBytes(Buffer.from('Šćž', 'utf8'))).toBe('Šćž');
    expect(decodeBankCsvBytes(Buffer.from([0x8a, 0xe6, 0x9e]))).toBe('Šćž');
  });

  it('keeps one fingerprint when free text differs only in spacing or case, and two for different text', () => {
    const a = fp('05.12.2026;10,00;RSD;A;1;9712-2026-00042;Faktura  2026;');
    const b = fp('05.12.2026;10,00;RSD;A;1; 9712-2026-00042 ;faktura 2026;');
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(fp('05.12.2026;10,00;RSD;A;1;9712-2026-00042;Faktura 2027;').fingerprint).not.toBe(a.fingerprint);
  });

  it('names the row and column of a bad value', () => {
    const e = csvError([HEAD, '05.12.2026;10,00;RSD;;;;;', '31.02.2026;10,00;RSD;;;;;'].join('\n'));
    expect(e.status).toBe(422);
    expect(e.code).toBe('csv_invalid');
    expect(e.message).toContain('Red 3, kolona datum');
  });

  it('rejects an ambiguous amount, an unknown currency and a zero credit', () => {
    expect(csvError([HEAD, '05.12.2026;12.345;RSD;;;;;'].join('\n')).message).toContain('kolona iznos');
    expect(csvError([HEAD, '05.12.2026;10,00;USD;;;;;'].join('\n')).message).toContain('kolona valuta');
    expect(csvError([HEAD, '05.12.2026;0,00;RSD;;;;;'].join('\n')).message).toContain('veći od nule');
  });

  it('rejects a missing required header, naming it', () => {
    expect(csvError('datum;valuta\n05.12.2026;RSD').message).toContain('iznos');
  });

  it('ignores unknown extra columns', () => {
    const { rows } = parseBankCsv('datum;iznos;valuta;nepoznato\n05.12.2026;10,00;RSD;zzz');
    expect(rows).toHaveLength(1);
  });

  it('accepts exactly 5000 data rows and refuses 5001', () => {
    const body = (n: number) => [HEAD, ...Array.from({ length: n }, (_, i) => `05.12.2026;${i + 1},00;RSD;;;;;`)].join('\n');
    expect(parseBankCsv(body(5000)).rows).toHaveLength(5000);
    expect(csvError(body(5001)).code).toBe('csv_invalid');
  });

  it('rejects an empty file and a header with no rows', () => {
    expect(csvError('').code).toBe('csv_invalid');
    expect(csvError('\n\n').code).toBe('csv_invalid');
    expect(csvError(HEAD).code).toBe('csv_invalid');
  });
});

describe('parseAmountMinor', () => {
  it.each([
    ['1.234,56', 123456],
    ['1234.56', 123456],
    ['1234', 123400],
    ['-500,00', -50000],
    ['0,5', 50],
    ['1.234.567', 123456700],
  ])('%s -> %d', (input, minor) => expect(parseAmountMinor(input)).toBe(minor));

  it.each(['12.345', '1,2,3', '1234.', '1,234,5', 'abc', '', '-', '1,234'])('rejects %j', (input) =>
    expect(() => parseAmountMinor(input)).toThrow(),
  );
});
