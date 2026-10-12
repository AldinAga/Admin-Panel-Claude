import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/products',
  useParams: () => ({ id: 'p-1' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import ProductsPage from '@/app/(dashboard)/products/page';
import ProductDetailPage from '@/app/(dashboard)/products/[id]/page';

const SECRET = 'svc_SECRET_TOKEN_VALUE_123';

const product = (n: number, over: Record<string, unknown> = {}) => ({
  id: `p-${n}`,
  createdAt: '2026-10-01T10:00:00.000Z',
  key: `pos${n}`,
  name: `Proizvod ${n}`,
  status: 'active',
  defaultExpiryMode: 'hard_lock',
  deliveryKinds: ['on_prem'],
  leaseDays: 30,
  graceDays: 7,
  ...over,
});
const plan = {
  id: 'pl-1',
  createdAt: '2026-10-01T10:00:00.000Z',
  productId: 'p-1',
  name: 'Standard',
  modules: ['kds'],
  limits: { devices: 3 },
  priceMinor: 120000,
  currency: 'RSD',
  period: 'month',
  trialDays: 14,
  active: true,
};
const plan2 = { ...plan, id: 'pl-2', name: 'Premium', priceMinor: 990000, limits: { devices: 9 } };
const catalogue = {
  modules: [
    { key: 'base', name: 'Osnova', description: null, dependsOn: [], core: true, remoteToggle: true, deprecated: false },
    { key: 'kds', name: 'Kuhinjski ekran', description: null, dependsOn: [], core: false, remoteToggle: true, deprecated: false },
  ],
  limitTypes: [{ key: 'devices', name: 'Uređaji', unit: 'kom', deprecated: false }],
  manifests: [],
};
const token = (n: number, over: Record<string, unknown> = {}): { id: string; role: string; name: string; createdAt: string; revokedAt: string | null } => ({
  id: `t-${n}`,
  role: 'product_publisher',
  name: `Token ${n}`,
  createdAt: '2026-10-02T10:00:00.000Z',
  revokedAt: null,
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let tokens: Array<Omit<ReturnType<typeof token>, 'revokedAt'> & { revokedAt: string | null }>;
let permissions: string[];
const calls = (method: string, prefix: string) =>
  fetchMock.mock.calls.filter(([u, init]) => String(u).startsWith(prefix) && (init?.method ?? 'GET') === method);

beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
  tokens = [token(1)];
  permissions = ['product.read', 'product.write', 'plan.read', 'plan.write', 'service_token.manage'];
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    const p = u.pathname;
    if (p === '/api/admin/products' && method === 'GET') {
      if (u.searchParams.get('cursor') === 'cur-2') return json({ items: [product(3)], nextCursor: null });
      return json({ items: [product(2), product(1)], nextCursor: 'cur-2' });
    }
    if (p === '/api/admin/products' && method === 'POST') return json(product(9), 201);
    if (p === '/api/admin/products/p-1' && method === 'GET') return json(product(1));
    if (p === '/api/admin/products/p-1' && method === 'PATCH') return json(product(1, { status: 'archived' }));
    if (p === '/api/admin/products/p-1/catalogue') return json(catalogue);
    if (p === '/api/admin/products/p-1/plans' && method === 'GET') return json({ items: [plan, plan2], nextCursor: null });
    if (p === '/api/admin/products/p-1/plans' && method === 'POST') return json({ ...plan, id: 'pl-2' }, 201);
    if (p === '/api/admin/products/p-1/plans/pl-1' && method === 'PATCH') return json(plan);
    if (p === '/api/admin/products/p-1/plans/pl-2' && method === 'PATCH') return json(plan2);
    if (p === '/api/admin/products/p-1/service-tokens' && method === 'GET') return json({ items: tokens });
    if (p === '/api/admin/products/p-1/service-tokens' && method === 'POST') {
      tokens = [token(2), ...tokens];
      return json({ ...token(2), token: SECRET }, 201);
    }
    if (p === '/api/admin/products/p-1/service-tokens/t-1' && method === 'DELETE') {
      tokens = tokens.map((t) => (t.id === 't-1' ? { ...t, revokedAt: '2026-10-03T10:00:00.000Z' } : t));
      return json(tokens.find((t) => t.id === 't-1'));
    }
    if (p === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

let qc: QueryClient;
function renderWith(ui: ReactNode) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('ProductsPage', () => {
  it('lists products, links to detail and pages with the cursor it was given', async () => {
    renderWith(<ProductsPage />);
    const link = await screen.findByRole('link', { name: 'Proizvod 2' });
    expect(link.getAttribute('href')).toBe('/products/p-2');
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    expect(await screen.findByText('Proizvod 3')).toBeTruthy();
    expect(calls('GET', '/api/admin/products').some(([u]) => String(u).includes('cursor=cur-2'))).toBe(true);
  });

  it('keeps the status filter in the URL', async () => {
    params = new URLSearchParams('status=archived');
    renderWith(<ProductsPage />);
    await screen.findByText('Proizvod 2');
    expect(String(calls('GET', '/api/admin/products')[0][0])).toContain('status=archived');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
    expect(replace).toHaveBeenCalledWith('/products?status=active');
  });

  it('creates a product with one request even when Sačuvaj is hit twice', async () => {
    renderWith(<ProductsPage />);
    await screen.findByText('Proizvod 2');
    fireEvent.click(await screen.findByRole('button', { name: 'Novi proizvod' }));
    fireEvent.change(screen.getByLabelText('Ključ'), { target: { value: 'pos9' } });
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Devet' } });
    const save = screen.getByRole('button', { name: 'Sačuvaj' });
    act(() => {
      fireEvent.click(save);
      fireEvent.click(save);
    });
    await waitFor(() => expect(calls('POST', '/api/admin/products').length).toBe(1));
    const body = JSON.parse(String(calls('POST', '/api/admin/products')[0][1].body));
    expect(body).toMatchObject({ key: 'pos9', name: 'Devet', leaseDays: 30, graceDays: 7, deliveryKinds: ['on_prem'] });
    await waitFor(() => expect(calls('GET', '/api/admin/products').length).toBeGreaterThan(1));
  });

  it('hides the create button without product.write', async () => {
    permissions = ['product.read'];
    renderWith(<ProductsPage />);
    await screen.findByText('Proizvod 2');
    expect(screen.queryByRole('button', { name: 'Novi proizvod' })).toBeNull();
  });
});

describe('ProductDetailPage', () => {
  it('shows the product, its plans with a formatted price, and the catalogue-driven plan form', async () => {
    renderWith(<ProductDetailPage />);
    expect(await screen.findByRole('heading', { name: 'Proizvod 1' })).toBeTruthy();
    expect(await screen.findByText('Standard')).toBeTruthy();
    expect(screen.getByText(/1\.200,00 RSD/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Novi plan' }));
    fireEvent.change(screen.getByLabelText('Naziv'), { target: { value: 'Pro' } });
    fireEvent.change(screen.getByLabelText('Cena'), { target: { value: '2.400,50' } });
    fireEvent.change(screen.getByLabelText('Uređaji (kom)'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('POST', '/api/admin/products/p-1/plans').length).toBe(1));
    expect(JSON.parse(String(calls('POST', '/api/admin/products/p-1/plans')[0][1].body)).priceMinor).toBe(240050);
  });

  it('edits a plan with a PATCH', async () => {
    renderWith(<ProductDetailPage />);
    await screen.findByText('Standard');
    fireEvent.click(screen.getByRole('button', { name: 'Izmeni plan Standard' }));
    expect((screen.getByLabelText('Cena') as HTMLInputElement).value).toBe('1200,00');
    fireEvent.change(screen.getByLabelText('Cena'), { target: { value: '1500' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/products/p-1/plans/pl-1').length).toBe(1));
    expect(JSON.parse(String(calls('PATCH', '/api/admin/products/p-1/plans/pl-1')[0][1].body)).priceMinor).toBe(150000);
  });

  it('switching from one plan edit to another loads the second plan and patches only it', async () => {
    renderWith(<ProductDetailPage />);
    await screen.findByText('Premium');
    fireEvent.click(screen.getByRole('button', { name: 'Izmeni plan Standard' }));
    expect((screen.getByLabelText('Naziv') as HTMLInputElement).value).toBe('Standard');
    fireEvent.click(screen.getByRole('button', { name: 'Izmeni plan Premium' }));
    expect((screen.getByLabelText('Naziv') as HTMLInputElement).value).toBe('Premium');
    expect((screen.getByLabelText('Cena') as HTMLInputElement).value).toBe('9900,00');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/products/p-1/plans/pl-2').length).toBe(1));
    expect(calls('PATCH', '/api/admin/products/p-1/plans/pl-1').length).toBe(0);
    expect(JSON.parse(String(calls('PATCH', '/api/admin/products/p-1/plans/pl-2')[0][1].body))).toMatchObject({ name: 'Premium', priceMinor: 990000 });
  });

  it('hides the plan and token cards without their permissions', async () => {
    permissions = ['product.read'];
    renderWith(<ProductDetailPage />);
    await screen.findByRole('heading', { name: 'Proizvod 1' });
    expect(screen.queryByRole('heading', { name: 'Planovi' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Servisni tokeni' })).toBeNull();
    expect(calls('GET', '/api/admin/products/p-1/plans').length).toBe(0);
    expect(calls('GET', '/api/admin/products/p-1/service-tokens').length).toBe(0);
  });

  it('shows a new service token once, behind a fresh TOTP, and never again after closing and refetching', async () => {
    renderWith(<ProductDetailPage />);
    await screen.findByText('Token 1');

    fireEvent.click(screen.getByRole('button', { name: 'Novi token' }));
    fireEvent.change(screen.getByLabelText('Naziv tokena'), { target: { value: 'CI izdavač' } });
    fireEvent.click(screen.getByRole('button', { name: 'Napravi token' }));
    // Nothing is sent until the second factor is re-proved.
    expect(calls('POST', '/api/admin/products/p-1/service-tokens').length).toBe(0);

    const totp = await screen.findByRole('dialog', { name: 'Novi servisni token' });
    fireEvent.change(within(totp).getByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));

    const secretDialog = await screen.findByRole('dialog', { name: 'Servisni token' });
    expect(within(secretDialog).getByText(SECRET)).toBeTruthy();
    const post = calls('POST', '/api/admin/products/p-1/service-tokens')[0];
    expect(post[1].headers['X-TOTP']).toBe('123456');
    expect(JSON.parse(String(post[1].body))).toEqual({ role: 'product_publisher', name: 'CI izdavač' });

    // The list was refetched while the secret was showing and does not carry it.
    await screen.findByText('Token 2');
    expect(document.body.textContent).toContain(SECRET);

    fireEvent.click(within(secretDialog).getByRole('button', { name: 'Zatvori' }));
    expect(document.body.textContent).not.toContain(SECRET);

    // Refetch the list again after closing: still absent from the DOM and from every cache.
    const before = calls('GET', '/api/admin/products/p-1/service-tokens').length;
    await act(async () => {
      await qc.invalidateQueries({ queryKey: ['service-tokens'] });
    });
    expect(calls('GET', '/api/admin/products/p-1/service-tokens').length).toBeGreaterThan(before);
    expect(document.body.textContent).not.toContain(SECRET);
    expect(JSON.stringify(qc.getQueryCache().getAll().map((q) => q.state.data))).not.toContain(SECRET);
    expect(JSON.stringify(qc.getMutationCache().getAll().map((m) => m.state.data))).not.toContain(SECRET);
  });

  it('shows a new service token even when the list refetch after creating never settles', async () => {
    // A 401 during that refetch unloads the page; the token must already be on screen by then,
    // so creating must not wait for the refetch. Here the refetch simply never answers.
    const base = fetchMock.getMockImplementation()!;
    let created = false;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      const p = new URL(url, 'http://x').pathname;
      const method = init?.method ?? 'GET';
      if (created && p === '/api/admin/products/p-1/service-tokens' && method === 'GET') return new Promise<Response>(() => {});
      if (p === '/api/admin/products/p-1/service-tokens' && method === 'POST') created = true;
      return base(url, init);
    });
    renderWith(<ProductDetailPage />);
    await screen.findByText('Token 1');
    fireEvent.click(screen.getByRole('button', { name: 'Novi token' }));
    fireEvent.change(screen.getByLabelText('Naziv tokena'), { target: { value: 'CI izdavač' } });
    fireEvent.click(screen.getByRole('button', { name: 'Napravi token' }));
    const totp = await screen.findByRole('dialog', { name: 'Novi servisni token' });
    fireEvent.change(within(totp).getByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    const secretDialog = await screen.findByRole('dialog', { name: 'Servisni token' }, { timeout: 3000 });
    expect(within(secretDialog).getByText(SECRET)).toBeTruthy();
  });

  it('revokes a token through a fresh TOTP', async () => {
    renderWith(<ProductDetailPage />);
    await screen.findByText('Token 1');
    fireEvent.click(screen.getByRole('button', { name: 'Opozovi token Token 1' }));
    const totp = await screen.findByRole('dialog', { name: 'Opoziv servisnog tokena' });
    expect(calls('DELETE', '/api/admin/products/p-1/service-tokens/t-1').length).toBe(0);
    fireEvent.change(within(totp).getByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '654321' } });
    fireEvent.click(within(totp).getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(calls('DELETE', '/api/admin/products/p-1/service-tokens/t-1').length).toBe(1));
    expect(calls('DELETE', '/api/admin/products/p-1/service-tokens/t-1')[0][1].headers['X-TOTP']).toBe('654321');
    // After the refetch the token shows as revoked and can no longer be revoked.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Opozovi token Token 1' })).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
