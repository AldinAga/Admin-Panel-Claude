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

  it('shows the EUR amount and the NBS rate of cash paid in EUR next to the RSD amount that was booked', async () => {
    detailOverride = { amountMinor: 1172000, allocatedMinor: 1000000, eurMinor: 10000, nbsRate: '117.2000', note: 'Gotovina' };
    renderWith(<PaymentDetailPage />);
    await screen.findByRole('link', { name: '2026-00001' });
    const value = (label: string) => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
    expect(value('Iznos')).toBe('11.720,00 RSD');
    expect(value('Primljeno u EUR')).toBe('100,00 EUR');
    expect(value('Kurs NBS')).toBe('117,2000');
    expect(overpayment()).toBe('1.720,00 RSD');
  });

  it('shows no EUR record for a payment made in RSD', async () => {
    renderWith(<PaymentDetailPage />);
    await screen.findByRole('link', { name: '2026-00001' });
    expect(screen.queryByText('Primljeno u EUR')).toBeNull();
    expect(screen.queryByText('Kurs NBS')).toBeNull();
  });

  it('keeps the EUR record on a reversed payment', async () => {
    detailOverride = { status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z', reverseReason: 'Pogrešan kurs', eurMinor: 10000, nbsRate: '117.2000' };
    renderWith(<PaymentDetailPage />);
    await screen.findByRole('link', { name: '2026-00001' });
    expect(screen.getByText('Primljeno u EUR').nextElementSibling?.textContent).toBe('100,00 EUR');
    expect(screen.getByText('Kurs NBS').nextElementSibling?.textContent).toBe('117,2000');
  });
  // F9: the credit is allocated by the operator, never automatically.
  describe('allocating the credit', () => {
    const openInvoice = (n: number, totalMinor: number, over: Record<string, unknown> = {}) => ({
      id: `inv-${n}`, number: `2026-0000${n}`, reference: '97123456789', clientId: 'c-1', clientName: 'Klijent 1', subscriptionId: 's-1', productKey: 'pos',
      periodStart: '2026-11-01', periodEnd: '2026-12-01', issueDate: '2026-11-01', dueDate: '2026-11-15', currency: 'RSD', netMinor: totalMinor, vatMinor: 0, totalMinor, paidMinor: 0,
      status: 'issued', overdue: false, sefStatus: 'failed', sefError: null, pdfStatus: 'failed', emailStatus: 'not_applicable', createdAt: '2026-11-01T10:00:00.000Z', ...over,
    });
    const flush = (extra?: () => Response) => {
      const base = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        const u = new URL(url, 'http://x');
        if (u.pathname === '/api/admin/invoices') return json({ items: [openInvoice(2, 150000)], nextCursor: null });
        if (u.pathname === '/api/admin/payments/p-1/allocations' && init?.method === 'POST') return extra ? extra() : json(payment(1, { allocatedMinor: 123456 }), 201);
        return base(url, init);
      });
    };

    it('offers the allocation on a posted payment with credit, and posts the chosen invoice and amount', async () => {
      flush();
      renderWith(<PaymentDetailPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Rasporedi preplatu' }));
      const dialog = await screen.findByRole('dialog', { name: 'Raspodela preplate' });
      expect(dialog.textContent).toContain('234,56 RSD');
      fireEvent.change(await screen.findByLabelText('Faktura'), { target: { value: 'inv-2' } });
      expect((screen.getByLabelText('Iznos') as HTMLInputElement).value).toBe('234,56');
      fireEvent.change(screen.getByLabelText('Iznos'), { target: { value: '100,00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Rasporedi' }));
      await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u) === '/api/admin/payments/p-1/allocations' && (i as RequestInit)?.method === 'POST')).toBe(true));
      const call = fetchMock.mock.calls.find(([u]) => String(u) === '/api/admin/payments/p-1/allocations')!;
      expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ invoiceId: 'inv-2', amountMinor: 10000 });
    });

    it('shows a refusal from the server in the dialog', async () => {
      flush(() => json({ code: 'over_allocation', message: 'Raspodela prelazi iznos.' }, 409));
      renderWith(<PaymentDetailPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Rasporedi preplatu' }));
      fireEvent.change(await screen.findByLabelText('Faktura'), { target: { value: 'inv-2' } });
      fireEvent.click(screen.getByRole('button', { name: 'Rasporedi' }));
      expect(await screen.findByText('Raspodela prelazi iznos.')).toBeTruthy();
    });

    it('is not offered without credit, for a reversed payment or without invoice.write', async () => {
      detailOverride = { allocatedMinor: 123456 };
      renderWith(<PaymentDetailPage />);
      await screen.findByRole('link', { name: '2026-00001' });
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByRole('button', { name: 'Rasporedi preplatu' })).toBeNull();
    });

    it('is not offered without invoice.write', async () => {
      permissions = ['client.read'];
      renderWith(<PaymentDetailPage />);
      await screen.findByRole('link', { name: '2026-00001' });
      await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/auth/me')).toBe(true));
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.queryByRole('button', { name: 'Rasporedi preplatu' })).toBeNull();
    });

    it('is not offered for a reversed payment', async () => {
      detailOverride = { status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z', reverseReason: 'Greška' };
      renderWith(<PaymentDetailPage />);
      await screen.findByText('Greška');
      expect(screen.queryByRole('button', { name: 'Rasporedi preplatu' })).toBeNull();
    });
  });

  it('shows no overpayment for a reversed payment, even one with nothing allocated', async () => {
    detailOverride = { status: 'reversed', reversedAt: '2026-12-02T10:00:00.000Z', reverseReason: 'Greška', allocatedMinor: 0, allocations: [] };
    renderWith(<PaymentDetailPage />);
    await screen.findByText('Greška');
    expect(overpayment()).toBe('—');
  });
});
