'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { invalidateBilling } from '@/lib/billing-keys';
import { creditNoteSchema, invoiceDetailSchema, invoicePageSchema, retryDeliveryBodySchema, type RetryDeliveryBody } from '@/lib/schemas';

export interface InvoiceFilters {
  clientId: string;
  status: '' | 'issued' | 'paid' | 'void' | 'credited';
  overdue: boolean;
  sefFailed: boolean;
}

export function invoiceQuery(filters: InvoiceFilters, cursor?: string, limit?: number): string {
  const params = new URLSearchParams();
  if (filters.clientId) params.set('clientId', filters.clientId);
  if (filters.status) params.set('status', filters.status);
  if (filters.overdue) params.set('overdue', 'true');
  if (filters.sefFailed) params.set('sef', 'failed');
  if (limit) params.set('limit', String(limit));
  if (cursor) params.set('cursor', cursor);
  return params.toString();
}

/** Payment-reference model; the API stores the reference without it and the payer types it in its own field. */
export const REFERENCE_MODEL = '97';

/** `12202600042` -> `12-202600042` (control digits, then the invoice number's digits), without the model. */
export function formatReference(reference: string): string {
  return `${reference.slice(0, 2)}-${reference.slice(2)}`;
}

export function useInvoices(filters: InvoiceFilters, cursor?: string) {
  const size = withPageSize(new URLSearchParams(), '25').get('limit');
  const qs = invoiceQuery(filters, cursor, size ? Number(size) : undefined);
  return useQuery({
    queryKey: ['invoices', 'list', qs],
    queryFn: () => api('GET', `invoices${qs ? `?${qs}` : ''}`, { schema: invoicePageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useInvoice(id: string) {
  return useQuery({
    queryKey: ['invoices', 'detail', id],
    queryFn: () => api('GET', `invoices/${encodeURIComponent(id)}`, { schema: invoiceDetailSchema }),
  });
}

/** Billing numbers on the client card come from invoices too, so every write refreshes the same set a payment does. */
function useRefreshBilling() {
  const queryClient = useQueryClient();
  return () => invalidateBilling(queryClient);
}

export function useCreateInvoice() {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: (input: { subscriptionId: string; mode: 'next' | 'renew'; force?: boolean }) =>
      api('POST', 'invoices', { body: input, schema: invoiceDetailSchema }),
    onSuccess: refresh,
  });
}

export function useVoidInvoice(id: string) {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: ({ reason, totp }: { reason: string; totp: string }) =>
      api('POST', `invoices/${encodeURIComponent(id)}/void`, { body: { reason }, totp, schema: invoiceDetailSchema }),
    onSuccess: refresh,
  });
}

export function useRetryDelivery(id: string) {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: (body: RetryDeliveryBody) =>
      api('POST', `invoices/${encodeURIComponent(id)}/retry-delivery`, { body: retryDeliveryBodySchema.parse(body), schema: invoiceDetailSchema }),
    onSuccess: refresh,
  });
}

/** Credit note (knjižno odobrenje): amount in para, reason and a fresh TOTP, like a void. */
export function useIssueCreditNote(id: string) {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: ({ amountMinor, reason, totp }: { amountMinor: number; reason: string; totp: string }) =>
      api('POST', `invoices/${encodeURIComponent(id)}/credit-notes`, { body: { amountMinor, reason }, totp, schema: creditNoteSchema }),
    onSuccess: refresh,
  });
}
