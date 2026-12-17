import { unprocessable } from '../common/validation';

// Cash paid in EUR. The operator enters the NBS middle rate (RSD per 1 EUR); the RSD amount is derived here and is
// the only amount that is allocated or credited. The EUR amount and the rate are kept on the payment as a record.
// The same arithmetic exists in apps/admin-web/lib/eur-cash.ts; both specs hold the same hand-computed table.

export const NBS_RATE_MIN_E4 = 500_000n; // 50.0000
export const NBS_RATE_MAX_E4 = 3_000_000n; // 300.0000

const RATE = /^\d{1,3}(\.\d{1,4})?$/;

// Strict on purpose: a string with a dot and at most 4 decimals. A JSON number, a comma or an exponent is refused,
// so no float ever reaches the money.
export function parseNbsRate(v: unknown): { e4: bigint; text: string } {
  if (typeof v !== 'string' || !RATE.test(v)) throw unprocessable('Kurs mora biti decimalni broj sa tačkom i najviše 4 decimale (npr. 117.2000).');
  const [whole, frac = ''] = v.split('.');
  const e4 = BigInt(whole) * 10_000n + BigInt(frac.padEnd(4, '0'));
  if (e4 < NBS_RATE_MIN_E4 || e4 > NBS_RATE_MAX_E4) throw unprocessable('Kurs mora biti između 50 i 300 dinara za 1 EUR.');
  return { e4, text: `${e4 / 10_000n}.${(e4 % 10_000n).toString().padStart(4, '0')}` };
}

// euro cents x (RSD per EUR) = para. Integers only: eurMinor * rate x 10^4, plus half, divided by 10^4 (round half up).
export function deriveRsdMinor(eurMinor: number, rateE4: bigint): number {
  const rsd = (BigInt(eurMinor) * rateE4 + 5_000n) / 10_000n;
  if (rsd > BigInt(Number.MAX_SAFE_INTEGER)) throw unprocessable('Izračunati iznos u dinarima je prevelik.');
  return Number(rsd);
}

// Off unless the value is exactly "true". Read per request, so the switch needs no restart of the tests.
export const eurCashEnabled = (env: NodeJS.ProcessEnv): boolean => env.BILLING_EUR_CASH === 'true';
