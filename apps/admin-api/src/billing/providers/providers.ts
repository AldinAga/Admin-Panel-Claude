import type { BillingConfig } from '../../config';
import { Mailer, NoopMailer } from './mailer';
import { NoopPdfRenderer, PdfRenderer } from './pdf-renderer';
import { NoopSefProvider, SefProvider } from './sef-provider';

export { ProviderError } from '../billing-state';
export type { InvoiceForDelivery } from '../billing-state';

export interface Providers {
  sef: SefProvider;
  pdf: PdfRenderer;
  mailer: Mailer;
}

// The config parser already refused any name but "noop", so there is nothing to switch on yet.
export function providersFrom(_config: BillingConfig): Providers {
  return { sef: new NoopSefProvider(), pdf: new NoopPdfRenderer(), mailer: new NoopMailer() };
}
