import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useClients } from '@/hooks/useClients';
import { useProducts } from '@/hooks/useProducts';
import { setPrefs } from '@/lib/prefs';

afterEach(() => {
  setPrefs('reset');
  vi.unstubAllGlobals();
});

it('asks for the chosen page size in tables only, never for a dropdown', async () => {
  setPrefs({ pageSize: '25' });
  const fetchMock = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => createElement(QueryClientProvider, { client }, children);
  renderHook(
    () => {
      useProducts('active');
      useProducts('active', undefined, { table: true });
      useClients('active');
      useClients('active', undefined, { table: true });
    },
    { wrapper }
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  expect(fetchMock.mock.calls.map(([url]) => String(url)).sort()).toEqual([
    '/api/admin/clients?status=active',
    '/api/admin/clients?status=active&limit=25',
    '/api/admin/products?status=active',
    '/api/admin/products?status=active&limit=25',
  ]);
});
