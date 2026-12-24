'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { invalidateBilling } from '@/lib/billing-keys';
import { invoicePageSchema, paymentPageSchema, paymentSchema } from '@/lib/schemas';

export type PaymentStatusFilter = 'posted' | 'reversed' | '';

interface PaymentInputBase {
  clientId: string;
  receivedOn: string;
  reference?: string;
  note?: string;
  allocations: { invoiceId: string; amountMinor: number }[];
}

/** RSD: the amount. EUR (cash): the EUR amount and the NBS rate; the server derives the RSD amount. */
export type PaymentInput =
  | (PaymentInputBase & { currency: 'RSD'; amountMinor: number })
  | (PaymentInputBase & { currency: 'EUR'; eurMinor: number; nbsRate: string });

export function usePayments(clientId: string, status: PaymentStatusFilter, cursor?: string) {
  const params = new URLSearchParams();
  if (clientId) params.set('clientId', clientId);
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params, '25');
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

export function useCreatePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: PaymentInput) => api('POST', 'payments', { body: input, schema: paymentSchema }),
    onSuccess: () => {
      void invalidateBilling(queryClient);
    },
  });
}

/** F9: moves part of a payment's unallocated credit onto one open invoice of the same client. */
export function useAllocateCredit(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { invoiceId: string; amountMinor: number }) =>
      api('POST', `payments/${encodeURIComponent(id)}/allocations`, { body: input, schema: paymentSchema }),
    // Also after a refusal: the credit or the invoice may have changed under the page.
    onSettled: () => {
      void invalidateBilling(queryClient);
    },
  });
}

export function useReversePayment(id: string) {
  const queryClient = useQueryClient();
  return {
    /** Needs a fresh TOTP. Throws the ApiError so the code dialog can show it. */
    async reverse(reason: string, totp: string) {
      try {
        return await api('POST', `payments/${encodeURIComponent(id)}/reverse`, { body: { reason }, totp, schema: paymentSchema });
      } finally {
        // Also after a refusal such as payment_reversed: the page on screen is stale and must be reloaded.
        void invalidateBilling(queryClient);
      }
    },
  };
}

export { invalidateBilling };
