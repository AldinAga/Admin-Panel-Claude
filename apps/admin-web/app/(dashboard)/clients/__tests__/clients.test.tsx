import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/clients',
  useParams: () => ({ id: 'c-1' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import ClientsPage from '@/app/(dashboard)/clients/page';
import ClientDetailPage from '@/app/(dashboard)/clients/[id]/page';

const client = (n: number, over: Record<string, unknown> = {}) => ({
  id: `c-${n}`,
  createdAt: '2026-10-01T10:00:00.000Z',
  name: `Klijent ${n}`,
  legalName: null,
  pib: null,
  registrationNumber: null,
  address: null,
  contactEmail: null,
  sefId: null,
  status: 'active',
  notes: null,
  ...over,
});

const subscription = {
  id: 's-1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productId: 'p-1',
  productKey: 'pos',
  planId: 'pl-1',
  planName: 'Standard',
  status: 'active',
  currentPeriodStart: '2026-10-01T00:00:00.000Z',
  currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  installationCount: 1,
};
const installation = {
  id: 'i-1',
  subscriptionId: 's-1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productKey: 'pos',
  kind: 'site',
  name: 'Lokal Zemun',
  status: 'active',
  version: '1.2.3',
  releaseChannel: 'stable',
  lastHeartbeatAt: null,
  createdAt: '2026-10-02T10:00:00.000Z',
  latestRevision: 1,
  latestValidUntil: null,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
const calls = (method: string, prefix: string) =>
  fetchMock.mock.calls.filter(([u, init]) => String(u).startsWith(prefix) && (init?.method ?? 'GET') === method);

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (u.pathname === '/api/admin/clients' && method === 'GET') {
      if (u.searchParams.get('cursor') === 'cur-2') return json({ items: [client(3)], nextCursor: null });
      return json({ items: [client(2), client(1)], nextCursor: 'cur-2' });
    }
    if (u.pathname === '/api/admin/clients' && method === 'POST') return json(client(9), 201);
    if (u.pathname === '/api/admin/clients/c-1' && method === 'GET') return json(client(1, { pib: '123456789' }));
    if (u.pathname === '/api/admin/clients/c-1' && method === 'PATCH') return json(client(1, { status: 'archived' }));
    if (u.pathname === '/api/admin/subscriptions') return json({ items: [subscription], nextCursor: null });
    if (u.pathname === '/api/admin/installations') return json({ items: [installation], nextCursor: null });
    if (u.pathname === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions: ['client.read', 'client.write', 'subscription.write'], expiresAt: '2099-01-01T00:00:00.000Z' });
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderWith(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('ClientsPage', () => {
  it('lists clients, links to detail and pages with the cursor it was given', async () => {
    renderWith(<ClientsPage />);
    const link = await screen.findByRole('link', { name: 'Klijent 2' });
    expect(link.getAttribute('href')).toBe('/clients/c-2');
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    expect(await screen.findByText('Klijent 3')).toBeTruthy();
    expect(calls('GET', '/api/admin/clients').some(([u]) => String(u).includes('cursor=cur-2'))).toBe(true);
  });

  it('keeps the status filter in the URL and sends it', async () => {
    params = new URLSearchParams('status=archived');
    renderWith(<ClientsPage />);
    await screen.findByText('Klijent 2');
    expect(String(calls('GET', '/api/admin/clients')[0][0])).toContain('status=archived');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    expect(replace).toHaveBeenCalledWith('/clients?status=active');
  });

  it('creates a client with one request even when Sačuvaj is hit twice, and refreshes the list', async () => {
    renderWith(<ClientsPage />);
    await screen.findByText('Klijent 2');
    fireEvent.click(await screen.findByRole('button', { name: 'Novi klijent' }));
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Novi' } });
    const save = screen.getByRole('button', { name: 'Sačuvaj' });
    act(() => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    await waitFor(() => expect(calls('POST', '/api/admin/clients').length).toBe(1));
    await waitFor(() => expect(calls('GET', '/api/admin/clients').length).toBeGreaterThan(1));
    expect(calls('POST', '/api/admin/clients').length).toBe(1);
  });
});

describe('ClientDetailPage', () => {
  it('shows the client with its subscriptions and installations from two calls', async () => {
    renderWith(<ClientDetailPage />);
    expect(await screen.findByRole('heading', { name: 'Klijent 1' })).toBeTruthy();
    const sub = await screen.findByRole('link', { name: /Standard/ });
    expect(sub.getAttribute('href')).toBe('/subscriptions/s-1');
    const inst = await screen.findByRole('link', { name: 'Lokal Zemun' });
    expect(inst.getAttribute('href')).toBe('/installations/i-1');
    expect(String(calls('GET', '/api/admin/subscriptions')[0][0])).toContain('clientId=c-1');
    expect(String(calls('GET', '/api/admin/installations')[0][0])).toContain('clientId=c-1');
    expect((await screen.findByRole('link', { name: 'Nova pretplata' })).getAttribute('href')).toBe('/clients/c-1/subscriptions/new');
  });

  it('asks for confirmation before archiving, then closes the dialog and re-reads the client', async () => {
    // Stateful from the PATCH on, so the re-read is what makes "Arhiviraj" go away.
    const base = fetchMock.getMockImplementation()!;
    let archived = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const p = new URL(url, 'http://x').pathname;
      const method = init?.method ?? 'GET';
      if (p === '/api/admin/clients/c-1' && method === 'PATCH') archived = true;
      if (p === '/api/admin/clients/c-1' && method === 'GET' && archived) return Promise.resolve(json(client(1, { status: 'archived' })));
      return base(url, init);
    });
    renderWith(<ClientDetailPage />);
    await screen.findByRole('heading', { name: 'Klijent 1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Arhiviraj' }));
    expect(calls('PATCH', '/api/admin/clients/c-1').length).toBe(0);
    expect(screen.getByRole('dialog', { name: 'Arhiviranje klijenta' })).toBeInTheDocument();
    const readsBefore = calls('GET', '/api/admin/clients/c-1').length;
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/clients/c-1').length).toBe(1));
    expect(JSON.parse(String(calls('PATCH', '/api/admin/clients/c-1')[0][1].body))).toEqual({ status: 'archived' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(calls('GET', '/api/admin/clients/c-1').length).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Arhiviraj' })).toBeNull());
  });

  it('cancelling the archive confirmation sends nothing', async () => {
    renderWith(<ClientDetailPage />);
    await screen.findByRole('heading', { name: 'Klijent 1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Arhiviraj' }));
    fireEvent.click(screen.getByRole('button', { name: 'Otkaži' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls('PATCH', '/api/admin/clients/c-1').length).toBe(0);
  });

  it('edits through the form and sends the changed fields', async () => {
    renderWith(<ClientDetailPage />);
    await screen.findByRole('heading', { name: 'Klijent 1' });
    fireEvent.click(await screen.findByRole('button', { name: 'Izmeni' }));
    expect((screen.getByLabelText('PIB') as HTMLInputElement).value).toBe('123456789');
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Preimenovan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/clients/c-1').length).toBe(1));
    expect(JSON.parse(String(calls('PATCH', '/api/admin/clients/c-1')[0][1].body)).name).toBe('Preimenovan');
  });
});
