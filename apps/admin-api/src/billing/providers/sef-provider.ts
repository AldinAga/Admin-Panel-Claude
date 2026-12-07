import { InvoiceForDelivery, ProviderError } from '../billing-state';

export interface SefProvider {
  send(invoice: InvoiceForDelivery): Promise<{ sefId: string }>;
}

// Fails closed: with no real adapter an invoice must never look sent to SEF (B18).
export class NoopSefProvider implements SefProvider {
  async send(_invoice: InvoiceForDelivery): Promise<{ sefId: string }> {
    throw new ProviderError('sef_not_configured');
  }
}
