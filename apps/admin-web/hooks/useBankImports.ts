'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { invalidateBilling } from '@/hooks/usePayments';
import { bankImportPageSchema, bankImportSchema, bankLinePageSchema, bankLineSchema, paymentSchema, postExactResultSchema } from '@/lib/schemas';

export type BankLineStatusFilter = 'suggested' | 'unmatched' | 'posted' | 'ignored' | 'duplicate' | '';

/** Server cap on the CSV content (admin-api answers 413 above it); checked here too so a big file sends nothing. */
export const MAX_IMPORT_BYTES = 524288;

export function useBankImports(cursor?: string) {
  return useQuery({
    queryKey: ['bank-imports', 'list', cursor ?? null],
    queryFn: () => api('GET', `bank-imports${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { schema: bankImportPageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useUploadBankImport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { filename: string; content: string }) => api('POST', 'bank-imports', { body: input, schema: bankImportSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['bank-imports'] }),
  });
}

export function useBankLines(importId: string, status: BankLineStatusFilter, cursor?: string) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  const qs = params.toString();
  return useQuery({
    queryKey: ['bank-lines', importId, status || null, cursor ?? null],
    queryFn: () => api('GET', `bank-imports/${encodeURIComponent(importId)}/lines${qs ? `?${qs}` : ''}`, { schema: bankLinePageSchema }),
    placeholderData: keepPreviousData,
  });
}

export function useBankLineActions(importId: string) {
  const queryClient = useQueryClient();
  const base = `bank-imports/${encodeURIComponent(importId)}`;
  return {
    async ignore(lineId: string) {
      const line = await api('POST', `${base}/lines/${encodeURIComponent(lineId)}/ignore`, { schema: bankLineSchema });
      invalidateBilling(queryClient);
      return line;
    },
    async post(lineId: string, body: { clientId: string; allocations: { invoiceId: string; amountMinor: number }[] }) {
      const payment = await api('POST', `${base}/lines/${encodeURIComponent(lineId)}/post`, { body, schema: paymentSchema });
      invalidateBilling(queryClient);
      return payment;
    },
    async postExact() {
      const result = await api('POST', `${base}/post-exact`, { schema: postExactResultSchema });
      invalidateBilling(queryClient);
      return result;
    },
  };
}
