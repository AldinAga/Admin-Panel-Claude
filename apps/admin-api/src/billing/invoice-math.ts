// VAT of a net amount in minor units, rounded half up in integer arithmetic (B3). No float touches money.
export function vatOf(netMinor: number, bp: number): number {
  if (!Number.isSafeInteger(netMinor) || netMinor < 0) throw new Error('vatOf: net must be a non-negative safe integer');
  if (!Number.isInteger(bp) || bp < 0 || bp > 10_000) throw new Error('vatOf: bp must be an integer from 0 to 10000');
  const vat = (BigInt(netMinor) * BigInt(bp) + 5000n) / 10_000n;
  if (vat > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('vatOf: result is not a safe integer');
  return Number(vat);
}
