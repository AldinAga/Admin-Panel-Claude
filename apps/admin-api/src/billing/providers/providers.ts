import type { BillingConfig } from '../../config';
import { Mailer, NoopMailer } from './mailer';
import { NoopPdfRenderer, PdfRenderer } from './pdf-renderer';
import { NoopSefProvider, SefProvider } from './sef-provider';

import { ProviderError } from '../billing-state';
export { ProviderError };
export type { InvoiceForDelivery } from '../billing-state';

export interface Providers {
  sef: SefProvider;
  pdf: PdfRenderer;
  mailer: Mailer;
}

// The config parser already refused any name but "noop", so there is nothing to switch on yet.
// A provider call must end well before the 15-minute claim expiry, or a hang stalls the outbox and is
// written off as outcome_unknown anyway. The request may have arrived, so the code is outcome_unknown.
export const PROVIDER_TIMEOUT_MS = 60_000;
export function withProviderTimeout<T>(call: Promise<T>, ms = PROVIDER_TIMEOUT_MS): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError('outcome_unknown')), ms);
  });
  return Promise.race([call, timeout]).finally(() => clearTimeout(timer));
}

export function providersFrom(_config: BillingConfig): Providers {
  return { sef: new NoopSefProvider(), pdf: new NoopPdfRenderer(), mailer: new NoopMailer() };
}
