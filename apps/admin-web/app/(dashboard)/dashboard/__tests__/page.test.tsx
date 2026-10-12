import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import type { Dashboard } from '@/lib/schemas';
import DashboardPage from '@/app/(dashboard)/dashboard/page';

const base = {
  clients: { active: 17, archived: 4 },
  subscriptions: [
    { productKey: 'hotel', trial: 3, active: 21, pastDue: 5, suspended: 2 },
    { productKey: 'pos', trial: 6, active: 31, pastDue: 7, suspended: 1 },
  ],
  installations: { pending: 8, active: 42, revoked: 9, silentOver24h: 3 },
  outbox: { pending: 11, stuck: 2 },
  keys: { activeKeyId: 'key-2026-10', lastRotationAt: '2026-09-15T08:30:00.000Z' },
};
const me = {
  id: 'o1',
  email: 'a@b.rs',
  name: 'A',
  roles: ['owner'],
  permissions: ['outbox.manage'],
  expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
};

let dashboard: Dashboard;
let permissions: string[];
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  dashboard = base;
  permissions = ['outbox.manage'];
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === '/api/auth/me') return new Response(JSON.stringify({ ...me, permissions }), { status: 200 });
    if (url === '/api/admin/dashboard') return new Response(JSON.stringify(dashboard), { status: 200 });
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<DashboardPage />, { wrapper });
}

describe('DashboardPage', () => {
  it('shows every figure from the response', async () => {
    renderPage();
    const clients = await screen.findByRole('region', { name: 'Klijenti' });
    expect(within(clients).getByText('17')).toBeTruthy();
    expect(within(clients).getByText('4')).toBeTruthy();

    const subs = screen.getByRole('region', { name: 'Pretplate' });
    const hotel = within(subs).getByRole('row', { name: /hotel/ });
    expect(within(hotel).getAllByRole('cell').map((c) => c.textContent)).toEqual(['hotel', '3', '21', '5', '2']);
    const pos = within(subs).getByRole('row', { name: /pos/ });
    expect(within(pos).getAllByRole('cell').map((c) => c.textContent)).toEqual(['pos', '6', '31', '7', '1']);

    const inst = screen.getByRole('region', { name: 'Instalacije' });
    for (const n of ['8', '42', '9', '3']) expect(within(inst).getByText(n)).toBeTruthy();

    const outbox = screen.getByRole('region', { name: 'Red događaja' });
    expect(within(outbox).getByText('11')).toBeTruthy();
    expect(within(outbox).getByText('2')).toBeTruthy();

    const keys = screen.getByRole('region', { name: 'Ključ za potpisivanje' });
    expect(within(keys).getByText('key-2026-10')).toBeTruthy();
    expect(within(keys).getByText('15.09.2026', { exact: false })).toBeTruthy();
  });

  it('marks stuck events as a warning when there are some', async () => {
    renderPage();
    expect((await screen.findByTestId('outbox-stuck')).getAttribute('data-tone')).toBe('warning');
  });

  it('does not warn when nothing is stuck or silent', async () => {
    dashboard = { ...base, outbox: { pending: 0, stuck: 0 }, installations: { ...base.installations, silentOver24h: 0 } };
    renderPage();
    expect((await screen.findByTestId('outbox-stuck')).getAttribute('data-tone')).toBe('normal');
    expect(screen.getByTestId('installations-silent').getAttribute('data-tone')).toBe('normal');
  });

  it('emphasises silent installations', async () => {
    renderPage();
    const silent = await screen.findByTestId('installations-silent');
    expect(silent.getAttribute('data-tone')).toBe('warning');
    expect(silent.textContent).toContain('utihnule preko 24 h');
  });

  it('links to the outbox for operators who can manage it', async () => {
    renderPage();
    const link = await screen.findByRole('link', { name: /red događaja/i });
    expect(link.getAttribute('href')).toBe('/outbox');
  });

  it('hides the outbox link without outbox.manage', async () => {
    permissions = [];
    renderPage();
    await screen.findByTestId('outbox-stuck');
    // The permission arrives with its own request; wait until it has settled before asserting absence.
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/api/auth/me')).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('link', { name: /red događaja/i })).toBeNull();
  });

  it('shows the API error message as received', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'boom', message: 'Baza nije dostupna.' }), { status: 500 }))
    );
    renderPage();
    expect(await screen.findByText('Baza nije dostupna.')).toBeTruthy();
  });

  it('says "Nemate dozvolu" for a 403 instead of the raw message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ code: 'forbidden', message: 'Zabranjeno.' }), { status: 403 }))
    );
    renderPage();
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
    expect(screen.queryByText('Zabranjeno.')).toBeNull();
  });

  it('says so when no key was ever rotated', async () => {
    dashboard = { ...base, keys: { activeKeyId: null, lastRotationAt: null } };
    renderPage();
    const keys = await screen.findByRole('region', { name: 'Ključ za potpisivanje' });
    expect(within(keys).getByText('Nema aktivnog ključa')).toBeTruthy();
  });
});
