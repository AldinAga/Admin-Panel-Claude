'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { invoiceDetailSchema, invoicePageSchema } from '@/lib/schemas';

export interface InvoiceFilters {
  clientId: string;
  status: '' | 'issued' | 'paid' | 'void';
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

/** `12202600042` -> `97 12-202600042` (model 97, control digits, then the invoice number's digits). */
export function formatReference(reference: string): string {
  return `97 ${reference.slice(0, 2)}-${reference.slice(2)}`;
}

export function useInvoices(filters: InvoiceFilters, cursor?: string) {
  const qs = invoiceQuery(filters, cursor);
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

/** Billing numbers on the client card come from invoices too, so every write refreshes both prefixes. */
function useRefreshBilling() {
  const queryClient = useQueryClient();
  return () => Promise.all([queryClient.invalidateQueries({ queryKey: ['invoices'] }), queryClient.invalidateQueries({ queryKey: ['billing'] })]);
}

export function useCreateInvoice() {
  const refresh = useRefreshBilling();
  return useMutation({
    mutationFn: (input: { subscriptionId: string; mode: 'next' | 'renew' }) =>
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
    mutationFn: (channel: 'sef' | 'pdf' | 'email') =>
      api('POST', `invoices/${encodeURIComponent(id)}/retry-delivery`, { body: { channel }, schema: invoiceDetailSchema }),
    onSuccess: refresh,
  });
}
