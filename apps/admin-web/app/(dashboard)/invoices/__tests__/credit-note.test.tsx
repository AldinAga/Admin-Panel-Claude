import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: 'inv-1' }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/clipboard', () => ({ copyText: vi.fn(async () => true), selectElementText: vi.fn() }));

import InvoiceDetailPage from '@/app/(dashboard)/invoices/[id]/page';

const note = (over: Record<string, unknown> = {}) => ({
  id: 'cn-1',
  number: '2026-K00001',
  invoiceId: 'inv-1',
  invoiceNumber: '2026-00042',
  clientId: 'c-1',
  amountMinor: 20000,
  netMinor: 16667,
  vatMinor: 3333,
  vatRateBp: 2000,
  currency: 'RSD',
  reason: 'Popust po reklamaciji',
  sefStatus: 'failed',
  sefId: null,
  sefError: 'sef_not_configured',
  createdBy: 'op-1',
  createdAt: '2026-12-09T10:00:00.000Z',
  ...over,
});

const detail = (over: Record<string, unknown> = {}) => ({
  id: 'inv-1',
  number: '2026-00042',
  reference: '32202600042',
  clientId: 'c-1',
  clientName: 'Klijent Jedan',
  subscriptionId: 's-1',
  productKey: 'pos',
  periodStart: '2026-12-01T00:00:00.000Z',
  periodEnd: '2027-01-01T00:00:00.000Z',
  issueDate: '2026-11-20',
  dueDate: '2026-12-01',
  currency: 'RSD',
  netMinor: 100000,
  vatMinor: 20000,
  totalMinor: 120000,
  paidMinor: 0,
  creditedMinor: 0,
  status: 'issued',
  overdue: false,
  sefStatus: 'sent',
  sefError: null,
  pdfStatus: 'ready',
  emailStatus: 'sent',
  createdAt: '2026-11-20T10:00:00.000Z',
  vatRateBp: 2000,
  vatNote: null,
  buyer: { name: 'Klijent Jedan doo' },
  seller: { name: 'Prodavac doo' },
  sefId: 'sef-1',
  pdfError: null,
  emailError: null,
  voidedAt: null,
  voidReason: null,
  paidAt: null,
  lines: [{ position: 1, description: 'Pretplata POS', quantity: 1, unitPriceMinor: 100000, netMinor: 100000 }],
  allocations: [],
  notices: [],
  creditNotes: [],
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let fetchMock: ReturnType<typeof vi.fn>;
let current: ReturnType<typeof detail>;
let permissions: string[];
let creditResponse: () => Response;
let voidResponse: () => Response;
const posts = (suffix: string) => fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith(suffix) && init?.method === 'POST');

beforeEach(() => {
  permissions = ['client.read', 'invoice.write'];
  current = detail();
  creditResponse = () => json(note(), 201);
  voidResponse = () => json({ code: 'invoice_locked', message: 'Faktura je već poslata u SEF.' }, 409);
  fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
    const u = new URL(url, 'http://x');
    const method = init?.method ?? 'GET';
    if (u.pathname === '/api/admin/invoices/inv-1' && method === 'GET') return json(current);
    if (u.pathname === '/api/admin/invoices/inv-1/credit-notes' && method === 'POST') return creditResponse();
    if (u.pathname === '/api/admin/invoices/inv-1/void' && method === 'POST') return voidResponse();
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

function renderPage() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <InvoiceDetailPage />
    </QueryClientProvider>
  );
}
const OPEN = 'Izdaj knjižno odobrenje';
// Permissions arrive from a second request; an absence check made before it settled would pass for the wrong reason.
async function settled() {
  await screen.findByText('Pretplata POS');
  await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/api/auth/me'))).toBe(true));
  await new Promise((r) => setTimeout(r, 50));
}

describe('credit note on the invoice page', () => {
  it('offers the dialog for an issued and a paid invoice, with invoice.write, and for nothing else', async () => {
    const seen: Array<[string, boolean]> = [];
    const cases: Array<[string, Record<string, unknown>, string[]?]> = [
      ['issued', {}],
      ['paid', { status: 'paid', paidMinor: 120000, paidAt: '2026-11-25T10:00:00.000Z' }],
      ['void', { status: 'void', voidedAt: '2026-12-08T10:00:00.000Z', voidReason: 'x' }],
      ['credited', { status: 'credited', creditedMinor: 120000 }],
      ['fully credited but still issued', { creditedMinor: 120000 }],
      ['eur', { currency: 'EUR' }],
      ['no write', {}, ['client.read']],
    ];
    for (const [name, over, perms] of cases) {
      current = detail(over);
      permissions = perms ?? ['client.read', 'invoice.write'];
      const view = renderPage();
      await settled();
      seen.push([name, screen.queryByRole('button', { name: OPEN }) !== null]);
      view.unmount();
    }
    expect(seen).toEqual([
      ['issued', true],
      ['paid', true],
      ['void', false],
      ['credited', false],
      ['fully credited but still issued', false],
      ['eur', false],
      ['no write', false],
    ]);
  });

  it('asks for amount and reason, then a TOTP, and posts the amount in para with X-TOTP', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: OPEN }));
    const amount = screen.getByLabelText('Iznos odobrenja') as HTMLInputElement;
    expect(amount.value).toBe('1200,00'); // prefilled with what can still be credited
    fireEvent.change(amount, { target: { value: '400,50' } });
    fireEvent.change(screen.getByLabelText('Razlog odobrenja'), { target: { value: 'Popust po reklamaciji' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    expect(posts('/credit-notes').length).toBe(0);
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    await waitFor(() => expect(posts('/credit-notes').length).toBe(1));
    const [, init] = posts('/credit-notes')[0];
    expect(JSON.parse(String(init.body))).toEqual({ amountMinor: 40050, reason: 'Popust po reklamaciji' });
    expect((init.headers as Record<string, string>)['X-TOTP']).toBe('123456');
  });

  it('refuses a bad amount, zero, an amount above what can be credited, and a missing reason, before any TOTP', async () => {
    current = detail({ creditedMinor: 20000 }); // 1.000,00 left
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: OPEN }));
    expect((screen.getByLabelText('Iznos odobrenja') as HTMLInputElement).value).toBe('1000,00');
    fireEvent.change(screen.getByLabelText('Razlog odobrenja'), { target: { value: 'x' } });
    const tryAmount = (v: string) => {
      fireEvent.change(screen.getByLabelText('Iznos odobrenja'), { target: { value: v } });
      fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    };
    tryAmount('abc');
    expect(await screen.findByText(/samo cifre/)).toBeTruthy();
    tryAmount('0');
    expect(await screen.findByText('Iznos mora biti veći od nule.')).toBeTruthy();
    tryAmount('1000,01');
    expect(await screen.findByText(/najviše 1\.000,00 RSD/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Razlog odobrenja'), { target: { value: '   ' } });
    tryAmount('10');
    expect(await screen.findByText('Razlog je obavezan.')).toBeTruthy();
    expect(screen.queryByLabelText('Kod iz aplikacije za autentifikaciju')).toBeNull();
    expect(posts('/credit-notes').length).toBe(0);
  });

  it('lists the credit notes with number, amount, reason and the honest SEF state', async () => {
    current = detail({ creditedMinor: 20000, creditNotes: [note()] });
    renderPage();
    const section = await screen.findByRole('region', { name: 'Knjižna odobrenja' });
    expect(within(section).getByText('2026-K00001')).toBeTruthy();
    expect(within(section).getByText('200,00 RSD')).toBeTruthy();
    expect(within(section).getByText('Popust po reklamaciji')).toBeTruthy();
    expect(within(section).getByText('Neuspelo')).toBeTruthy();
    expect(within(section).getByText('SEF nije konfigurisan')).toBeTruthy();
    expect(within(section).queryByText('Poslata')).toBeNull();
  });

  it('shows the VAT split of each note: base, VAT, rate and gross', async () => {
    current = detail({
      creditedMinor: 30000,
      creditNotes: [note(), note({ id: 'cn-2', number: '2026-K00002', amountMinor: 10000, netMinor: 10000, vatMinor: 0, vatRateBp: 0, reason: 'Bez PDV-a' })],
    });
    renderPage();
    const section = await screen.findByRole('region', { name: 'Knjižna odobrenja' });
    const [first, second] = within(section).getAllByRole('row').slice(1);
    const cell = (row: HTMLElement, field: string) => row.querySelector(`[data-field="${field}"]`)?.textContent;
    expect([cell(first, 'osnovica'), cell(first, 'pdv'), cell(first, 'stopa'), cell(first, 'ukupno')]).toEqual([
      '166,67 RSD',
      '33,33 RSD',
      '20 %',
      '200,00 RSD',
    ]);
    expect([cell(second, 'osnovica'), cell(second, 'pdv'), cell(second, 'stopa'), cell(second, 'ukupno')]).toEqual([
      '100,00 RSD',
      '0,00 RSD',
      '0 %',
      '100,00 RSD',
    ]);
    for (const name of ['Osnovica', 'PDV', 'Stopa', 'Ukupno']) {
      expect(within(section).getByRole('columnheader', { name })).toBeTruthy();
    }
  });

  it('says so when there are none', async () => {
    renderPage();
    const section = await screen.findByRole('region', { name: 'Knjižna odobrenja' });
    expect(within(section).getByText('Nema knjižnih odobrenja.')).toBeTruthy();
  });

  it('subtracts the credited amount from what is left and shows it', async () => {
    current = detail({ creditedMinor: 20000, paidMinor: 20000 });
    renderPage();
    const amounts = await screen.findByRole('region', { name: 'Iznosi' });
    expect(within(amounts).getByText('800,00 RSD', { selector: '[data-field="preostalo"]' })).toBeTruthy();
    expect(within(amounts).getByText('200,00 RSD', { selector: '[data-field="odobreno"]' })).toBeTruthy();
  });

  it('no longer offers a void once a credit note exists', async () => {
    current = detail({ sefStatus: 'not_applicable', creditedMinor: 20000, creditNotes: [note({ sefStatus: 'not_applicable', sefError: null })] });
    renderPage();
    await settled();
    expect(screen.queryByRole('button', { name: OPEN })).not.toBeNull(); // permissions are in, so the missing void is a decision
    expect(screen.queryByRole('button', { name: 'Storniraj' })).toBeNull();
  });

  it('when the void is refused as locked, the message offers the credit note instead', async () => {
    current = detail({ sefStatus: 'not_applicable' });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Storniraj' }));
    fireEvent.change(screen.getByLabelText('Razlog storniranja'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText(/Faktura je već poslata u SEF/)).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: OPEN }));
    expect(await screen.findByLabelText('Iznos odobrenja')).toBeTruthy();
  });

  it('shows a server refusal (over_credit) in the TOTP dialog and keeps it open', async () => {
    creditResponse = () => json({ code: 'over_credit', message: 'Iznos prelazi preostali iznos za odobrenje.' }, 409);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: OPEN }));
    fireEvent.change(screen.getByLabelText('Razlog odobrenja'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Nastavi' }));
    fireEvent.change(await screen.findByLabelText('Kod iz aplikacije za autentifikaciju'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Potvrdi' }));
    expect(await screen.findByText('Iznos prelazi preostali iznos za odobrenje.')).toBeTruthy();
  });
});
