import { parseBillingConfig } from '../../config';
import { NoopMailer } from './mailer';
import { NoopPdfRenderer } from './pdf-renderer';
import { providersFrom } from './providers';
import { NoopSefProvider } from './sef-provider';
import type { InvoiceForDelivery } from './providers';
import { ProviderError } from './providers';

const invoice = { id: 'i1', number: '2026-00001', lines: [] } as unknown as InvoiceForDelivery;

describe('Noop providers fail honestly', () => {
  it('SEF rejects with sef_not_configured', async () => {
    const err = await new NoopSefProvider().send(invoice).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('sef_not_configured');
  });

  it('PDF rejects with pdf_not_configured', async () => {
    const err = await new NoopPdfRenderer().render(invoice).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('pdf_not_configured');
  });

  it('mail rejects with email_not_configured', async () => {
    const err = await new NoopMailer().send({ to: 'a@b.rs', subject: 's', text: 't' }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).code).toBe('email_not_configured');
  });

  it('providersFrom returns the Noop set for the default config', () => {
    const p = providersFrom(parseBillingConfig({}));
    expect(p.sef).toBeInstanceOf(NoopSefProvider);
    expect(p.pdf).toBeInstanceOf(NoopPdfRenderer);
    expect(p.mailer).toBeInstanceOf(NoopMailer);
  });
});
