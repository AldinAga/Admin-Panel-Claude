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
  usePathname: () => '/releases',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import ReleasesPage from '@/app/(dashboard)/releases/page';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const product = (id: string, name: string) => ({
  id,
  createdAt: '2026-10-01T00:00:00.000Z',
  key: name.toLowerCase(),
  name,
  status: 'active',
  defaultExpiryMode: 'hard_lock',
  deliveryKinds: ['on_prem'],
  leaseDays: 30,
  graceDays: 7,
});
const release = (id: string, version: string, channel: string) => ({
  id,
  productId: 'p-1',
  productKey: 'pos',
  version,
  channel,
  artifacts: [{ name: 'site-gateway', ref: 'https://x/bundle.zip', digest: `sha256:${'b'.repeat(64)}` }],
  protocolMin: 2,
  protocolMax: 3,
  notes: '',
  publishedAt: '2026-12-01T10:00:00.000Z',
});
const target = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  productId: 'p-1',
  productKey: 'pos',
  installationId: null,
  installationName: null,
  channel: 'stable',
  releaseId: 'r-1',
  version: '1.5.0',
  windowStart: '22:00',
  windowEnd: '05:00',
  windowTz: 'Europe/Belgrade',
  updatedAt: '2026-12-07T10:00:00.000Z',
  ...over,
});

let permissions: string[];
let targets: unknown[];
let deleteResponse: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;
const callsTo = (method: string, prefix: string) =>
  fetchMock.mock.calls.filter(([u, init]) => String(u).startsWith(prefix) && (init?.method ?? 'GET') === method);

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  permissions = ['product.read', 'release.target'];
  targets = [target('t-1'), target('t-2', { channel: null, installationId: 'i-1', installationName: 'Restoran Centar', version: '1.4.9', windowStart: null, windowEnd: null })];
  deleteResponse = () => new Response(null, { status: 204 });
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (u.pathname === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
    }
    if (u.pathname === '/api/admin/products') return json({ items: [product('p-1', 'POS'), product('p-2', 'KDS')], nextCursor: null });
    if (u.pathname === '/api/admin/releases') {
      return json({ items: [release('r-1', '1.5.0', 'stable'), release('r-2', '1.6.0-beta', 'beta')], nextCursor: 'cur-2' });
    }
    if (u.pathname === '/api/admin/release-targets' && method === 'GET') return json({ items: targets });
    if (u.pathname === '/api/admin/release-targets/t-1' && method === 'DELETE') {
      const res = deleteResponse();
      if (res.ok) targets = targets.filter((t) => (t as { id: string }).id !== 't-1');
      return res;
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ReleasesPage />
    </QueryClientProvider>
  );
}

describe('ReleasesPage', () => {
  it('lists releases with channel, protocol range and artifacts, for the first product by default', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Izdanja' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('1.5.0')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Stabilan')).toBeInTheDocument();
    expect(within(rows[0]).getByText('2–3')).toBeInTheDocument();
    expect(within(rows[0]).getByText('site-gateway')).toBeInTheDocument();
    expect(callsTo('GET', '/api/admin/releases')[0][0]).toContain('productId=p-1');
  });

  it('shows the scope, version and window of each target, "Bilo kada" for no window', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Ciljne verzije' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('Kanal: Stabilan')).toBeInTheDocument();
    expect(within(rows[0]).getByText('22:00–05:00 (Europe/Belgrade)')).toBeInTheDocument();
    expect(within(rows[1]).getByRole('link', { name: 'Restoran Centar' })).toHaveAttribute('href', '/installations/i-1');
    expect(within(rows[1]).getByText('Bilo kada')).toBeInTheDocument();
  });

  it('puts the chosen product in the URL', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Izdanja' });
    fireEvent.change(screen.getByLabelText('Proizvod'), { target: { value: 'p-2' } });
    expect(replace).toHaveBeenCalledWith('/releases?productId=p-2');
  });

  it('removes a target only after the confirmation, with a DELETE', async () => {
    renderPage();
    const table = await screen.findByRole('table', { name: 'Ciljne verzije' });
    fireEvent.click(within(within(table).getAllByRole('row')[1]).getByRole('button', { name: 'Ukloni' }));
    expect(callsTo('DELETE', '/api/admin/release-targets')).toHaveLength(0);
    const dialog = await screen.findByRole('dialog', { name: 'Uklanjanje ciljne verzije' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ukloni' }));
    await waitFor(() => expect(callsTo('DELETE', '/api/admin/release-targets/t-1')).toHaveLength(1));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Ciljne verzije' })).getAllByRole('row')).toHaveLength(2));
  });

  it('shows the API message when removing fails', async () => {
    deleteResponse = () => json({ code: 'release_target_not_found', message: 'Ciljna verzija ne postoji.' }, 404);
    renderPage();
    const table = await screen.findByRole('table', { name: 'Ciljne verzije' });
    fireEvent.click(within(within(table).getAllByRole('row')[1]).getByRole('button', { name: 'Ukloni' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ukloni' }));
    expect(await screen.findByText('Ciljna verzija ne postoji.')).toBeInTheDocument();
  });

  it('opens the target dialog from the button', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Postavi ciljnu verziju' }));
    expect(await screen.findByRole('dialog', { name: 'Postavi ciljnu verziju' })).toBeInTheDocument();
  });

  it('without release.target there is neither the set button nor a remove button', async () => {
    permissions = ['product.read'];
    renderPage();
    const table = await screen.findByRole('table', { name: 'Ciljne verzije' });
    expect(within(table).getAllByRole('row').length).toBeGreaterThan(1);
    expect(screen.queryByRole('button', { name: 'Postavi ciljnu verziju' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ukloni' })).toBeNull();
  });

  it('asks for the next page of releases with the cursor', async () => {
    renderPage();
    await screen.findByRole('table', { name: 'Izdanja' });
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    await waitFor(() => expect(callsTo('GET', '/api/admin/releases').some(([u]) => String(u).includes('cursor=cur-2'))).toBe(true));
  });

  it('shows "Nemate dozvolu" on 403, not an empty list', async () => {
    const base = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
      new URL(url, 'http://x').pathname === '/api/admin/releases' ? json({ code: 'forbidden', message: 'Zabranjeno' }, 403) : base(url, init)
    );
    renderPage();
    expect(await screen.findByText('Nemate dozvolu')).toBeInTheDocument();
  });
});
