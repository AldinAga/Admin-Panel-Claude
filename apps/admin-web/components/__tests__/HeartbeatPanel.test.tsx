import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import HeartbeatPanel from '@/components/HeartbeatPanel';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const fleet = {
  installationId: 'i-1',
  name: 'Kasa 1',
  clientId: 'c-1',
  clientName: 'Klijent 1',
  productId: 'p-1',
  productKey: 'pos',
  kind: 'on_prem',
  status: 'active',
  version: '1.4.2',
  releaseChannel: 'stable',
  protocolVersion: 3,
  lastHeartbeatAt: '2026-12-07T10:00:00.000Z',
  silentSince: null,
  lastBackupAt: '2026-12-05T01:00:00.000Z',
  lastUpdateResult: { status: 'failed', version: '1.5.0', reason: 'health check timeout', at: '2026-12-07T02:10:00Z' },
  latestValidUntil: null,
  targetVersion: '1.5.0',
  warnings: ['stale_backup', 'old_version'],
};
const beat = (id: number) => ({
  id,
  receivedAt: '2026-12-07T10:00:00.000Z',
  version: `1.4.${id}`,
  protocolVersion: 3,
  uptimeSec: 90061,
  services: { api: 'ok', printer: 'degraded' },
  lastBackupAt: null,
  errorCount: id,
  updateResult: null,
  metrics: {},
  metricsDropped: 0,
});

const today = new Date();
const isoDay = (back: number) =>
  new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - back)).toISOString().slice(0, 10);
const label = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}.`;

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/fleet/i-1') return json(fleet);
    if (u.pathname === '/api/admin/installations/i-1/heartbeats/daily') {
      return json({
        days: 30,
        points: [
          { day: isoDay(0), beats: 288, uptimeShare: 1, errorCount: 0, lastVersion: '1.4.2', lastBackupAt: null },
          { day: isoDay(1), beats: 144, uptimeShare: 0.5, errorCount: 2, lastVersion: '1.4.2', lastBackupAt: null },
        ],
      });
    }
    if (u.pathname === '/api/admin/installations/i-1/heartbeats') {
      return u.searchParams.get('cursor') === '21'
        ? json({ items: [beat(1)], nextCursor: null })
        : json({ items: [beat(22), beat(21)], nextCursor: '21' });
    }
    return json({ code: 'not_found', message: 'nema' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function renderPanel() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <HeartbeatPanel installationId="i-1" />
    </QueryClientProvider>
  );
}

describe('HeartbeatPanel', () => {
  it('summarises the fleet record: warnings, protocol, target and the last update result', async () => {
    renderPanel();
    expect(await screen.findByText('Zastareo backup')).toBeInTheDocument();
    expect(screen.getByText('Stara verzija')).toBeInTheDocument();
    expect(screen.getByText('1.5.0', { selector: 'dd' })).toBeInTheDocument();
    expect(screen.getByText('Neuspelo')).toBeInTheDocument();
    expect(screen.getByText(/health check timeout/)).toBeInTheDocument();
  });

  it('draws 30 availability bars, each named by its date and percentage', async () => {
    renderPanel();
    const strip = await screen.findByRole('group', { name: 'Dostupnost u poslednjih 30 dana' });
    await waitFor(() => expect(within(strip).getAllByRole('img')).toHaveLength(30));
    expect(within(strip).getByRole('img', { name: `${label(isoDay(0))} dostupnost 100%` })).toBeInTheDocument();
    expect(within(strip).getByRole('img', { name: `${label(isoDay(1))} dostupnost 50%` })).toBeInTheDocument();
    // A day the API omitted is still a bar, and says it has no data.
    expect(within(strip).getByRole('img', { name: `${label(isoDay(5))} nema podataka` })).toBeInTheDocument();
  });

  it('lists the latest heartbeats and loads older ones with the cursor', async () => {
    renderPanel();
    const table = await screen.findByRole('table', { name: 'Poslednji signali' });
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getAllByText('1 d 1 h')).toHaveLength(2);
    expect(within(table).getAllByText('api: Radi, printer: Otežano')).toHaveLength(2);
    const first = fetchMock.mock.calls.map(([u]) => String(u)).find((u) => u.includes('/heartbeats?'))!;
    expect(first).toContain('limit=20');
    expect(first).not.toContain('cursor=');

    fireEvent.click(screen.getByRole('button', { name: 'Starije' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/heartbeats?') && String(u).includes('cursor=21'))).toBe(true));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Poslednji signali' })).getByText('1.4.1')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Starije' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Novije' }));
    await waitFor(() => expect(within(screen.getByRole('table', { name: 'Poslednji signali' })).getByText('1.4.22')).toBeInTheDocument());
  });
});
