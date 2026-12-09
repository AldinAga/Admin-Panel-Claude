import { DomainError } from '../common/errors';
import type * as schema from '../db/schema';

// Skeleton marker: every route and job of phase 4 answers this until its lane lands.
export const notImplemented = () => new DomainError('not_implemented', 'Ova funkcija još nije dovršena.', 501);

/** Every list route returns this shape; nextCursor is null on the last page. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

// The status unions of the phase 4 state table and the error codes of the wire contract.
// SQL CHECK constraints in 0014_billing.sql are the source of truth; these arrays type the code.

export const INVOICE_STATUSES = ['issued', 'paid', 'void', 'credited'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const SEF_STATUSES = ['not_applicable', 'pending', 'sending', 'sent', 'failed'] as const;
export type SefStatus = (typeof SEF_STATUSES)[number];

export const PDF_STATUSES = ['pending', 'sending', 'ready', 'failed'] as const;
export type PdfStatus = (typeof PDF_STATUSES)[number];

export const EMAIL_STATUSES = ['not_applicable', 'pending', 'sending', 'sent', 'failed'] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

export const DELIVERY_CHANNELS = ['sef', 'pdf', 'email'] as const;
export type DeliveryChannel = (typeof DELIVERY_CHANNELS)[number];

export const PAYMENT_STATUSES = ['posted', 'reversed'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const PAYMENT_SOURCES = ['manual', 'bank_import'] as const;
export type PaymentSource = (typeof PAYMENT_SOURCES)[number];

export const BANK_LINE_STATUSES = ['unmatched', 'suggested', 'posted', 'ignored', 'duplicate'] as const;
export type BankLineStatus = (typeof BANK_LINE_STATUSES)[number];

export const CURRENCIES = ['RSD', 'EUR'] as const;
export type Currency = (typeof CURRENCIES)[number];

export const INVOICE_MODES = ['next', 'renew'] as const;
export type InvoiceMode = (typeof INVOICE_MODES)[number];

// Every code the billing routes can answer with (wire contract), plus the provider error codes
// that end up in invoice.*_error.
export const BILLING_ERROR_CODES = [
  'validation_error',
  'not_implemented',
  'invoice_not_found',
  'subscription_not_found',
  'client_not_found',
  'payment_not_found',
  'invoice_exists',
  'not_billable',
  'seller_not_configured',
  'invoice_locked',
  'not_failed',
  'confirm_required',
  'invoice_void',
  'over_allocation',
  'currency_mismatch',
  'invoice_not_open',
  'client_mismatch',
  'payment_reversed',
  'import_exists',
  'payload_too_large',
  'csv_invalid',
  'line_not_open',
  'over_credit',
  'currency_unsupported',
  'credit_note_not_found',
  'credit_note_number_exhausted',
  'currency_not_supported',
  'client_number_invalid',
] as const;
export type BillingErrorCode = (typeof BILLING_ERROR_CODES)[number];

export const PROVIDER_ERROR_CODES = [
  'sef_not_configured',
  'pdf_not_configured',
  'email_not_configured',
  'no_recipient',
  'outcome_unknown',
  'pdf_unavailable',
] as const;
export type ProviderErrorCode = (typeof PROVIDER_ERROR_CODES)[number];

// What a provider throws; its code is stored in invoice.*_error and shown to the operator.
export class ProviderError extends Error {
  constructor(readonly code: ProviderErrorCode) {
    super(code);
    this.name = 'ProviderError';
  }
}

// The invoice row with its lines: everything a provider needs to send or render it.
export type InvoiceForDelivery = typeof schema.invoice.$inferSelect & {
  lines: Array<typeof schema.invoiceLine.$inferSelect>;
};
