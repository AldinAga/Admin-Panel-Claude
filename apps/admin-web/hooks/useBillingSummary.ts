'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { billingKeys } from '@/lib/billing-keys';
import { billingSummarySchema, invoicePageSchema, paymentPageSchema } from '@/lib/schemas';

const RECENT = 5;

export function useBillingSummary(clientId: string) {
  return useQuery({
    queryKey: billingKeys.summary(clientId),
    queryFn: () => api('GET', `clients/${encodeURIComponent(clientId)}/billing-summary`, { schema: billingSummarySchema }),
  });
}

export function useRecentInvoices(clientId: string) {
  return useQuery({
    queryKey: billingKeys.recentInvoices(clientId),
    queryFn: () => api('GET', `invoices?clientId=${encodeURIComponent(clientId)}&limit=${RECENT}`, { schema: invoicePageSchema }),
  });
}

export function useRecentPayments(clientId: string) {
  return useQuery({
    queryKey: billingKeys.recentPayments(clientId),
    queryFn: () => api('GET', `payments?clientId=${encodeURIComponent(clientId)}&limit=${RECENT}`, { schema: paymentPageSchema }),
  });
}
