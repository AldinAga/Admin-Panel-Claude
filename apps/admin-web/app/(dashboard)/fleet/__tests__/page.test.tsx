import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/fleet',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import FleetPage from '@/app/(dashboard)/fleet/page';

const item = (n: number, over: Record<string, unknown> = {}) => ({
  installationId: `i-${n}`,
  name: `Kasa ${n}`,
  clientId: `c-${n}`,
  clientName: `Klijent ${n}`,
  productId: 'p-1',
  productKey: 'pos',
  kind: 'on_prem',
  status: 'active',
  version: '1.4.2',
  releaseChannel: 'stable',
  protocolVersion: 3,
  lastHeartbeatAt: '2026-12-07T10:00:00.000Z',
  silentSince: null,
  lastBackupAt: null,
  lastUpdateResult: null,
  latestValidUntil: null,
  targetVersion: null,
  warnings: [],
  ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

let fleetResponse: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  fleetResponse = () => json({ items: [item(1, { warnings: ['silent', 'stale_backup'] }), item(2)], nextCursor: 'cur-2' });
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/fleet') return fleetResponse();
    if (u.pathname === '/api/admin/products') {
      return json({
        items: [{ id: 'p-1', createdAt: '2026-10-01T00:00:00.000Z', key: 'pos', name: 'Ugostiteljski POS', status: 'active', defaultExpiryMode: 'hard_lock', deliveryKinds: ['on_prem'], leaseDays: 30, graceDays: 7 }],
        nextCursor: null,
      });
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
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
      <FleetPage />
    </QueryClientProvider>
  );
}
const fleetCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/fleet'));

describe('FleetPage', () => {
  it('lists installations with a link, the client and one badge per warning', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Flota instalacija' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByRole('link', { name: 'Kasa 1' })).toHaveAttribute('href', '/installations/i-1');
    expect(within(rows[0]).getByText('Klijent 1')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Utihnula')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Zastareo backup')).toBeInTheDocument();
    expect(within(rows[1]).queryByText('Utihnula')).toBeNull();
  });

  it('reads the filters from the URL and sends them to the API', async () => {
    params = new URLSearchParams('state=silent&warning=stale_backup&productId=p-1');
    renderPage();
    await screen.findByRole('table', { name: 'Flota instalacija' });
    const call = fleetCalls()[0];
    expect(call).toContain('state=silent');
    expect(call).toContain('warning=stale_backup');
    expect(call).toContain('productId=p-1');
  });

  it('puts a changed warning filter in the URL', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Flota instalacija' });
    fireEvent.change(screen.getByLabelText('Upozorenje'), { target: { value: 'stale_backup' } });
    expect(replace).toHaveBeenCalledWith('/fleet?warning=stale_backup');
  });

  it('asks for the next page with the cursor', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Flota instalacija' });
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    await waitFor(() => expect(fleetCalls().some((u) => u.includes('cursor=cur-2'))).toBe(true));
  });

  it('says so when no installation matches', async () => {
    fleetResponse = () => json({ items: [], nextCursor: null });
    renderPage();
    expect(await screen.findByText('Nema instalacija za izabrane filtere.')).toBeInTheDocument();
  });

  it('shows "Nemate dozvolu" on 403, not an empty fleet', async () => {
    fleetResponse = () => json({ code: 'forbidden', message: 'Zabranjeno' }, 403);
    renderPage();
    expect(await screen.findByText('Nemate dozvolu')).toBeInTheDocument();
    expect(screen.queryByText('Nema instalacija za izabrane filtere.')).toBeNull();
  });
});
