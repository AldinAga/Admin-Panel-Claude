import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let search = '';
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/installations',
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import InstallationsPage from '@/app/(dashboard)/installations/page';

const row = (over: Record<string, unknown>) => ({
  id: 'i-1',
  subscriptionId: 's-1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productKey: 'pos',
  kind: 'on_prem',
  name: 'Restoran Centar',
  status: 'active',
  version: '1.4.2',
  releaseChannel: 'stable',
  lastHeartbeatAt: '2026-10-10T09:30:00.000Z',
  createdAt: '2026-10-01T10:00:00.000Z',
  latestRevision: 5,
  latestValidUntil: '2026-11-01T00:00:00.000Z',
  licenceState: 'valid',
  licenceCause: 'Licenca je u roku.',
  ...over,
});
const product = { id: 'p-1', createdAt: '2026-10-01T00:00:00.000Z', key: 'pos', name: 'Ugostiteljski POS', status: 'active', defaultExpiryMode: 'hard_lock', deliveryKinds: ['on_prem'], leaseDays: 30, graceDays: 7 };
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

let fetchMock: ReturnType<typeof vi.fn>;
let pages: Record<string, { items: unknown[]; nextCursor: string | null }>;
const listCalls = () => fetchMock.mock.calls.map(([u]) => new URL(String(u), 'http://x')).filter((u) => u.pathname === '/api/admin/installations');

beforeEach(() => {
  search = '';
  replace.mockClear();
  pages = {
    '': {
      items: [
        row({ id: 'i-1' }),
        row({ id: 'i-2', name: 'Kasa 2', licenceState: 'grace', licenceCause: 'Odlaganje traje.' }),
        row({ id: 'i-3', name: 'Kasa 3', licenceState: 'locked', licenceCause: 'Pretplata je suspendovana.', status: 'revoked' }),
        row({ id: 'i-4', name: 'Nova', status: 'pending', licenceState: null, licenceCause: null, latestRevision: null, latestValidUntil: null }),
      ],
      nextCursor: 'next-1',
    },
    'next-1': { items: [row({ id: 'i-5', name: 'Poslednja', licenceState: 'expired' })], nextCursor: null },
  };
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/products') return json({ items: [product], nextCursor: null });
    if (u.pathname === '/api/admin/installations') return json(pages[u.searchParams.get('cursor') ?? ''] ?? { items: [], nextCursor: null });
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InstallationsPage />
    </QueryClientProvider>,
  );
}

describe('Instalacije list', () => {
  it('shows every installation with its licence state badge, and "Bez licence" when there is none', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Instalacije' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(4);
    const badge = (i: number) => within(rows[i]).queryByText(/^(Važi|Odlaganje|Istekla|Zaključana)$/);
    expect(badge(0)).toHaveAttribute('data-licence-state', 'valid');
    expect(badge(1)).toHaveAttribute('data-licence-state', 'grace');
    expect(badge(2)).toHaveAttribute('data-licence-state', 'locked');
    expect(within(rows[3]).getByText('Bez licence')).toBeInTheDocument();
    expect(within(rows[0]).getByRole('link', { name: 'Restoran Centar' })).toHaveAttribute('href', '/installations/i-1');
    expect(within(rows[0]).getByRole('link', { name: 'Klijent 1' })).toHaveAttribute('href', '/clients/c-1');
    // The cause sentence is on the cell, not recomputed by the page.
    expect(within(rows[2]).getByText('Zaključana').closest('td')).toHaveAttribute('title', 'Pretplata je suspendovana.');
  });

  it('sends the filters from the address to the API and lists the products to pick from', async () => {
    search = 'status=active&licenceState=grace&productId=p-1&clientId=c-1';
    renderPage();
    await screen.findByRole('table', { name: 'Instalacije' });
    const q = listCalls()[0].searchParams;
    expect([q.get('status'), q.get('licenceState'), q.get('productId'), q.get('clientId')]).toEqual(['active', 'grace', 'p-1', 'c-1']);
    expect(await screen.findByRole('option', { name: 'Ugostiteljski POS' })).toBeInTheDocument();
    expect(screen.getByLabelText('Stanje licence')).toHaveValue('grace');
  });

  it('ignores a made-up filter value instead of sending it', async () => {
    search = 'status=archived&licenceState=zakljucana';
    renderPage();
    await screen.findByRole('table', { name: 'Instalacije' });
    const q = listCalls()[0].searchParams;
    expect([q.get('status'), q.get('licenceState')]).toEqual([null, null]);
  });

  it('changing a filter writes it to the address and keeps the others', async () => {
    search = 'status=active';
    renderPage();
    await screen.findByRole('table', { name: 'Instalacije' });
    fireEvent.change(screen.getByLabelText('Stanje licence'), { target: { value: 'locked' } });
    expect(replace).toHaveBeenCalledWith('/installations?status=active&licenceState=locked');
  });

  it('a client filter can be dropped', async () => {
    search = 'clientId=c-1&status=active';
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Prikaži sve klijente' }));
    expect(replace).toHaveBeenCalledWith('/installations?status=active');
  });

  it('pages forward with the cursor from the API', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Instalacije' });
    const nav = screen.getByRole('navigation', { name: 'Straničenje – Instalacije' });
    fireEvent.click(within(nav).getByRole('button', { name: /sledeć/i }));
    expect(await screen.findByText('Poslednja')).toBeInTheDocument();
    await waitFor(() => expect(listCalls().some((u) => u.searchParams.get('cursor') === 'next-1')).toBe(true));
  });

  it('says so when nothing matches', async () => {
    pages[''] = { items: [], nextCursor: null };
    renderPage();
    expect(await screen.findByText('Nema instalacija za izabrane filtere.')).toBeInTheDocument();
  });
});
