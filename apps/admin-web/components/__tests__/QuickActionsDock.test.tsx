import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import QuickActionsDock from '@/components/QuickActionsDock';

let pathname = '/dashboard';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

let permissions: string[];
beforeEach(() => {
  pathname = '/dashboard';
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              id: 'o',
              email: 'o@x',
              name: 'O',
              roles: [],
              permissions,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            }),
            { status: 200 }
          )
      )
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderDock() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<QuickActionsDock />, { wrapper });
}
const actions = () => screen.queryAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')]);

describe('QuickActionsDock', () => {
  it('shows nothing until the operator is known, so a restricted operator never sees a flash of actions', () => {
    permissions = ['client.write'];
    renderDock();
    expect(screen.queryByRole('navigation', { name: 'Brze akcije' })).not.toBeInTheDocument();
  });

  it('offers every action to an operator holding all the write permissions', async () => {
    permissions = ['client.write', 'subscription.write', 'installation.create'];
    renderDock();
    await waitFor(() => expect(screen.getByRole('navigation', { name: 'Brze akcije' })).toBeInTheDocument());
    expect(actions()).toEqual([
      ['＋ Klijent', '/clients?new=1'],
      ['＋ Pretplata', '/clients'],
      ['Pozivnica', '/clients'],
      ['＋ Instalacija', '/clients'],
    ]);
  });

  it('hides each action the operator lacks the permission for', async () => {
    permissions = ['client.write', 'installation.create'];
    renderDock();
    await waitFor(() => expect(actions().length).toBeGreaterThan(0));
    expect(actions().map(([label]) => label)).toEqual(['＋ Klijent', '＋ Instalacija']);
  });

  it('renders no dock at all for a read-only operator', async () => {
    permissions = ['client.read'];
    renderDock();
    // Wait for `me` to resolve, then assert the dock is still absent.
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('navigation', { name: 'Brze akcije' })).not.toBeInTheDocument();
  });

  it('points subscription actions at the open client and invite/installation at the open subscription', async () => {
    permissions = ['client.write', 'subscription.write', 'installation.create'];
    pathname = '/clients/c-1';
    const first = renderDock();
    await waitFor(() => expect(actions().length).toBe(4));
    expect(actions()[1]).toEqual(['＋ Pretplata', '/clients/c-1/subscriptions/new']);
    first.unmount();

    pathname = '/subscriptions/s-9';
    renderDock();
    await waitFor(() => expect(actions().length).toBe(4));
    expect(actions()[2]).toEqual(['Pozivnica', '/subscriptions/s-9?action=invite']);
    expect(actions()[3]).toEqual(['＋ Instalacija', '/subscriptions/s-9?action=installation']);
  });
});
