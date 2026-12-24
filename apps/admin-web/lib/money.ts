/**
 * Money helpers. Amounts are integer minor units (para) everywhere; strings
 * are parsed digit by digit so no float ever touches a price.
 */
import { getPrefs } from '@/lib/prefs';

const GROUPED_INTEGER = /^\d{1,3}(\.\d{3})+$/;

/**
 * Parses operator input such as `1.234,56`, `1234,56`, `1234.56` or `1234`.
 * Throws on anything ambiguous or lossy rather than guessing: a wrong price
 * saved silently is worse than a form error.
 */
export function toMinor(input: string): number {
  // A no-break space is the other thousands separator this panel can show, so a copied amount still parses.
  // Only between proper groups: anything else stays and is rejected below.
  const raw = input.replace(/(?<=(?<!\d)\d{1,3})\u00a0(?=\d{3}(?!\d))/g, '').trim();
  if (raw === '') throw new Error('Iznos je obavezan.');
  if (!/^[\d.,]+$/.test(raw)) throw new Error('Iznos sme da sadrži samo cifre, tačku i zarez.');

  let integerPart: string;
  let decimalPart = '';
  let hasSeparator = false;

  const commaCount = (raw.match(/,/g) ?? []).length;
  const dotCount = (raw.match(/\./g) ?? []).length;

  if (commaCount > 1) throw new Error('Iznos ima više od jednog decimalnog zareza.');

  if (commaCount === 1) {
    // Comma is the decimal separator; any dots before it must be thousands groups.
    const [left, right] = raw.split(',');
    if (dotCount > 0 && !GROUPED_INTEGER.test(left)) throw new Error('Neispravno grupisanje hiljada.');
    integerPart = left.replace(/\./g, '');
    decimalPart = right;
    hasSeparator = true;
  } else if (dotCount === 1) {
    const [left, right] = raw.split('.');
    // "12.345" could be 12 dinars 345 para or twelve thousand three hundred forty-five.
    if (right.length === 3) throw new Error('Iznos je dvosmislen: koristite zarez za decimale (12,345 nije dozvoljeno).');
    integerPart = left;
    decimalPart = right;
    hasSeparator = true;
  } else if (dotCount > 1) {
    if (!GROUPED_INTEGER.test(raw)) throw new Error('Neispravno grupisanje hiljada.');
    integerPart = raw.replace(/\./g, '');
  } else {
    integerPart = raw;
  }

  // A trailing separator ("1234.") is an unfinished number, not 1234.
  if (hasSeparator && decimalPart === '') throw new Error('Iznos ima prazan decimalni deo.');
  if (!/^\d+$/.test(integerPart)) throw new Error('Neispravan iznos.');
  if (decimalPart !== '' && !/^\d+$/.test(decimalPart)) throw new Error('Neispravan iznos.');
  if (decimalPart.length > 2) throw new Error('Iznos može imati najviše dve decimale.');

  const minor = Number(integerPart) * 100 + Number(decimalPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) throw new Error('Iznos je prevelik.');
  return minor;
}

/** `123456` -> `1.234,56 RSD` (Serbian grouping: dot for thousands, comma for decimals). */
export function formatMoney(minor: number, currency: 'RSD' | 'EUR'): string {
  const negative = minor < 0;
  const abs = Math.abs(Math.trunc(minor));
  const whole = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, getPrefs().thousands === 'space' ? '\u00a0' : '.');
  const fraction = (abs % 100).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${whole},${fraction} ${currency}`;
}

export const formatRsd = (minor: number): string => formatMoney(minor, 'RSD');
