'use client';

import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { withPageSize } from '@/lib/prefs';
import { invalidateBilling } from '@/lib/billing-keys';
import type { BankLine } from '@/lib/schemas';
import { bankImportPageSchema, bankImportSchema, bankLinePageSchema, bankLineSchema, paymentSchema, postExactResultSchema } from '@/lib/schemas';

export type BankLineStatusFilter = 'suggested' | 'unmatched' | 'posted' | 'ignored' | 'duplicate' | '';

/** Server cap on the CSV content (admin-api answers 413 above it); checked here too so a big file sends nothing. */
export const MAX_IMPORT_BYTES = 524288;

export function useBankImports(cursor?: string) {
  return useQuery({
    queryKey: ['bank-imports', 'list', cursor ?? null],
    queryFn: () => {
      const qs = withPageSize(new URLSearchParams(cursor ? { cursor } : {}), '25').toString();
      return api('GET', `bank-imports${qs ? `?${qs}` : ''}`, { schema: bankImportPageSchema });
    },
    placeholderData: keepPreviousData,
  });
}

export function useUploadBankImport() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { filename: string; contentBase64: string }) => api('POST', 'bank-imports', { body: input, schema: bankImportSchema }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['bank-imports'] }),
  });
}

export function useBankLines(importId: string, status: BankLineStatusFilter, cursor?: string) {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  if (cursor) params.set('cursor', cursor);
  withPageSize(params, '25');
  const qs = params.toString();
  return useQuery({
    queryKey: ['bank-lines', importId, status || null, cursor ?? null],
    queryFn: () => api('GET', `bank-imports/${encodeURIComponent(importId)}/lines${qs ? `?${qs}` : ''}`, { schema: bankLinePageSchema }),
    placeholderData: keepPreviousData,
  });
}

// The server clamps a page to 100 lines and an import to 5000 CSV rows, so 50 pages is the most there can be;
// 100 is a guard against a cursor that never ends, not a limit an import can reach.
const ALL_PAGE = 100;
const MAX_PAGES = 100;

/** Every suggested line of the import, all pages: post-exact acts on the whole import, not on the page on screen. */
export async function fetchSuggestedLines(importId: string): Promise<BankLine[]> {
  const all: BankLine[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const qs = new URLSearchParams({ status: 'suggested', limit: String(ALL_PAGE) });
    if (cursor) qs.set('cursor', cursor);
    const result: { items: BankLine[]; nextCursor: string | null } = await api('GET', `bank-imports/${encodeURIComponent(importId)}/lines?${qs}`, { schema: bankLinePageSchema });
    all.push(...result.items);
    cursor = result.nextCursor;
    if (!cursor) return all;
  }
  throw new Error('Izvod ima više stavki nego što se može proveriti odjednom.');
}

export function useBankLineActions(importId: string) {
  const queryClient = useQueryClient();
  const base = `bank-imports/${encodeURIComponent(importId)}`;
  return {
    async ignore(lineId: string) {
      try {
        return await api('POST', `${base}/lines/${encodeURIComponent(lineId)}/ignore`, { schema: bankLineSchema });
      } finally {
        // Also after line_not_open: another operator may have acted on the line, so the row on screen is stale.
        void invalidateBilling(queryClient);
      }
    },
    async post(lineId: string, body: { clientId: string; allocations: { invoiceId: string; amountMinor: number }[] }) {
      try {
        return await api('POST', `${base}/lines/${encodeURIComponent(lineId)}/post`, { body, schema: paymentSchema });
      } finally {
        // Also after a refusal such as line_not_open: the line on screen is stale and must be reloaded.
        void invalidateBilling(queryClient);
      }
    },
    /** One batch of at most 500 lines; `after` continues where the previous batch's `next` stopped. */
    async postExact(after?: number) {
      try {
        return await api('POST', `${base}/post-exact${after === undefined ? '' : `?after=${after}`}`, { schema: postExactResultSchema });
      } finally {
        void invalidateBilling(queryClient);
      }
    },
  };
}
