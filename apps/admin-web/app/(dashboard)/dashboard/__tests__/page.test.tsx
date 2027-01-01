import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { BackupStatus, Dashboard, DashboardTrends } from '@/lib/schemas';
import DashboardPage from '@/app/(dashboard)/dashboard/page';

const base: Dashboard = {
  clients: { active: 17, archived: 4 },
  subscriptions: [
    { productKey: 'hotel', trial: 3, active: 21, pastDue: 5, suspended: 2 },
    { productKey: 'pos', trial: 6, active: 31, pastDue: 7, suspended: 1 },
  ],
  installations: { pending: 8, active: 42, revoked: 9, silent: 3, silentAfterMinutes: 30 },
  outbox: { pending: 11, stuck: 2 },
  keys: { activeKeyId: 'key-2026-10', lastRotationAt: '2026-09-15T08:30:00.000Z' },
  alerts: { channel: 'on', undelivered: 0, gaveUp: 0, abandoned: 0 },
};
const baseTrends = (days: 7 | 30): DashboardTrends => {
  const ramp = (from: number, to: number) => Array.from({ length: days }, (_, i) => from + Math.round(((to - from) * i) / (days - 1)));
  return {
    days,
    series: { clientsActive: ramp(10, 17), subscriptionsLive: ramp(50, 73), installationsActive: ramp(30, 42) },
    previous: { clientsActive: 9, subscriptionsLive: 48, installationsActive: 29 },
    byProduct: [
      { productKey: 'hotel', name: 'Hotelski sistem', live: ramp(20, 29) },
      { productKey: 'pos', name: 'Ugostiteljski POS', live: ramp(30, 44) },
    ],
  };
};
const emptyDashboard: Dashboard = {
  clients: { active: 0, archived: 0 },
  subscriptions: [],
  installations: { pending: 0, active: 0, revoked: 0, silent: 0, silentAfterMinutes: 30 },
  outbox: { pending: 0, stuck: 0 },
  keys: { activeKeyId: null, lastRotationAt: null },
  alerts: { channel: 'on', undelivered: 0, gaveUp: 0, abandoned: 0 },
};
const emptyTrends = (days: 7 | 30): DashboardTrends => ({
  days,
  series: {
    clientsActive: Array(days).fill(0),
    subscriptionsLive: Array(days).fill(0),
    installationsActive: Array(days).fill(0),
  },
  previous: { clientsActive: 0, subscriptionsLive: 0, installationsActive: 0 },
  byProduct: [],
});
const installationItems = [
  {
    id: 'i1',
    subscriptionId: 's1',
    clientId: 'c1',
    clientName: 'Restoran Terazije',
    productKey: 'pos',
    kind: 'on_prem',
    name: 'Kasa 1',
    status: 'active',
    version: '1.0',
    releaseChannel: 'stable',
    lastHeartbeatAt: new Date(Date.now() - 2 * 60_000).toISOString(),
    createdAt: '2026-10-01T10:00:00.000Z',
    latestRevision: 1,
    latestValidUntil: null,
    silent: false,
  },
  {
    id: 'i2',
    subscriptionId: 's2',
    clientId: 'c2',
    clientName: 'Bistro Dunav',
    productKey: 'pos',
    kind: 'on_prem',
    name: 'Kasa 2',
    status: 'active',
    version: '1.0',
    releaseChannel: 'stable',
    lastHeartbeatAt: new Date(Date.now() - 50 * 3_600_000).toISOString(),
    createdAt: '2026-09-01T10:00:00.000Z',
    latestRevision: 1,
    latestValidUntil: null,
    silent: true,
  },
];
const me = {
  id: 'o1',
  email: 'a@b.rs',
  name: 'A',
  roles: ['owner'],
  permissions: ['outbox.manage', 'installation.read'],
  expiresAt: new Date(Date.now() + 8 * 3600_000).toISOString(),
};

let dashboard: Dashboard;
let trends: (days: 7 | 30) => DashboardTrends;
let permissions: string[];
let fetchMock: ReturnType<typeof vi.fn>;
let backup: BackupStatus;
let dashboardFails = false;
const noBackup: BackupStatus = { configured: false, lastSuccessAt: null, ageHours: null, stale: false, staleAfterHours: 26 };

beforeEach(() => {
  backup = noBackup;
  dashboardFails = false;
  dashboard = base;
  trends = baseTrends;
  permissions = ['outbox.manage', 'installation.read'];
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    if (url === '/api/auth/me') return new Response(JSON.stringify({ ...me, permissions }), { status: 200 });
    if (url === '/api/admin/dashboard') return dashboardFails ? new Response('{}', { status: 500 }) : new Response(JSON.stringify(dashboard), { status: 200 });
    if (url === '/api/admin/dashboard/backup') return new Response(JSON.stringify(backup), { status: 200 });
    if (url === '/api/admin/dashboard/trends?days=7') return new Response(JSON.stringify(trends(7)), { status: 200 });
    if (url === '/api/admin/dashboard/trends?days=30') return new Response(JSON.stringify(trends(30)), { status: 200 });
    if (url.startsWith('/api/admin/installations')) {
      return new Response(JSON.stringify({ items: installationItems, nextCursor: null }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  window.localStorage.removeItem('ap_prefs');
  vi.unstubAllGlobals();
});

const called = (url: string) => fetchMock.mock.calls.some(([u]) => u === url);

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return render(<DashboardPage />, { wrapper });
}

describe('DashboardPage', () => {
  it('has exactly one h1, visually hidden because the shell top bar already shows the title', async () => {
    renderPage();
    // Present from the first render, before the figures arrive.
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    await screen.findByTestId('kpi-clients');
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toHaveTextContent('Kontrolna tabla');
    expect(h1[0]).toHaveClass('page-title-sr');
  });

  it('says in the footnote that the history is counted per UTC day', async () => {
    renderPage();
    await screen.findByTestId('kpi-clients');
    expect(await screen.findByText(/dani po UTC vremenu/)).toBeTruthy();
  });

  it('shows the KPI figures from the response', async () => {
    renderPage();
    const clients = await screen.findByTestId('kpi-clients');
    expect(within(clients).getByText('17')).toBeTruthy();
    // trial + active + past due across both products: 3+21+5 + 6+31+7
    expect(within(screen.getByTestId('kpi-subscriptions')).getByText('73')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-installations')).getByText('42')).toBeTruthy();
    expect(within(screen.getByTestId('kpi-outbox')).getByText('11')).toBeTruthy();
  });

  it('shows every subscription count per product in the table', async () => {
    renderPage();
    const subs = await screen.findByRole('region', { name: 'Brojevi po proizvodu' });
    const hotel = within(subs).getByRole('row', { name: /hotel/ });
    expect(
      within(hotel)
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['hotel', '3', '21', '5', '2']);
    const pos = within(subs).getByRole('row', { name: /pos/ });
    expect(
      within(pos)
        .getAllByRole('cell')
        .map((c) => c.textContent)
    ).toEqual(['pos', '6', '31', '7', '1']);
  });

  it('draws the status ring with its legend from the subscription totals', async () => {
    renderPage();
    const ring = await screen.findByRole('img', { name: /Stanje pretplata/ });
    expect(ring.getAttribute('aria-label')).toContain('Aktivne 52');
    expect(ring.getAttribute('aria-label')).toContain('Probne 9');
    expect(ring.getAttribute('aria-label')).toContain('Kasne s plaćanjem 12');
    expect(ring.getAttribute('aria-label')).toContain('Suspendovane 3');
  });

  it('draws one area chart series per product, described for assistive technology', async () => {
    renderPage();
    const chart = await screen.findByRole('img', { name: /Pretplate po proizvodu/ });
    const label = chart.getAttribute('aria-label') ?? '';
    expect(label).toContain('Hotelski sistem');
    expect(label).toContain('Ugostiteljski POS');
    expect(chart.querySelectorAll('path[data-series]').length).toBe(2);
  });

  it('marks stuck events and silent installations as warnings when there are some', async () => {
    renderPage();
    expect((await screen.findByTestId('outbox-stuck')).getAttribute('data-tone')).toBe('warning');
    const silent = screen.getByTestId('installations-silent');
    expect(silent.getAttribute('data-tone')).toBe('warning');
    expect(silent.textContent).toContain('Utihnule (> 30 min)');
  });

  it('does not warn when nothing is stuck or silent', async () => {
    dashboard = { ...base, outbox: { pending: 0, stuck: 0 }, installations: { ...base.installations, silent: 0 } };
    renderPage();
    expect((await screen.findByTestId('outbox-stuck')).getAttribute('data-tone')).toBe('normal');
    expect(screen.getByTestId('installations-silent').getAttribute('data-tone')).toBe('normal');
  });

  it('shows no alert banner while alerts are on and nothing is waiting', async () => {
    renderPage();
    await screen.findByTestId('outbox-stuck');
    expect(screen.queryByTestId('alerts-off-banner')).toBeNull();
    expect(screen.queryByTestId('alerts-undelivered-banner')).toBeNull();
  });

  it('reports abandoned and retrying alerts together when both exist', async () => {
    dashboard = { ...base, alerts: { channel: 'on', undelivered: 3, gaveUp: 1, abandoned: 1 } };
    renderPage();
    const { textContent } = await screen.findByTestId('alerts-undelivered-banner');
    expect(textContent).toContain('3 alarma nisu stigla na Telegram');
    expect(textContent).toContain('Za 1 alarm nema daljih pokušaja');
    expect(textContent).toContain('Ponovno slanje je zakazano za 2 alarma');
    expect(textContent).toContain('Slanje 1 od njih nije uspelo više puta zaredom');
  });

  it('reports an abandoned alert with no further retries', async () => {
    dashboard = { ...base, alerts: { channel: 'on', undelivered: 1, gaveUp: 0, abandoned: 1 } };
    renderPage();
    const { textContent } = await screen.findByTestId('alerts-undelivered-banner');
    expect(textContent).toContain('1 alarm nije stigao na Telegram');
    expect(textContent).toContain('Za 1 alarm nema daljih pokušaja');
    expect(textContent).not.toMatch(/ponovno slanje/i);
  });

  it('shows when the channel is off without claiming a retry is scheduled', async () => {
    dashboard = { ...base, alerts: { channel: 'off', undelivered: 1, gaveUp: 0, abandoned: 0 } };
    renderPage();
    expect((await screen.findByTestId('alerts-off-banner')).textContent).toContain('ništa ne stiže na Telegram');
    const { textContent } = await screen.findByTestId('alerts-undelivered-banner');
    expect(textContent).toContain('1 alarm nije stigao na Telegram');
    expect(textContent).not.toMatch(/ponovno slanje/i);
  });

  it('a system with no clients, products or subscriptions says "Još nema podataka" instead of an empty chart', async () => {
    dashboard = emptyDashboard;
    trends = emptyTrends;
    const { container } = renderPage();
    const chartCard = await screen.findByRole('region', { name: 'Pretplate po proizvodu' });
    await waitFor(() => expect(within(chartCard).getAllByText('Još nema podataka').length).toBeGreaterThan(0));
    expect(screen.queryByRole('img', { name: /Pretplate po proizvodu/ })).toBeNull();
    expect(screen.queryByRole('img', { name: /Stanje pretplata/ })).toBeNull();
    const ringCard = screen.getByRole('region', { name: 'Stanje pretplata' });
    expect(within(ringCard).getByText('Još nema podataka')).toBeTruthy();
    // Nothing may degrade into NaN or Infinity anywhere on the page (empty axis, 0/0 ring slices, flat sparkline).
    expect(container.textContent).not.toMatch(/NaN|Infinity|undefined/);
    expect(container.innerHTML).not.toMatch(/NaN|Infinity/);
    expect(within(screen.getByTestId('kpi-clients')).getByText('0')).toBeTruthy();
  });

  it('never shows 30 dana wording over 7-day numbers while the 30-day response is still on its way', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/dashboard/trends?days=30') await gate;
      return original(url);
    });
    const { container } = renderPage();
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/u odnosu na juče/)).toBeTruthy());
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Period' })).getByRole('radio', { name: '30 dana' }));
    await waitFor(() => expect(called('/api/admin/dashboard/trends?days=30')).toBe(true));
    // The period control itself says "30 dana"; no delta, subtitle or chart may until the data is there.
    expect(screen.queryByText(/za 30 dana/)).toBeNull();
    expect(screen.queryByText(/poslednjih 30 dana/)).toBeNull();
    expect(screen.queryByText(/u odnosu na juče/)).toBeNull();
    expect(screen.queryByText(/za 7 dana/)).toBeNull();
    expect(container.querySelector('path[data-series]')).toBeNull();
    release();
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/\+8 za 30 dana/)).toBeTruthy());
    expect(screen.getByText(/poslednjih 30 dana/)).toBeTruthy();
  });

  it('reserves the chart and the KPI trend row while the 30-day window loads, so nothing jumps when it arrives', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/admin/dashboard/trends?days=30') await gate;
      return original(url);
    });
    const { container } = renderPage();
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/u odnosu na juče/)).toBeTruthy());
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Period' })).getByRole('radio', { name: '30 dana' }));
    await waitFor(() => expect(called('/api/admin/dashboard/trends?days=30')).toBe(true));
    // The chart card's placeholder is the size of the chart (CSS min-height on .chart-loading, pinned in page-layout.test.ts)...
    expect(container.querySelector('.chart-loading[role="status"]')).not.toBeNull();
    // ...and the KPI cards keep an empty trend row instead of growing by one line later.
    const pending = within(screen.getByTestId('kpi-clients')).getByTestId('kpi-trend-pending');
    expect(pending.getAttribute('aria-hidden')).toBe('true');
    expect(pending.textContent?.trim()).toBe('');
    release();
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).queryByTestId('kpi-trend-pending')).toBeNull());
  });

  it('says in words, not only in colour, that an installation is silent', async () => {
    renderPage();
    const card = await screen.findByRole('region', { name: 'Instalacije' });
    await waitFor(() => expect(within(card).getByText('Bistro Dunav').closest('li')!.textContent).toContain('utihnula'));
    expect(within(card).getByText('Restoran Terazije').closest('li')!.textContent).not.toContain('utihnula');
  });

  it('Danas compares today with yesterday, and every period asks the API for the matching window', async () => {
    renderPage();
    await screen.findByTestId('kpi-clients');
    await waitFor(() => expect(called('/api/admin/dashboard/trends?days=7')).toBe(true));
    // clientsActive: ...,16,17 -> +1 compared with yesterday
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/\+1 u odnosu na juče/)).toBeTruthy());
    expect(called('/api/admin/dashboard/trends?days=30')).toBe(false);

    const group = screen.getByRole('radiogroup', { name: 'Period' });
    fireEvent.click(within(group).getByRole('radio', { name: '30 dana' }));
    await waitFor(() => expect(called('/api/admin/dashboard/trends?days=30')).toBe(true));
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/\+8 za 30 dana/)).toBeTruthy());

    fireEvent.click(within(group).getByRole('radio', { name: '7 dana' }));
    await waitFor(() => expect(within(screen.getByTestId('kpi-clients')).getByText(/\+8 za 7 dana/)).toBeTruthy());
    expect(within(group).getByRole('radio', { name: '7 dana' }).getAttribute('aria-checked')).toBe('true');
  });

  it('keeps showing the figures when the trends request fails, and says the history is unavailable', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/me') return new Response(JSON.stringify({ ...me, permissions }), { status: 200 });
      if (url === '/api/admin/dashboard') return new Response(JSON.stringify(dashboard), { status: 200 });
      if (url.startsWith('/api/admin/installations')) return new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 });
      return new Response(JSON.stringify({ code: 'boom', message: 'Istorija nije dostupna.' }), { status: 500 });
    });
    renderPage();
    expect(within(await screen.findByTestId('kpi-clients')).getByText('17')).toBeTruthy();
    expect(await screen.findByText('Istorija nije dostupna.')).toBeTruthy();
  });

  it('lists the newest installations with their last contact, for operators who may read them', async () => {
    renderPage();
    const card = await screen.findByRole('region', { name: 'Instalacije' });
    await waitFor(() => expect(within(card).getByText('Restoran Terazije')).toBeTruthy());
    expect(within(card).getByText('Bistro Dunav')).toBeTruthy();
    const fresh = within(card).getByText('Restoran Terazije').closest('li')!;
    const silent = within(card).getByText('Bistro Dunav').closest('li')!;
    expect(fresh.getAttribute('data-tone')).toBe('ok');
    expect(silent.getAttribute('data-tone')).toBe('warning');
  });

  it('does not request the installation list without installation.read', async () => {
    permissions = ['outbox.manage'];
    renderPage();
    await screen.findByTestId('kpi-clients');
    await waitFor(() => expect(called('/api/auth/me')).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith('/api/admin/installations'))).toBe(false);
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
    await waitFor(() => expect(called('/api/auth/me')).toBe(true));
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

  it('shows the active key, its last rotation and the age of the key', async () => {
    renderPage();
    const keys = await screen.findByRole('region', { name: 'Ključ za potpisivanje' });
    expect(within(keys).getByText('key-2026-10')).toBeTruthy();
    expect(within(keys).getByText('15.09.2026', { exact: false })).toBeTruthy();
    expect(within(keys).getByRole('progressbar').getAttribute('aria-valuenow')).not.toBeNull();
  });

  it('says so when no key was ever rotated', async () => {
    dashboard = { ...base, keys: { activeKeyId: null, lastRotationAt: null } };
    renderPage();
    const keys = await screen.findByRole('region', { name: 'Ključ za potpisivanje' });
    expect(within(keys).getByText('Nema aktivnog ključa')).toBeTruthy();
    expect(within(keys).queryByRole('progressbar')).toBeNull();
  });
});

describe('DashboardPage silent banner', () => {
  const withSilent = (silent: number): Dashboard => ({ ...base, installations: { ...base.installations, silent } });

  it('names the count, the threshold and links to the silent part of the fleet', async () => {
    dashboard = withSilent(2);
    renderPage();
    const banner = await screen.findByTestId('silent-banner');
    expect(banner).toHaveAttribute('role', 'status');
    expect(banner.textContent).toContain('2 instalacije su utihnule (bez signala duže od 30 min).');
    await waitFor(() => expect(within(banner).getByRole('link', { name: 'Pogledaj flotu' })).toHaveAttribute('href', '/fleet?state=silent'));
    expect(screen.getByRole('link', { name: 'Utihnule instalacije' })).toHaveAttribute('href', '/fleet?state=silent');
  });

  it('has no banner when nothing is silent', async () => {
    dashboard = withSilent(0);
    renderPage();
    await screen.findByTestId('kpi-clients');
    expect(screen.queryByTestId('silent-banner')).toBeNull();
    expect(screen.queryByRole('link', { name: 'Utihnule instalacije' })).toBeNull();
  });

  it('does not offer the fleet link to an operator who cannot read installations', async () => {
    permissions = ['outbox.manage'];
    dashboard = withSilent(2);
    renderPage();
    const banner = await screen.findByTestId('silent-banner');
    await waitFor(() => expect(called('/api/auth/me')).toBe(true));
    expect(within(banner).queryByRole('link')).toBeNull();
  });

  it('shows no backup card while the API has no backup status configured', async () => {
    renderPage();
    await screen.findByTestId('kpi-clients');
    await waitFor(() => expect(called('/api/admin/dashboard/backup')).toBe(true));
    expect(screen.queryByTestId('backup-card')).toBeNull();
  });

  it('shows how long ago the last backup ran, in the normal tone', async () => {
    backup = { configured: true, lastSuccessAt: '2026-12-27T01:30:00.000Z', ageHours: 5.4, stale: false, staleAfterHours: 26 };
    renderPage();
    const card = await screen.findByTestId('backup-card');
    expect(card.textContent).toContain('Poslednji backup');
    expect(card.textContent).toContain('pre 5 h');
    expect(card).toHaveAttribute('data-tone', 'normal');
    expect(screen.queryByTestId('backup-stale')).toBeNull();
  });

  it('warns when the last backup is older than the limit', async () => {
    backup = { configured: true, lastSuccessAt: '2026-12-25T01:30:00.000Z', ageHours: 52.2, stale: true, staleAfterHours: 26 };
    renderPage();
    const card = await screen.findByTestId('backup-card');
    expect(card).toHaveAttribute('data-tone', 'warning');
    expect(card.textContent).toContain('pre 52 h');
    expect(screen.getByTestId('backup-stale').textContent).toContain('Backup je stariji od 26 h.');
  });

  const stale: BackupStatus = { configured: true, lastSuccessAt: '2026-12-25T01:30:00.000Z', ageHours: 52.2, stale: true, staleAfterHours: 26 };

  it('keeps the stale backup warning when every other panel is hidden in the settings', async () => {
    window.localStorage.setItem('ap_prefs', JSON.stringify({ hiddenPanels: ['key', 'charts', 'kpi', 'numbers', 'installations'] }));
    backup = stale;
    renderPage();
    expect(await screen.findByTestId('backup-card')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByTestId('backup-stale')).toBeVisible();
    expect(screen.queryByText('Aktivni ključ licenci')).toBeNull();
  });

  it('shows the stale backup warning next to the key panel', async () => {
    backup = stale;
    renderPage();
    expect(await screen.findByText('Aktivni ključ licenci')).toBeVisible();
    expect(screen.getByTestId('backup-stale')).toBeVisible();
  });

  it('shows the stale backup warning even when the dashboard summary request fails', async () => {
    dashboardFails = true;
    backup = stale;
    renderPage();
    expect(await screen.findByTestId('backup-stale')).toBeVisible();
    expect(screen.getByTestId('backup-card')).toHaveAttribute('data-tone', 'warning');
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('warns that there is no record when the status file is missing', async () => {
    backup = { configured: true, lastSuccessAt: null, ageHours: null, stale: true, staleAfterHours: 26 };
    renderPage();
    expect((await screen.findByTestId('backup-card')).textContent).toContain('nema podatka');
    expect(screen.getByTestId('backup-stale').textContent).toContain('Nema zapisa o uspešnom backupu.');
  });

  it.each([
    [1, '1 instalacija je utihnula'],
    [3, '3 instalacije su utihnule'],
    [5, '5 instalacija je utihnulo'],
    [11, '11 instalacija je utihnulo'],
    [21, '21 instalacija je utihnula'],
    [12, '12 instalacija je utihnulo'],
    [22, '22 instalacije su utihnule'],
  ])('uses the right Serbian form for %i', async (n, text) => {
    dashboard = withSilent(n);
    renderPage();
    expect((await screen.findByTestId('silent-banner')).textContent).toContain(text);
  });
});
