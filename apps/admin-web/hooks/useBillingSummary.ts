'use client';

import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { billingSummarySchema, invoicePageSchema, paymentPageSchema } from '@/lib/schemas';

const RECENT = 5;

export function useBillingSummary(clientId: string) {
  return useQuery({
    queryKey: ['billing', 'summary', clientId],
    queryFn: () => api('GET', `clients/${encodeURIComponent(clientId)}/billing-summary`, { schema: billingSummarySchema }),
  });
}

export function useRecentInvoices(clientId: string) {
  return useQuery({
    queryKey: ['billing', 'recent-invoices', clientId],
    queryFn: () => api('GET', `invoices?clientId=${encodeURIComponent(clientId)}&limit=${RECENT}`, { schema: invoicePageSchema }),
  });
}

export function useRecentPayments(clientId: string) {
  return useQuery({
    queryKey: ['billing', 'recent-payments', clientId],
    queryFn: () => api('GET', `payments?clientId=${encodeURIComponent(clientId)}&limit=${RECENT}`, { schema: paymentPageSchema }),
  });
}
