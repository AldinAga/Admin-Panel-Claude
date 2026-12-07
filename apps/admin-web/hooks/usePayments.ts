'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { invoicePageSchema, paymentPageSchema, paymentSchema } from '@/lib/schemas';

export type PaymentStatusFilter = 'posted' | 'reversed' | '';

export interface PaymentInput {
  clientId: string;
  amountMinor: number;
  currency: 'RSD' | 'EUR';
  receivedOn: string;
  reference?: string;
  note?: string;
  allocations: { invoiceId: string; amountMinor: number }[];
}

export function usePayments(clientId: string, status: PaymentStatusFilter, cursor?: string) {
  const params = new URLSearchParams();
  if (clientId) params.set('clientId', clientId);
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return useQuery({
    queryKey: ['payments', 'list', clientId || null, status || null, cursor ?? null],
    queryFn: () => api('GET', `payments${qs ? `?${qs}` : ''}`, { schema: paymentPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function usePayment(id: string) {
  return useQuery({
    queryKey: ['payments', 'detail', id],
    queryFn: () => api('GET', `payments/${encodeURIComponent(id)}`, { schema: paymentSchema }),
  });
}

/** The client's issued invoices, the candidates for an allocation. One page of 100 is enough for one client. */
export function useOpenInvoices(clientId: string) {
  return useQuery({
    queryKey: ['invoices', 'open-by-client', clientId],
    queryFn: () =>
      api('GET', `invoices?clientId=${encodeURIComponent(clientId)}&status=issued&limit=100`, { schema: invoicePageSchema }),
    enabled: clientId !== '',
  });
}

// A payment moves invoices, subscriptions and bank lines, so every list that shows them is refreshed.
function invalidateBilling(queryClient: ReturnType<typeof useQueryClient>) {
  for (const key of ['payments', 'invoices', 'subscriptions', 'bank-imports', 'bank-lines', 'billing-summary']) {
    void queryClient.invalidateQueries({ queryKey: [key] });
  }
}

export function useCreatePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PaymentInput) => api('POST', 'payments', { body: input, schema: paymentSchema }),
    onSuccess: () => invalidateBilling(queryClient),
  });
}

export function useReversePayment(id: string) {
  const queryClient = useQueryClient();
  return {
    /** Needs a fresh TOTP. Throws the ApiError so the code dialog can show it. */
    async reverse(reason: string, totp: string) {
      const payment = await api('POST', `payments/${encodeURIComponent(id)}/reverse`, { body: { reason }, totp, schema: paymentSchema });
      invalidateBilling(queryClient);
      return payment;
    },
  };
}

export { invalidateBilling };
