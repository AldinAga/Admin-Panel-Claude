// VAT inside a credit note of `amount` (gross): the invoice's VAT in proportion, half up. The credit that uses up the
// invoice takes exactly what is left, so the notes of one invoice never carry more VAT than the invoice.
export function creditVatOf(amount: number, invoice: { total: number; vat: number }, credited: { amount: number; vat: number }): number {
  const left = invoice.vat - credited.vat;
  const share = amount === invoice.total - credited.amount ? left : Number((BigInt(amount) * BigInt(invoice.vat) * 2n + BigInt(invoice.total)) / (2n * BigInt(invoice.total)));
  return Math.max(0, Math.min(share, left, amount));
}

// VAT of a net amount in minor units, rounded half up in integer arithmetic (B3). No float touches money.
export function vatOf(netMinor: number, bp: number): number {
  if (!Number.isSafeInteger(netMinor) || netMinor < 0) throw new Error('vatOf: net must be a non-negative safe integer');
  if (!Number.isInteger(bp) || bp < 0 || bp > 10_000) throw new Error('vatOf: bp must be an integer from 0 to 10000');
  const vat = (BigInt(netMinor) * BigInt(bp) + 5000n) / 10_000n;
  if (vat > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('vatOf: result is not a safe integer');
  return Number(vat);
}
