import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'c-1' }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/clients/c-1',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { ClientBillingCard } from '@/components/ClientBillingCard';
import ClientDetailPage from '@/app/(dashboard)/clients/[id]/page';

const summary = {
  currencies: [
    { currency: 'RSD', openMinor: 120000, overdueMinor: 60000, creditMinor: 0 },
    { currency: 'EUR', openMinor: 5000, overdueMinor: 0, creditMinor: 1234 },
  ],
  openInvoices: 3,
  overdueInvoices: 1,
  lastPaymentOn: '2026-11-25',
};
const invoiceItem = (n: number, over: Record<string, unknown> = {}) => ({
  id: `inv-${n}`, number: `2026-0000${n}`, reference: '12202600001', clientId: 'c-1', clientName: 'Klijent', subscriptionId: 's-1', productKey: 'pos',
  periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', issueDate: '2026-11-20', dueDate: '2026-12-01', currency: 'RSD',
  netMinor: 100000, vatMinor: 20000, totalMinor: 120000, paidMinor: 0, status: 'issued', overdue: false, sefStatus: 'not_applicable', sefError: null,
  pdfStatus: 'pending', emailStatus: 'not_applicable', createdAt: '2026-11-20T10:00:00.000Z', ...over,
});
const paymentItem = {
  id: 'pay-1', clientId: 'c-1', clientName: 'Klijent', amountMinor: 20000, allocatedMinor: 20000, currency: 'RSD', receivedOn: '2026-11-25',
  source: 'manual', bankLineId: null, reference: '', note: '', status: 'posted', reversedAt: null, reverseReason: null, allocations: [],
  createdAt: '2026-11-25T10:00:00.000Z',
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let summaryResponse: () => Response;
let invoices: unknown[];
let payments: unknown[];
let permissions: string[];

beforeEach(() => {
  permissions = ['client.read', 'invoice.write'];
  summaryResponse = () => json(summary);
  invoices = [invoiceItem(2), invoiceItem(1)];
  payments = [paymentItem];
  fetchMock = vi.fn().mockImplementation(async (url: string) => {
    const u = new URL(url, 'http://x');
    if (u.pathname === '/api/admin/clients/c-1/billing-summary') return summaryResponse();
    if (u.pathname === '/api/admin/invoices') return json({ items: invoices, nextCursor: null });
    if (u.pathname === '/api/admin/payments') return json({ items: payments, nextCursor: null });
    if (u.pathname === '/api/admin/clients/c-1') {
      return json({ id: 'c-1', createdAt: '2026-10-01T10:00:00.000Z', name: 'Klijent 1', legalName: null, pib: null, registrationNumber: null, address: null, contactEmail: null, sefId: null, status: 'active', notes: null });
    }
    if (u.pathname === '/api/admin/subscriptions') {
      return json({
        items: [
          { id: 's-1', clientId: 'c-1', clientName: 'Klijent 1', productId: 'p-1', productKey: 'pos', planId: 'pl', planName: 'Standard', status: 'active', currentPeriodStart: '2026-12-01T00:00:00.000Z', currentPeriodEnd: '2027-01-01T00:00:00.000Z', installationCount: 1 },
          { id: 's-2', clientId: 'c-1', clientName: 'Klijent 1', productId: 'p-1', productKey: 'pos', planId: 'pl', planName: 'Stara', status: 'cancelled', currentPeriodStart: '2026-01-01T00:00:00.000Z', currentPeriodEnd: '2026-02-01T00:00:00.000Z', installationCount: 0 },
        ],
        nextCursor: null,
      });
    }
    if (u.pathname === '/api/admin/installations') return json({ items: [], nextCursor: null });
    if (u.pathname === '/api/auth/me') {
      return json({ id: 'o', email: 'o@x', name: 'O', roles: [], permissions, expiresAt: '2099-01-01T00:00:00.000Z' });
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

describe('ClientBillingCard', () => {
  it('renders one row per currency with open, overdue and credit amounts', async () => {
    renderWith(<ClientBillingCard clientId="c-1" />);
    const table = await screen.findByRole('table', { name: 'Stanje po valutama' });
    const rows = within(table).getAllByRole('row');
    expect(rows.length).toBe(3); // header + RSD + EUR
    expect(within(rows[1]).getByText('1.200,00 RSD')).toBeTruthy();
    expect(within(rows[1]).getByText('600,00 RSD')).toBeTruthy();
    expect(within(rows[2]).getByText('50,00 EUR')).toBeTruthy();
    expect(within(rows[2]).getByText('12,34 EUR')).toBeTruthy();
  });

  it('calls an overpayment "Preplata", not "Pretplata" (subscription)', async () => {
    renderWith(<ClientBillingCard clientId="c-1" />);
    const table = await screen.findByRole('table', { name: 'Stanje po valutama' });
    expect(within(table).getByRole('columnheader', { name: 'Preplata' })).toBeTruthy();
    expect(within(table).queryByRole('columnheader', { name: 'Pretplata' })).toBeNull();
  });

  it('lists the last invoices and payments with links to the filtered lists', async () => {
    renderWith(<ClientBillingCard clientId="c-1" />);
    expect((await screen.findByRole('link', { name: '2026-00002' })).getAttribute('href')).toBe('/invoices/inv-2');
    expect(screen.getByRole('link', { name: '25.11.2026' }).getAttribute('href')).toBe('/payments/pay-1');
    expect(screen.getByRole('link', { name: 'Sve fakture' }).getAttribute('href')).toBe('/invoices?clientId=c-1');
    expect(screen.getByRole('link', { name: 'Sve uplate' }).getAttribute('href')).toBe('/payments?clientId=c-1');
    const invoiceUrls = fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/invoices'));
    expect(invoiceUrls.every((u) => u.includes('clientId=c-1') && u.includes('limit=5'))).toBe(true);
  });

  it('says the client has nothing yet when all three are empty', async () => {
    summaryResponse = () => json({ currencies: [], openInvoices: 0, overdueInvoices: 0, lastPaymentOn: null });
    invoices = [];
    payments = [];
    renderWith(<ClientBillingCard clientId="c-1" />);
    expect(await screen.findByText('Klijent još nema faktura ni uplata.')).toBeTruthy();
  });

  it('shows an error with retry, and "Nemate dozvolu" on 403', async () => {
    summaryResponse = () => json({ code: 'boom', message: 'Server je pao.' }, 500);
    const first = renderWith(<ClientBillingCard clientId="c-1" />);
    expect(await screen.findByText('Server je pao.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pokušaj ponovo' })).toBeTruthy();
    first.unmount();
    summaryResponse = () => json({ code: 'forbidden', message: 'x' }, 403);
    renderWith(<ClientBillingCard clientId="c-1" />);
    expect(await screen.findByText('Nemate dozvolu')).toBeTruthy();
  });
});

describe('client page mount', () => {
  it('shows the billing card and an "Izdaj fakturu" button only for billable subscriptions with invoice.write', async () => {
    renderWith(<ClientDetailPage />);
    expect(await screen.findByRole('heading', { name: 'Fakturisanje' })).toBeTruthy();
    const buttons = await screen.findAllByRole('button', { name: 'Izdaj fakturu' });
    expect(buttons.length).toBe(1); // the cancelled subscription has none
    fireEvent.click(buttons[0]);
    expect(await screen.findByRole('dialog', { name: 'Izdaj fakturu' })).toBeTruthy();
  });

  it('hides the button without invoice.write', async () => {
    // subscription.write makes "Nova pretplata" appear, which proves the operator was loaded before we assert the absence.
    permissions = ['client.read', 'subscription.write'];
    renderWith(<ClientDetailPage />);
    await screen.findByRole('link', { name: 'Nova pretplata' });
    await screen.findByRole('heading', { name: 'Fakturisanje' });
    expect(screen.queryByRole('button', { name: 'Izdaj fakturu' })).toBeNull();
  });
});
