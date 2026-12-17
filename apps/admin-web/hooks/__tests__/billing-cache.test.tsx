import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { useBillingSummary, useRecentInvoices, useRecentPayments } from '@/hooks/useBillingSummary';
import { invalidateBilling } from '@/hooks/usePayments';

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const summary = { currencies: [], openInvoices: 0, overdueInvoices: 0, lastPaymentOn: null };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('invalidateBilling', () => {
  it('refetches the client billing card (summary, recent invoices, recent payments) after a payment write', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const path = new URL(url, 'http://x').pathname;
      if (path.endsWith('/billing-summary')) return json(summary);
      return json({ items: [], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
    renderHook(
      () => {
        useBillingSummary('c-1');
        useRecentInvoices('c-1');
        useRecentPayments('c-1');
      },
      { wrapper }
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));

    await invalidateBilling(qc);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(6));
  });
});
