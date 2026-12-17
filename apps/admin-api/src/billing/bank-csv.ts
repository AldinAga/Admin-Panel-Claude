import { createHash } from 'node:crypto';
import { unprocessable } from '../common/validation';
import type { Currency } from './billing-state';
import { CURRENCIES } from './billing-state';

// The one documented bank statement format (B13): UTF-8, header row, delimiter ; or , taken from the
// header, RFC 4180 quotes. Header names are exact (case aside), column order is free.
export const MAX_CSV_ROWS = 5000;

const REQUIRED = ['datum', 'iznos', 'valuta'] as const;
const GROUPED_INTEGER = /^\d{1,3}(\.\d{3})+$/;

export interface ParsedRow {
  // Position among the data rows of the file (debits count), so a line can be found in the original export.
  lineNo: number;
  bookedOn: string; // YYYY-MM-DD
  amountMinor: number; // always > 0 (debits are skipped)
  currency: Currency;
  payerName: string;
  payerAccount: string;
  reference: string;
  purpose: string;
  bankTxId: string | null;
  fingerprint: string;
}

// Serbian bank exports are still often Windows-1250: valid UTF-8 stays UTF-8, anything else is read as 1250
// (never as U+FFFD garbage). Needs the raw bytes, so the API takes them as base64 (contentBase64).
export function decodeBankCsvBytes(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1250').decode(bytes);
  }
}

// Whitespace and case in free text differ between two exports of the same transaction.
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

const sha256 =(s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

// B15 / review I3. With a bank id the line is identified by id + booked date + amount + currency: the
// same transaction in an overlapping export has all four equal (free text may be formatted differently,
// so it is left out), while a bank that reuses or restarts its ids (per-day running numbers) gives a
// different date or amount and is NOT a duplicate. Two lines in one file with the same id and the same
// date/amount/currency are one transaction listed twice. Without an id: the content plus the occurrence
// number of that exact content within the file, so two identical transfers on one day stay two lines.
// Fields are JSON-encoded, so a '|' or quote inside a text field cannot move a boundary (review M2).
export function fingerprint(
  row: Pick<ParsedRow, 'bookedOn' | 'amountMinor' | 'currency' | 'payerAccount' | 'reference' | 'purpose' | 'bankTxId'>,
  ordinal: number,
): string {
  if (row.bankTxId) return sha256(JSON.stringify(['tx', row.bankTxId, row.bookedOn, row.amountMinor, row.currency]));
  return sha256(JSON.stringify([row.bookedOn, row.amountMinor, row.currency, norm(row.payerAccount), norm(row.reference), norm(row.purpose), ordinal]));
}

// Same rules as admin-web toMinor (decimal comma or dot, grouped thousands, nothing ambiguous), plus a leading '-'.
export function parseAmountMinor(input: string): number {
  let raw = input.trim();
  // Debits come as -100,00, (100,00) or 100,00-.
  const paren = /^\((.*)\)$/s.exec(raw);
  if (paren) raw = paren[1].trim();
  const trailing = !paren && raw.endsWith('-');
  if (trailing) raw = raw.slice(0, -1).trim();
  const negative = Boolean(paren) || trailing || raw.startsWith('-');
  if (raw.startsWith('-')) raw = raw.slice(1).trim();
  if (raw === '') throw new Error('Iznos je obavezan.');
  if (!/^[\d.,]+$/.test(raw)) throw new Error('Iznos sme da sadrži samo cifre, tačku i zarez.');
  const commas = (raw.match(/,/g) ?? []).length;
  const dots = (raw.match(/\./g) ?? []).length;
  if (commas > 1) throw new Error('Iznos ima više od jednog decimalnog zareza.');
  let integerPart = raw;
  let decimalPart = '';
  let hasSeparator = false;
  if (commas === 1) {
    const [left, right] = raw.split(',');
    if (dots > 0 && !GROUPED_INTEGER.test(left)) throw new Error('Neispravno grupisanje hiljada.');
    integerPart = left.replace(/\./g, '');
    decimalPart = right;
    hasSeparator = true;
  } else if (dots === 1) {
    const [left, right] = raw.split('.');
    if (right.length === 3) throw new Error('Iznos je dvosmislen: koristite zarez za decimale.');
    integerPart = left;
    decimalPart = right;
    hasSeparator = true;
  } else if (dots > 1) {
    if (!GROUPED_INTEGER.test(raw)) throw new Error('Neispravno grupisanje hiljada.');
    integerPart = raw.replace(/\./g, '');
  }
  if (hasSeparator && decimalPart === '') throw new Error('Iznos ima prazan decimalni deo.');
  if (!/^\d+$/.test(integerPart) || (decimalPart !== '' && !/^\d+$/.test(decimalPart))) throw new Error('Neispravan iznos.');
  if (decimalPart.length > 2) throw new Error('Iznos može imati najviše dve decimale.');
  const minor = Number(integerPart) * 100 + Number(decimalPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) throw new Error('Iznos je prevelik.');
  return negative ? -minor : minor;
}

function parseDate(input: string): string {
  const s = input.trim();
  let y: number, m: number, d: number;
  const dmy = /^(\d{1,2})\.(\d{1,2})\.(\d{4})\.?$/.exec(s);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dmy) [d, m, y] = [Number(dmy[1]), Number(dmy[2]), Number(dmy[3])];
  else if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else throw new Error('Datum mora biti DD.MM.GGGG ili GGGG-MM-DD.');
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) throw new Error('Datum ne postoji.');
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

// RFC 4180 records; a quote inside a quoted field is doubled. Blank lines are dropped.
function splitRecords(text: string, delimiter: string): string[][] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  const endRecord = () => {
    record.push(field);
    field = '';
    if (!(record.length === 1 && record[0].trim() === '')) records.push(record);
    record = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === delimiter) {
      record.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRecord();
    } else field += c;
  }
  if (quoted) throw unprocessable('Navodnik na kraju datoteke nije zatvoren.', 'csv_invalid');
  if (field !== '' || record.length > 0) endRecord();
  return records;
}

export function parseBankCsv(content: string): { rows: ParsedRow[]; skippedDebits: number } {
  const text = content.replace(/^﻿/, '');
  // PostgreSQL text cannot hold a NUL; refuse it here instead of failing at the insert.
  if (text.includes('\u0000')) throw unprocessable('Datoteka sadrži nedozvoljen znak.', 'csv_invalid');
  const firstLine = text.split(/\r\n|\n|\r/, 1)[0] ?? '';
  if (firstLine.trim() === '') throw unprocessable('Red 1: datoteka je prazna ili nema zaglavlje.', 'csv_invalid');
  const delimiter = (firstLine.match(/;/g) ?? []).length >= (firstLine.match(/,/g) ?? []).length ? ';' : ',';
  const records = splitRecords(text, delimiter);
  const header = records[0].map((h) => h.trim().toLowerCase());
  for (const name of REQUIRED) {
    if (!header.includes(name)) throw unprocessable(`Red 1, kolona ${name}: nedostaje u zaglavlju.`, 'csv_invalid');
  }
  const data = records.slice(1);
  if (data.length === 0) throw unprocessable('Datoteka nema nijedan red sa podacima.', 'csv_invalid');
  if (data.length > MAX_CSV_ROWS) throw unprocessable(`Datoteka ima više od ${MAX_CSV_ROWS} redova.`, 'csv_invalid');

  const rows: ParsedRow[] = [];
  const seen = new Map<string, number>();
  let skippedDebits = 0;
  data.forEach((rec, idx) => {
    const lineNo = idx + 1;
    const at = (name: string): string => {
      const i = header.indexOf(name);
      return i < 0 ? '' : (rec[i] ?? '').trim();
    };
    const guard = <T>(column: string, fn: () => T): T => {
      try {
        return fn();
      } catch (e) {
        throw unprocessable(`Red ${lineNo + 1}, kolona ${column}: ${(e as Error).message}`, 'csv_invalid');
      }
    };
    const bookedOn = guard('datum', () => parseDate(at('datum')));
    const amount = guard('iznos', () => parseAmountMinor(at('iznos')));
    const currency = guard('valuta', () => {
      const v = at('valuta').toUpperCase();
      if (!(CURRENCIES as readonly string[]).includes(v)) throw new Error('Valuta mora biti RSD ili EUR.');
      return v as Currency;
    });
    if (amount < 0) {
      skippedDebits++;
      return;
    }
    if (amount === 0) throw unprocessable(`Red ${lineNo + 1}, kolona iznos: iznos mora biti veći od nule.`, 'csv_invalid');
    const base = {
      lineNo,
      bookedOn,
      amountMinor: amount,
      currency,
      payerName: at('uplatilac'),
      payerAccount: at('racun'),
      reference: at('poziv_na_broj'),
      purpose: at('svrha'),
      bankTxId: at('id_transakcije') || null,
    };
    const key = fingerprint(base, 0);
    const ordinal = (seen.get(key) ?? 0) + 1;
    seen.set(key, ordinal);
    rows.push({ ...base, fingerprint: fingerprint(base, ordinal) });
  });
  return { rows, skippedDebits };
}
