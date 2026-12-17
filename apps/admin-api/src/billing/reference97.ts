// Payment reference, NBS model 97 (poziv na broj). The control number is 98 minus the remainder
// modulo 97 of the digits followed by "00", written in front of the digits. Worked example and
// rule: https://www.nbs.rs/export/sites/NBS_site/documents/propisi/propisi-ps/pp_instrumenti_prilog2.pdf (tacka 8).
// Invoice references only use digits, so the letter conversion table of the rule is not needed.

const control = (digits: string): string => String(98n - (BigInt(`${digits}00`) % 97n)).padStart(2, '0');

/** `base` is the invoice number's digits (YYYYNNNNN); the result is the control digits plus the base. */
export function reference97(base: string): string {
  if (!/^[0-9]+$/.test(base)) throw new Error('reference97: the base must be digits only');
  return control(base) + base;
}

/**
 * Base of an invoice's payment reference: the client number to 6 digits, then the invoice number's digits
 * (CCCCCCYYYYNNNNN, 15 digits). The client part ties the payment to the client; the invoice part keeps the
 * reference unique per invoice. Fixed width, so a reference never reads as another length.
 */
export function clientReferenceBase(clientNumber: number, invoiceNumber: string): string {
  if (!Number.isInteger(clientNumber) || clientNumber < 1 || clientNumber > 999_999) {
    throw new Error(`reference97: the client number must be an integer from 1 to 999999, got ${clientNumber}`);
  }
  if (!/^[0-9]{4}-[0-9]{5}$/.test(invoiceNumber)) throw new Error(`reference97: the invoice number must look like YYYY-NNNNN, got "${invoiceNumber}"`);
  return String(clientNumber).padStart(6, '0') + invoiceNumber.replace('-', '');
}

// Invoices issued before client numbers have 11-digit references (control + YYYYNNNNN); new ones have 17.
const LENGTHS = [11, 17] as const;

/** True when the first two digits are the correct control number of the rest. */
export function isValidReference97(ref: string): boolean {
  return /^[0-9]+$/.test(ref) && (LENGTHS as readonly number[]).includes(ref.length) && control(ref.slice(2)) === ref.slice(0, 2);
}

// Bank statements print the reference as "97 CC-..." or without the model. The model prefix is dropped
// only when exactly a whole reference (11 or 17 digits) remains, so a reference whose control digits are 97 survives.
export function normaliseReference(raw: string): string {
  const digits = raw.replace(/[\s-]/g, '');
  return /^97([0-9]{11}|[0-9]{17})$/.test(digits) ? digits.slice(2) : digits;
}
