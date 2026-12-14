import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

let params = new URLSearchParams();
const replace = vi.fn((url: string) => {
  params = new URLSearchParams(url.split('?')[1] ?? '');
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => params,
  useRouter: () => ({ replace, push: vi.fn() }),
  usePathname: () => '/payments',
  useParams: () => ({ id: 'p-1' }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import PaymentsPage from '@/app/(dashboard)/payments/page';
import PaymentDetailPage from '@/app/(dashboard)/payments/[id]/page';

const payment = (n: number, over: Record<string, unknown> = {}) => ({
  id: `p-${n}`,
  clientId: 'c-1',
  clientName: `Klijent ${n}`,
  amountMinor: 123456,
  allocatedMinor: 100000,
  currency: 'RSD',
  receivedOn: '2026-12-01',
  source: 'manual',
  bankLineId: null,
  reference: '97 12-2026-00001',
  note: '',
  status: 'posted',
  reversedAt: null,
  reverseReason: null,
  allocations: [{ invoiceId: 'inv-1', invoiceNumber: '2026-00001', amountMinor: 100000 }],
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let permissions: string[];
let listResponse: () => Response;
let detailOverride: Record<string, unknown>;

beforeEach(() => {
  detailOverride = {};
  params = new URLSearchParams();
  replace.mockClear();
  permissions = ['client.read', 'invoice.write'];
  listResponse = () => json({ items: [payment(1), payment(2, { status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z' })], nextCursor: null });
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/payments') return listResponse();
    if (u.pathname === '/api/admin/payments/p-1') return json(payment(1, detailOverride));
    if (u.pathname === '/api/admin/clients') return json({ items: [], nextCursor: null });
    if (u.pathname === '/api/admin/clients/c-1') return json({ id: 'c-1', createdAt: '2026-10-01T10:00:00.000Z', name: 'Klijent 1', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null });
    if (u.pathname === '/api/admin/invoices') return json({ items: [], nextCursor: null });
    if (u.pathname === '/api/auth/me') return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' });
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

describe('PaymentsPage', () => {
  it('lists payments with amounts, allocated part, source and status', async () => {
    renderWith(<PaymentsPage />);
    expect(await screen.findByRole('link', { name: 'Klijent 1' })).toBeTruthy();
    const rows = screen.getAllByRole('row');
    expect(rows.length).toBe(3); // header + two payments: floor on the non-empty data
    expect(screen.getAllByText('1.234,56 RSD').length).toBe(2);
    expect(screen.getAllByText('1.000,00 RSD').length).toBe(2);
    expect(screen.getByText('Poništena')).toBeTruthy();
    expect(screen.getAllByText('Ručno').length).toBe(2);
  });

  it('keeps the filters in the URL and sends them', async () => {
    params = new URLSearchParams('clientId=c-1&status=posted');
    renderWith(<PaymentsPage />);
    await screen.findByRole('link', { name: 'Klijent 1' });
    const url = String(fetchMock.mock.calls.find(([u]) => String(u).startsWith('/api/admin/payments'))![0]);
    expect(url).toContain('clientId=c-1');
    expect(url).toContain('status=posted');
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'reversed' } });
    expect(replace).toHaveBeenCalledWith('/payments?clientId=c-1&status=reversed');
  });

  it('renders the empty state', async () => {
    listResponse = () => json({ items: [], nextCursor: null });
    renderWith(<PaymentsPage />);
    expect(await screen.findByText('Nema uplata za izabrane filtere.')).toBeTruthy();
  });

  it('renders the forbidden state, not an outage', async () => {
    listResponse = () => json({ code: 'forbidden', message: 'x' }, 403);
    renderWith(<PaymentsPage />);
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
  });

  it('renders the error state with a retry', async () => {
    listResponse = () => json({ code: 'boom', message: 'Greška na serveru.' }, 500);
    renderWith(<PaymentsPage />);
    expect(await screen.findByText('Greška na serveru.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pokušaj ponovo' })).toBeTruthy();
  });

  it('renders client names as text, never as markup', async () => {
    listResponse = () => json({ items: [payment(1, { clientName: '<img src=x onerror=alert(1)>' })], nextCursor: null });
    const { container } = renderWith(<PaymentsPage />);
    await screen.findByText('<img src=x onerror=alert(1)>');
    expect(container.querySelector('img')).toBeNull();
  });

  it('opens the payment dialog from ?new=1 only with invoice.write', async () => {
    params = new URLSearchParams('new=1&clientId=c-1');
    renderWith(<PaymentsPage />);
    expect(await screen.findByRole('dialog', { name: 'Nova uplata' })).toBeTruthy();
  });

  it('shows no action and no dialog without invoice.write', async () => {
    permissions = ['client.read'];
    params = new URLSearchParams('new=1');
    renderWith(<PaymentsPage />);
    await screen.findByRole('link', { name: 'Klijent 1' });
    // The marker is dropped only once `me` has loaded and been judged, so this runs after the permission decision.
    await waitFor(() => expect(replace).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Nova uplata' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('PaymentDetailPage', () => {
  it('shows the payment, links its invoices and offers the reversal', async () => {
    renderWith(<PaymentDetailPage />);
    const link = await screen.findByRole('link', { name: '2026-00001' });
    expect(link.getAttribute('href')).toBe('/invoices/inv-1');
    expect(await screen.findByRole('button', { name: 'Poništi uplatu' })).toBeTruthy();
  });

  it('hides the reversal without invoice.write', async () => {
    permissions = ['client.read'];
    renderWith(<PaymentDetailPage />);
    await screen.findByRole('link', { name: '2026-00001' });
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/auth/me')).toBe(true));
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('button', { name: 'Poništi uplatu' })).toBeNull();
  });

  // N11: a reversed payment no longer counts as credit (billingSummary takes only posted ones).
  const overpayment = () => screen.getByText('Preplata').nextElementSibling?.textContent;

  it('shows the overpayment of a posted payment', async () => {
    renderWith(<PaymentDetailPage />);
    await screen.findByRole('link', { name: '2026-00001' });
    expect(overpayment()).toBe('234,56 RSD');
  });

  it('shows no overpayment for a reversed payment, even one with nothing allocated', async () => {
    detailOverride = { status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z', reverseReason: 'Greška', allocatedMinor: 0, allocations: [] };
    renderWith(<PaymentDetailPage />);
    await screen.findByText('Greška');
    expect(overpayment()).toBe('—');
  });
});
