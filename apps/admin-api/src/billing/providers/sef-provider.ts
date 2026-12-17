import { InvoiceForDelivery, ProviderError } from '../billing-state';

// What SEF needs to book a credit note: the note itself and the invoice it corrects.
export interface CreditNoteForDelivery {
  id: string;
  number: string;
  // Gross amount, split into tax base and VAT at the invoice's rate (basis points; 0 for a non-payer).
  amountMinor: number;
  netMinor: number;
  vatMinor: number;
  vatRateBp: number;
  currency: string;
  reason: string;
  invoiceNumber: string;
}

export interface SefProvider {
  send(invoice: InvoiceForDelivery): Promise<{ sefId: string }>;
  // Optional so an adapter that predates credit notes (and every hand-built test double) still type-checks;
  // a missing method is treated as "not configured". The worker sends the same note again after a `failed` or
  // outcome_unknown attempt, so an adapter must use `note.id` as the idempotency key and answer a repeat with the
  // existing document's sefId.
  sendCreditNote?(note: CreditNoteForDelivery): Promise<{ sefId: string }>;
}

// Fails closed: with no real adapter an invoice must never look sent to SEF (B18).
export class NoopSefProvider implements SefProvider {
  async send(_invoice: InvoiceForDelivery): Promise<{ sefId: string }> {
    throw new ProviderError('sef_not_configured');
  }
  async sendCreditNote(_note: CreditNoteForDelivery): Promise<{ sefId: string }> {
    throw new ProviderError('sef_not_configured');
  }
}
