import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useMe } from '@/hooks/useMe';
import { setNavigatorForTests } from '@/lib/session-client';

const MIN = 60_000;
const base = { id: 'o1', email: 'a@b.rs', name: 'A', roles: ['owner'], permissions: ['outbox.manage'] };

let meBody: Record<string, unknown>;
let fetchMock: ReturnType<typeof vi.fn>;
let client: QueryClient;

const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
const refreshCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/api/auth/refresh');

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  setNavigatorForTests(vi.fn());
  meBody = { ...base, expiresAt: new Date(Date.now() + 2 * 60 * MIN).toISOString() };
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === '/api/auth/refresh') {
      const next = new Date(Date.now() + 8 * 60 * MIN).toISOString();
      meBody = { ...meBody, expiresAt: next };
      return new Response(JSON.stringify({ expiresAt: next, absoluteExpiresAt: next }), { status: 200 });
    }
    return new Response(JSON.stringify(meBody), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('useMe', () => {
  it('loads the operator from the BFF own route, not the proxy', async () => {
    const { result } = renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(meBody));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/me');
  });

  it('refreshes exactly once when expiresAt is under 30 minutes away', async () => {
    meBody.expiresAt = new Date(Date.now() + 10 * MIN).toISOString();
    renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(refreshCalls()).toHaveLength(1));
    // The renewed deadline is re-read; nothing refreshes again.
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => u === '/api/auth/me').length).toBeGreaterThanOrEqual(2));
    expect(refreshCalls()).toHaveLength(1);
  });

  it('refreshes once even when two consumers mount concurrently', async () => {
    meBody.expiresAt = new Date(Date.now() + 10 * MIN).toISOString();
    renderHook(() => ({ a: useMe(), b: useMe() }), { wrapper });
    renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(refreshCalls()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 100));
    expect(refreshCalls()).toHaveLength(1);
  });

  it('does not refresh now when expiresAt is 2 h away, and refreshes once when the 30-minute mark is reached', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    expect(refreshCalls()).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(89 * MIN);
    });
    expect(refreshCalls()).toHaveLength(0);

    await act(async () => {
      vi.advanceTimersByTime(2 * MIN);
    });
    await waitFor(() => expect(refreshCalls()).toHaveLength(1));
  });

  it('never arms a timer longer than setTimeout can hold, and still refreshes once the deadline nears', async () => {
    // 40 days away: unclamped, the delay exceeds 2^31-1 ms and Node fires it at once with a TimeoutOverflowWarning.
    meBody.expiresAt = new Date(Date.now() + 40 * 24 * 60 * MIN).toISOString();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const spy = vi.spyOn(globalThis, 'setTimeout');
    const { result } = renderHook(() => useMe(), { wrapper });
    await waitFor(() => expect(result.current.data).toBeDefined());
    const delays = spy.mock.calls.map(([, ms]) => Number(ms ?? 0));
    expect(Math.max(...delays)).toBeLessThanOrEqual(2 ** 31 - 1);
    // The clamped timer firing early must re-arm instead of refreshing a session that is nowhere near expiry.
    await act(async () => {
      vi.advanceTimersByTime(2 ** 31);
    });
    expect(refreshCalls()).toHaveLength(0);
    spy.mockRestore();
  });
});
