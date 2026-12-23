import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const push = vi.fn();
let routeParams: Record<string, string> = { id: 's-1' };
vi.mock('next/navigation', () => ({
  useParams: () => routeParams,
  useRouter: () => ({ push, replace: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import SubscriptionPage from '@/app/(dashboard)/subscriptions/[id]/page';
import NewSubscriptionPage from '@/app/(dashboard)/clients/[id]/subscriptions/new/page';

const catalogue = {
  modules: [
    { key: 'base', name: 'Osnova', description: null, dependsOn: [], core: true, remoteToggle: true, deprecated: false },
    { key: 'kds', name: 'Kuhinjski ekran', description: null, dependsOn: [], core: false, remoteToggle: true, deprecated: false },
  ],
  limitTypes: [],
  manifests: [],
};
const plan = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  id,
  createdAt: '2026-10-01T00:00:00.000Z',
  productId: 'p-1',
  name,
  modules: ['base', 'kds'],
  limits: { installations: 3 },
  priceMinor: 100000,
  currency: 'RSD',
  period: 'month',
  trialDays: 0,
  active: true,
  ...over,
});
const product = {
  id: 'p-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  key: 'pos',
  name: 'Ugostiteljski POS',
  status: 'active',
  defaultExpiryMode: 'hard_lock',
  deliveryKinds: ['on_prem'],
  leaseDays: 30,
  graceDays: 7,
};
const client = (over: Record<string, unknown> = {}) => ({
  id: 'c-1',
  createdAt: '2026-10-01T10:00:00.000Z',
  name: 'Klijent 1',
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
const detail = (over: Record<string, unknown> = {}) => ({
  id: 's-1',
  createdAt: '2026-10-01T00:00:00.000Z',
  clientId: 'c-1',
  productId: 'p-1',
  planId: 'pl-1',
  extraModules: [],
  removedModules: [],
  limitOverrides: {},
  status: 'active',
  currentPeriodStart: '2026-10-01T00:00:00.000Z',
  currentPeriodEnd: '2026-11-01T00:00:00.000Z',
  cancelAt: null,
  effective: { modules: ['base', 'kds'], limits: { installations: 3 }, grantDrifted: false },
  ...over,
});
const okPreview = (over: Record<string, unknown> = {}) => ({
  ok: true,
  modules: ['base', 'kds'],
  limits: { installations: 3 },
  added: [],
  removed: [],
  limitsChanged: [],
  affectedInstallations: 2,
  grantDrifted: false,
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let current: Record<string, unknown>;
let clientRow: Record<string, unknown>;
const calls = (method: string, pathname: string) =>
  fetchMock.mock.calls.filter(([u, init]) => new URL(String(u), 'http://x').pathname === pathname && (init?.method ?? 'GET') === method);

beforeEach(() => {
  push.mockClear();
  routeParams = { id: 's-1' };
  permissions = ['subscription.read', 'subscription.write', 'client.read'];
  current = detail();
  clientRow = client();
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    const p = u.pathname;
    if (p === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' });
    }
    if (p === '/api/admin/subscriptions/s-1' && method === 'GET') return json(current);
    if (p === '/api/admin/subscriptions/preview') return json(okPreview());
    if (p === '/api/admin/clients/c-1/subscriptions/s-1' && method === 'PATCH') {
      const body = JSON.parse(String(init?.body));
      current = detail({
        // a partial PATCH (quick extend) omits these: an undefined key would blank the field and fail the response schema
        ...(body.status ? { status: body.status } : {}),
        ...(body.limitOverrides ? { limitOverrides: body.limitOverrides } : {}),
        ...(body.currentPeriodEnd ? { currentPeriodEnd: body.currentPeriodEnd } : {}),
      });
      return json(current);
    }
    if (p === '/api/admin/clients/c-1/subscriptions' && method === 'POST') return json({ ...detail({ id: 's-9' }) }, 201);
    if (p === '/api/admin/clients/c-1') return json(clientRow);
    if (p === '/api/admin/products' ) return json({ items: [product], nextCursor: null });
    if (p === '/api/admin/products/p-1') return json(product);
    if (p === '/api/admin/products/p-1/catalogue') return json(catalogue);
    if (p === '/api/admin/products/p-1/plans') {
      return json({ items: [plan('pl-1', 'Standard'), plan('pl-2', 'Pro'), plan('pl-old', 'Stari plan', { active: false })], nextCursor: null });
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
const SLOW = { timeout: 3000 };

describe('SubscriptionPage', () => {
  it('shows the subscription with its client, plan and the preview of its current rights', async () => {
    renderWith(<SubscriptionPage />);
    expect(await screen.findByRole('heading', { name: /Ugostiteljski POS · Standard/ })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Klijent 1' })).toHaveAttribute('href', '/clients/c-1');
    expect(await screen.findByText('Pogođene instalacije: 2', {}, SLOW)).toBeInTheDocument();
  });

  it('saves through PATCH on the owning client, once, and re-reads the subscription', async () => {
    renderWith(<SubscriptionPage />);
    await screen.findByText('Pogođene instalacije: 2', {}, SLOW);
    fireEvent.change(await screen.findByLabelText('Status'), { target: { value: 'suspended' } });
    fireEvent.change(await screen.findByLabelText('Razlog (obavezno)'), { target: { value: 'Neplaćeno' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sačuvaj' })).toBeEnabled(), SLOW);
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('PATCH', '/api/admin/clients/c-1/subscriptions/s-1')).toHaveLength(1));
    expect(JSON.parse(String(calls('PATCH', '/api/admin/clients/c-1/subscriptions/s-1')[0][1].body))).toMatchObject({
      planId: 'pl-1',
      status: 'suspended',
      reason: 'Neplaćeno',
      expectedPeriodEnd: current.currentPeriodEnd,
      expectedPlanId: 'pl-1',
      expectedStatus: 'active',
    });
    expect(await screen.findByText('Pretplata je sačuvana.')).toBeInTheDocument();
  });

  describe('Produži za period', () => {
    const END = '2099-01-31T10:30:00.000Z';
    const quick = () => screen.getByRole('button', { name: 'Produži za period' });

    it('is disabled while the form has unsaved changes (a re-mount after the save would drop them), and says why', async () => {
      current = detail({ currentPeriodEnd: END });
      renderWith(<SubscriptionPage />);
      await screen.findByText('Pogođene instalacije: 2', {}, SLOW);
      expect(quick()).toBeEnabled();
      fireEvent.change(await screen.findByLabelText('Status'), { target: { value: 'suspended' } });
      expect(quick()).toBeDisabled();
      expect(screen.getByText('Prvo sačuvajte izmene.')).toBeInTheDocument();
      fireEvent.click(quick());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(calls('PATCH', '/api/admin/clients/c-1/subscriptions/s-1')).toHaveLength(0);
      // Putting the value back makes the form clean again.
      fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'active' } });
      expect(quick()).toBeEnabled();
      expect(screen.queryByText('Prvo sačuvajte izmene.')).toBeNull();
    });

    it('a clean form extends: sends the end and plan it saw, then shows the new end', async () => {
      current = detail({ currentPeriodEnd: END });
      renderWith(<SubscriptionPage />);
      await screen.findByText('Pogođene instalacije: 2', {}, SLOW);
      fireEvent.click(quick());
      fireEvent.click(await screen.findByRole('button', { name: 'Potvrdi produženje' }));
      await waitFor(() => expect(calls('PATCH', '/api/admin/clients/c-1/subscriptions/s-1')).toHaveLength(1));
      expect(JSON.parse(String(calls('PATCH', '/api/admin/clients/c-1/subscriptions/s-1')[0][1].body))).toEqual({
        currentPeriodEnd: '2099-02-28T10:30:00.000Z',
        expectedPeriodEnd: END,
        expectedPlanId: 'pl-1',
      });
      expect(await screen.findByText(/Period:.*28\.02\.2099/)).toBeInTheDocument();
      // The form is re-keyed on the re-read detail (not on a save counter, which could remount it on the stale one).
      // Mutant: key on a save counter again and this field can keep the old end while the header shows the new one.
      await waitFor(() => expect(screen.getByLabelText('Kraj perioda')).toHaveValue('2099-02-28'), SLOW);
      expect(screen.getByLabelText('Status')).toHaveValue('active');
    });
  });

  it('renders a cancelled subscription without any enabled field or save button', async () => {
    current = detail({ status: 'cancelled' });
    renderWith(<SubscriptionPage />);
    expect(await screen.findByText(/Otkazana pretplata je samo za čitanje/)).toBeInTheDocument();
    for (const c of [...screen.getAllByRole('combobox'), ...screen.getAllByRole('switch'), ...screen.getAllByRole('checkbox'), ...screen.getAllByRole('textbox')]) {
      expect(c).toBeDisabled();
    }
    expect(screen.queryByRole('button', { name: 'Sačuvaj' })).toBeNull();
    expect(calls('POST', '/api/admin/subscriptions/preview')).toHaveLength(0);
  });

  it('is read-only for an operator without subscription.write', async () => {
    permissions = ['subscription.read'];
    renderWith(<SubscriptionPage />);
    await screen.findByLabelText('Plan');
    await waitFor(() => expect(screen.getByLabelText('Plan')).toBeDisabled());
    expect(screen.queryByRole('button', { name: 'Sačuvaj' })).toBeNull();
  });
});

describe('NewSubscriptionPage', () => {
  beforeEach(() => {
    routeParams = { id: 'c-1' };
  });

  it('creates under the client and opens the new subscription', async () => {
    renderWith(<NewSubscriptionPage />);
    fireEvent.change(await screen.findByLabelText('Proizvod'), { target: { value: 'p-1' } });
    fireEvent.change(await screen.findByLabelText('Plan'), { target: { value: 'pl-2' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sačuvaj' })).toBeEnabled(), SLOW);
    expect(String(calls('POST', '/api/admin/subscriptions/preview').at(-1)![1].body)).toContain('"clientId":"c-1"');
    fireEvent.click(screen.getByRole('button', { name: 'Sačuvaj' }));
    await waitFor(() => expect(calls('POST', '/api/admin/clients/c-1/subscriptions')).toHaveLength(1));
    expect(JSON.parse(String(calls('POST', '/api/admin/clients/c-1/subscriptions')[0][1].body))).toMatchObject({
      planId: 'pl-2',
      status: 'active',
      extraModules: [],
      removedModules: [],
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith('/subscriptions/s-9'));
  });

  it('offers no inactive plan', async () => {
    renderWith(<NewSubscriptionPage />);
    fireEvent.change(await screen.findByLabelText('Proizvod'), { target: { value: 'p-1' } });
    const plan = await screen.findByLabelText('Plan');
    expect([...(plan as HTMLSelectElement).options].map((o) => o.textContent)).not.toContain('Stari plan');
  });

  it('does not offer a form for an archived client', async () => {
    clientRow = client({ status: 'archived' });
    renderWith(<NewSubscriptionPage />);
    expect(await screen.findByText('Klijent je arhiviran i ne prihvata nove pretplate.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Proizvod')).toBeNull();
  });
});
