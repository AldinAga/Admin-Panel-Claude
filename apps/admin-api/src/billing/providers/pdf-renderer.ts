import { InvoiceForDelivery, ProviderError } from '../billing-state';

export interface PdfRenderer {
  render(invoice: InvoiceForDelivery): Promise<{ ref: string }>;
}

// Fails closed: no PDF library ships in phase 4, so nothing is ever reported as rendered.
export class NoopPdfRenderer implements PdfRenderer {
  async render(_invoice: InvoiceForDelivery): Promise<{ ref: string }> {
    throw new ProviderError('pdf_not_configured');
  }
}
