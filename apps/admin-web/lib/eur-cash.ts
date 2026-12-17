/**
 * Cash paid in EUR. The operator types the EUR amount and the NBS middle rate (RSD per 1 EUR); the RSD amount is
 * derived exactly as the server derives it (apps/admin-api/src/billing/eur-cash.ts): integers only, round half up
 * to the para. Both suites hold the same hand-computed table, so the preview equals what is booked.
 * BigInt is called, not written as a literal: this app compiles for ES2017.
 */

const RATE = /^\d{1,3}(\.\d{1,4})?$/;
const E4 = BigInt(10000);
const HALF = BigInt(5000);
const MIN_E4 = BigInt(500000); // 50.0000
const MAX_E4 = BigInt(3000000); // 300.0000

export type RateRead = { ok: true; e4: bigint; text: string } | { ok: false; error: string };

/** Reads `117,2` or `117.2` (at most 4 decimals, 50 to 300). `text` is what the API receives: dot, 4 decimals. */
export function parseNbsRate(raw: string): RateRead {
  const v = raw.trim().replace(',', '.');
  if (v === '') return { ok: false, error: 'Kurs je obavezan.' };
  if (!RATE.test(v)) return { ok: false, error: 'Kurs mora biti broj sa najviše 4 decimale (npr. 117,2000).' };
  const [whole, frac = ''] = v.split('.');
  const e4 = BigInt(whole) * E4 + BigInt(frac.padEnd(4, '0'));
  if (e4 < MIN_E4 || e4 > MAX_E4) return { ok: false, error: 'Kurs mora biti između 50 i 300 dinara za 1 EUR.' };
  return { ok: true, e4, text: `${e4 / E4}.${(e4 % E4).toString().padStart(4, '0')}` };
}

/** Euro cents times the rate = para, rounded half up. Throws when the result is not a safe integer. */
export function deriveRsdMinor(eurMinor: number, rateE4: bigint): number {
  const rsd = (BigInt(eurMinor) * rateE4 + HALF) / E4;
  const n = Number(rsd);
  if (!Number.isSafeInteger(n)) throw new Error('Izračunati iznos u dinarima je prevelik.');
  return n;
}
