import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

let params = new URLSearchParams();
let routeParams: Record<string, string> = { id: 'cr-1' };
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useParams: () => routeParams,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/crash-reports',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import CrashReportsPage from '@/app/(dashboard)/crash-reports/page';
import CrashReportPage from '@/app/(dashboard)/crash-reports/[id]/page';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const INSTALLATION = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const item = (n: number, over: Record<string, unknown> = {}) => ({
  id: `cr-${n}`,
  installationId: INSTALLATION,
  installationName: `Kasa ${n}`,
  clientName: `Klijent ${n}`,
  product: 'pos',
  version: '1.4.2',
  occurredAt: '2026-12-07T09:00:00.000Z',
  receivedAt: '2026-12-07T09:00:05.000Z',
  message: `Greška ${n}`,
  ...over,
});

let listResponse: () => Response;
let detailResponse: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;
const listCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/crash-reports?') || u === '/api/admin/crash-reports');

beforeEach(() => {
  params = new URLSearchParams();
  routeParams = { id: 'cr-1' };
  replace.mockClear();
  listResponse = () => json({ items: [item(1, { message: 'x'.repeat(300) }), item(2)], nextCursor: 'cur-2' });
  detailResponse = () => json({ ...item(1), stack: 'Error: boom\n    at run (app.js:1:1)', context: { gateway: 'a', retries: 2 } });
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/crash-reports') return listResponse();
    if (u.pathname === '/api/admin/crash-reports/cr-1') return detailResponse();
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

function renderUi(ui: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('CrashReportsPage', () => {
  it('lists reports, cutting a long message to 120 characters, linking to the detail', async () => {
    renderUi(<CrashReportsPage />);
    const table = await screen.findByRole('table', { name: 'Prijave pada' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText(`${'x'.repeat(120)}…`)).toBeInTheDocument();
    expect(within(rows[0]).getByRole('link', { name: 'Kasa 1' })).toHaveAttribute('href', `/installations/${INSTALLATION}`);
    expect(within(rows[0]).getAllByRole('link').map((a) => a.getAttribute('href'))).toContain('/crash-reports/cr-1');
    expect(within(rows[1]).getByText('Greška 2')).toBeInTheDocument();
  });

  it('reads the filters from the URL and sends them to the API', async () => {
    params = new URLSearchParams(`productId=p-1&installationId=${INSTALLATION}`);
    renderUi(<CrashReportsPage />);
    await screen.findByRole('table', { name: 'Prijave pada' });
    expect(listCalls()[0]).toContain('productId=p-1');
    expect(listCalls()[0]).toContain(`installationId=${INSTALLATION}`);
  });

  it('puts a chosen product and a valid installation id in the URL, and refuses a malformed id', async () => {
    renderUi(<CrashReportsPage />);
    await screen.findByRole('table', { name: 'Prijave pada' });
    fireEvent.change(screen.getByLabelText('Proizvod'), { target: { value: 'p-1' } });
    expect(replace).toHaveBeenCalledWith('/crash-reports?productId=p-1');

    fireEvent.change(screen.getByLabelText('ID instalacije'), { target: { value: 'nije-uuid' } });
    fireEvent.click(screen.getByRole('button', { name: 'Primeni' }));
    expect(await screen.findByText('Unesite ispravan ID instalacije.')).toBeInTheDocument();
    expect(replace).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByLabelText('ID instalacije'), { target: { value: INSTALLATION } });
    fireEvent.click(screen.getByRole('button', { name: 'Primeni' }));
    expect(replace).toHaveBeenLastCalledWith(`/crash-reports?productId=p-1&installationId=${INSTALLATION}`);
  });

  it('asks for the next page with the cursor', async () => {
    renderUi(<CrashReportsPage />);
    await screen.findByRole('table', { name: 'Prijave pada' });
    fireEvent.click(screen.getByRole('button', { name: 'Sledeća' }));
    await waitFor(() => expect(listCalls().some((u) => u.includes('cursor=cur-2'))).toBe(true));
  });

  it('says so when there are no reports, and "Nemate dozvolu" on 403', async () => {
    listResponse = () => json({ items: [], nextCursor: null });
    const first = renderUi(<CrashReportsPage />);
    expect(await screen.findByText('Nema prijava pada za izabrane filtere.')).toBeInTheDocument();
    first.unmount();
    listResponse = () => json({ code: 'forbidden', message: 'Zabranjeno' }, 403);
    renderUi(<CrashReportsPage />);
    expect(await screen.findByText('Nemate dozvolu')).toBeInTheDocument();
  });
});

describe('CrashReportPage', () => {
  it('shows the message, the stack and the context as formatted JSON', async () => {
    const { container } = renderUi(<CrashReportPage />);
    expect(await screen.findByRole('heading', { name: 'Stek' })).toBeInTheDocument();
    const pres = [...container.querySelectorAll('pre')];
    expect(pres).toHaveLength(2);
    expect(pres[0].textContent).toBe('Error: boom\n    at run (app.js:1:1)');
    expect(pres[1].textContent).toBe(JSON.stringify({ gateway: 'a', retries: 2 }, null, 2));
    expect(screen.getByText('Greška 1')).toBeInTheDocument();
  });

  it('renders a stack, message and context holding markup as text, never as elements', async () => {
    const evil = '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned = 2">';
    detailResponse = () => json({ ...item(1, { message: evil }), stack: evil, context: { note: evil } });
    const { container } = renderUi(<CrashReportPage />);
    await screen.findByRole('heading', { name: 'Stek' });
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    const pres = [...container.querySelectorAll('pre')];
    expect(pres[0].textContent).toBe(evil);
    expect(pres[1].textContent).toContain('<script>');
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined();
  });

  it('says so when the report has no stack, and when it is not found', async () => {
    detailResponse = () => json({ ...item(1), stack: null, context: {} });
    const first = renderUi(<CrashReportPage />);
    expect(await screen.findByText('Prijava nema stek.')).toBeInTheDocument();
    first.unmount();
    detailResponse = () => json({ code: 'crash_report_not_found', message: 'Prijava pada nije pronađena.' }, 404);
    renderUi(<CrashReportPage />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Prijava pada nije pronađena.');
  });
});
