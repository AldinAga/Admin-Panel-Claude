import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { useMe } from '@/hooks/useMe';

const me = { id: 'o1', email: 'a@b.rs', name: 'A', roles: ['owner'], permissions: ['outbox.manage'] };

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => new Response(JSON.stringify(me), { status: 200 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('useMe', () => {
  it('loads the operator from the BFF own route, not the proxy', async () => {
    const { result } = renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(me));
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('/api/auth/me');
  });
});
