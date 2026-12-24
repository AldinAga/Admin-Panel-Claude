import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import PermittedSidebar from '@/components/PermittedSidebar';

vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }));

let permissions: string[];
let roles: string[] = [];
beforeEach(() => {
  roles = [];
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ id: 'o', email: 'o@x', name: 'O', roles, permissions, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }),
          { status: 200 }
        )
    )
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderSidebar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<PermittedSidebar />, { wrapper });
}
const labels = () => within(screen.getByRole('navigation', { name: 'Glavna navigacija' })).getAllByRole('link').map((a) => a.textContent);

describe('PermittedSidebar', () => {
  it('hides Ključevi and Operateri (and the queue) from a support operator', async () => {
    permissions = ['client.read', 'installation.read', 'installation.revoke'];
    renderSidebar();
    await waitFor(() => expect(labels()).toContain('Klijenti'));
    expect(labels()).toEqual(['Kontrolna tabla', 'Klijenti', 'Proizvodi', 'Audit', 'Podešavanja']);
  });

  it('shows every section to an operator who holds all three permissions', async () => {
    permissions = ['key.rotate', 'operator.manage', 'outbox.manage'];
    renderSidebar();
    await waitFor(() => expect(labels()).toContain('Operateri'));
    expect(labels()).toEqual(['Kontrolna tabla', 'Klijenti', 'Proizvodi', 'Ključevi', 'Operateri', 'Red događaja', 'Audit', 'Podešavanja']);
  });

  it('shows Demo restorani to the owner role only, whatever permissions another role holds', async () => {
    permissions = ['key.rotate', 'operator.manage', 'outbox.manage', 'client.read'];
    roles = ['finance'];
    const { unmount } = renderSidebar();
    await waitFor(() => expect(labels()).toContain('Operateri'));
    expect(labels()).not.toContain('Demo restorani');
    unmount();

    roles = ['owner'];
    renderSidebar();
    await waitFor(() => expect(labels()).toContain('Demo restorani'));
  });

  it('shows only the ungated sections until the operator is known', () => {
    permissions = ['key.rotate'];
    renderSidebar();
    expect(labels()).not.toContain('Ključevi');
  });
});
